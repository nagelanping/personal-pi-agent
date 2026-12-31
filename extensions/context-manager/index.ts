/**
 * `/compact` summaries that reuse the KV prefix cache, plus lossless incremental context
 * folding (`context_status`, `fold_context`, `recall_context`) backed by Pi's `context_edit`
 * projection and append-only session history.
 *
 * `/compact [-codex | -c|--cached | -nc|--not-cached] [-m|--model <provider/id>] [-e|--effort <level>] [focus text]`
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  EFFORT_LEVELS,
  MAX_DIAGNOSTIC_CHARS,
  MISS_SHARE,
  TTL_MARGIN_MS,
} from "./config.ts";
import { collectCompactedFoldFiles, registerFold } from "./fold.ts";
import { registerDelivery } from "./delivery.ts";
import { inventory, registerRecovery } from "./recovery.ts";
import { registerRecall } from "./recall.ts";
import { registerQuoteHandoff } from "./handoff.ts";
import {
  bodyKey,
  decide,
  fmtDur,
  isAuxiliaryRequest,
  loadSnap,
  log,
  persist,
  pruneSnaps,
  statDetail,
  statLine,
  summaryBudget,
  ttlMs,
} from "./replay.ts";
import {
  type CompactThinking,
  type EffortLevel,
  type M,
  type NativePick,
  type Snapshot,
  type Stat,
  fileSection,
  isNativeCodex,
  isOpaqueCodexCheckpoint,
  isRecord,
  mergeFiles,
  modelKey,
} from "./shared.ts";
import { registerSubagentPatchCheck } from "./subagent-compat.ts";
import { registerUsageReminders } from "./usage-reminder.ts";
import {
  appendSummary,
  nativeCompact,
  parseArgs,
  resolveModel,
  resolveNativeChoice,
  supportedEfforts,
} from "./summary.ts";

// Re-export public helpers & types for compatibility with direct imports.
export {
  FOLD_ENTRY,
  LEGACY_FOLD_ENTRY,
  NATIVE_SUMMARY_EFFORT,
  NATIVE_SUMMARY_MODEL,
} from "./config.ts";
export {
  collectCompactedFoldFiles,
  collectFoldFiles,
  estimateFoldAfterChars,
  foldDisclosure,
  foldSpans,
  foldableTurns,
  listSynopses,
  normalizeFoldName,
  projectedChars,
  projectedTokens,
  selectFoldRange,
  shortenFoldCallArgs,
} from "./fold.ts";
export {
  excerptAroundMatch,
  formatRecalledEntry,
  paginateText,
} from "./recall.ts";
export {
  capSummaryPayload,
  decide,
  isAuxiliaryRequest,
  summaryBudget,
} from "./replay.ts";
export {
  mergeFiles,
  type FoldRecord,
  type FoldSpan,
  type FoldTurn,
  type Gate,
} from "./shared.ts";
export {
  cleanSummary,
  parseArgs,
  pickAnchor,
  resolveModel,
  trimMessages,
} from "./summary.ts";

// ───────────────────────────── Extension ─────────────────────────────

function snapshotKey({ sessionManager: sm, model }: ExtensionContext) {
  return JSON.stringify([
    sm.getSessionId(),
    sm.getSessionFile(),
    model?.provider,
    model?.id,
    model?.api,
    model?.baseUrl,
  ]);
}

export default async function contextManager(pi: ExtensionAPI): Promise<void> {
  // Pi's loader supplies the matching validator. Standalone selftests do not
  // have the extension aliases, so resolve it only when registering with Pi.
  const { validateToolArguments } = await import("@earendil-works/pi-ai");
  registerSubagentPatchCheck(pi);
  const snaps = new Map<string, Snapshot>();
  /** Payloads seen but not yet confirmed by a 200: rejected requests are not usable replay candidates. */
  const candidates = new Map<string, Snapshot>();
  const dirty = new Set<string>();
  let replayEnabled = false;
  let pending: Stat | undefined;

  const { clearPendingFolds } = registerFold(pi, {
    validateToolArguments,
    delivered: registerDelivery(
      pi,
      process.env.CONTEXT_MANAGER_FINAL_REQUEST_HANDLER === "1",
    ),
    onCommitted: () => candidates.clear(),
  });
  registerRecall(pi);
  registerQuoteHandoff(pi);
  registerRecovery(pi);
  registerUsageReminders(pi);

  let nativePick: NativePick | null | undefined;
  const nativeChoice = (ctx: ExtensionContext): NativePick | null => {
    if (nativePick !== undefined) return nativePick;
    nativePick = resolveNativeChoice(ctx);
    return nativePick;
  };

  /**
   * Persisted on settle, not per request: stringifying a ~1 MB payload inside onPayload
   * delays every request, and losing the last turn only costs one native fallback.
   */
  const flush = () => {
    for (const key of dirty) {
      const snap = snaps.get(key);
      if (snap) persist(key, snap);
    }
    dirty.clear();
  };

  pi.on("session_start", (_event, ctx) => {
    pending = undefined;
    nativePick = undefined;
    snaps.clear();
    candidates.clear();
    dirty.clear();
    clearPendingFolds();
    pruneSnaps();
    nativeChoice(ctx);
    // Pi 1.9 exposes extension commands in the same order as request handlers.
    const commands = pi
      .getCommands()
      .filter((command) => command.source === "extension");
    const optimizer = commands.findIndex((command) =>
      /^cache-optimizer(?::\d+)?$/.test(command.name),
    );
    const fold = commands.findIndex(
      (command) =>
        /^fold(?::\d+)?$/.test(command.name) &&
        /[/\\]context-manager[/\\]index\.ts$/i.test(
          command.sourceInfo?.path ?? "",
        ),
    );
    replayEnabled = optimizer < 0 || (fold >= 0 && optimizer < fold);
    if (!replayEnabled)
      throw new Error(
        "context-manager: snapshot replay is disabled. Load context-manager after pi-cache-optimizer in settings.packages and remove any early -e entry.",
      );
  });

  pi.on("session_tree", () => candidates.clear());
  pi.on("model_select", () => candidates.clear());

  pi.on("session_shutdown", () => {
    flush();
    pending = undefined;
    nativePick = undefined;
    snaps.clear();
    candidates.clear();
    dirty.clear();
    clearPendingFolds();
  });

  pi.on("agent_settled", () => {
    candidates.clear();
    flush();
  });

  pi.on("session_compact", (_e, ctx) => {
    candidates.clear();
    clearPendingFolds();
    if (!pending) return;
    log({ ev: "compaction", ...pending });
    const line = statLine(pending);
    ctx.ui.notify(
      line,
      // Forced (`-c`) but skipped: the user asked to append, so say so loudly.
      (pending.ratio === undefined && pending.forced) ||
        (pending.ratio !== undefined && pending.ratio <= MISS_SHARE)
        ? "warning"
        : "info",
    );
    // `compaction_end` clears the chat container right after this event, so a notify()
    // here is wiped. The widget lives outside the chat area and survives the rebuild.
    ctx.ui.setWidget("context-manager", [line, statDetail(pending)]);
    pending = undefined;
  });

  pi.on("agent_start", (_e, ctx) =>
    ctx.ui.setWidget("context-manager", undefined),
  );

  pi.on("session_compact_failed", () => {
    // This log exists to record failures: keep the whole stat.
    if (pending) log({ ev: "compact-failed", ...pending });
    pending = undefined;
  });

  pi.on("before_provider_request", (e, ctx) => {
    if (!replayEnabled) return;
    const key = snapshotKey(ctx);
    const leafId = ctx.sessionManager.getLeafId();
    // An ignored request can still have a response. Do not confirm a previous candidate.
    candidates.delete(key);
    if (
      !leafId ||
      !isRecord(e.payload) ||
      !bodyKey(e.payload) ||
      isAuxiliaryRequest(e.payload)
    )
      return;
    // Saved by reference, and this handler must run after every other payload handler
    // (pi-cache-optimizer returns a copy instead of mutating), or the replay diverges.
    const snap: Snapshot = {
      leafId,
      payload: e.payload,
      at: Date.now(),
      model: modelKey(ctx.model),
      thinking: String(ctx.thinkingLevel ?? ""),
    };
    candidates.set(key, snap);
  });

  // A 200 makes this a replay candidate, not proof of a cache write or successful stream.
  // Rejected requests must not replace the last accepted prefix.
  pi.on("after_provider_response", (e, ctx) => {
    if (!replayEnabled) return;
    const key = snapshotKey(ctx);
    const snap = candidates.get(key);
    candidates.delete(key);
    if (e.status !== 200 || !snap) return;
    snaps.set(key, snap);
    if (ctx.sessionManager.getSessionFile()) dirty.add(key);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    pending = undefined;
    const cur = ctx.model;
    if (!cur) return undefined;
    const args =
      event.reason === "manual"
        ? parseArgs(event.customInstructions ?? "")
        : {
            c: false,
            nc: false,
            codex: false,
            model: undefined,
            focus: event.customInstructions ?? "",
          };
    if (args.codex && (args.c || args.nc)) {
      ctx.ui.notify(
        "/compact: -codex cannot be combined with -c/--cached or -nc/--not-cached.",
        "error",
      );
      return { cancel: true };
    }
    const recovery = inventory(event.branchEntries);
    const latestCompaction = [...event.branchEntries]
      .reverse()
      .find((e) => e.type === "compaction");
    const opaqueCodexPrior = isOpaqueCodexCheckpoint(latestCompaction);
    if (isNativeCodex(cur)) {
      // 默认 `/compact`、`/compact -codex` 与自动压缩交由 pi-codex-native 执行服务端压缩；
      // 仅在手动显式指定 `-c`/`-nc` 时由本扩展接管普通压缩。
      if (event.reason !== "manual" || (!args.c && !args.nc)) {
        if (recovery.protections.some((c) => c.action === "pin"))
          ctx.ui.notify(
            "Codex 检查点无法保证固定原文在场；需要持续可见时请在建立检查点前选择本地压缩 /compact -nc。",
            "warning",
          );
        return undefined;
      }
      if (opaqueCodexPrior && args.nc) {
        ctx.ui.notify(
          "context-manager: cannot run /compact -nc over an opaque Codex server checkpoint without a readable summary; use /compact -codex.",
          "error",
        );
        return { cancel: true };
      }
    } else {
      if (args.codex) {
        ctx.ui.notify(
          "/compact: -codex is only valid on openai-codex models.",
          "error",
        );
        return { cancel: true };
      }
      if (opaqueCodexPrior) {
        ctx.ui.notify(
          "context-manager: cannot run local compaction over an opaque Codex server checkpoint without a readable summary; switch back to openai-codex and run /compact -codex.",
          "error",
        );
        return { cancel: true };
      }
    }
    let target: M = cur;
    let finalModel: M = cur;
    let finalEffort: CompactThinking | undefined;
    let pick: NativePick | null = null;
    let effort: EffortLevel | undefined;
    let why: string | undefined;
    const stat: Stat = {
      mode: "native",
      tag: "",
      tokens: event.preparation.tokensBefore,
      model: modelKey(cur),
      cw: cur.contextWindow,
      thinking: String(ctx.thinkingLevel ?? ""),
      entries: event.branchEntries.length,
      forced: args.c && !args.nc,
      effort: args.effort,
    };
    try {
      if (args.model !== undefined) {
        const r = resolveModel(args.model, ctx.modelRegistry.getAvailable());
        if (typeof r === "string") {
          ctx.ui.notify(r, "error");
          return { cancel: true };
        }
        target = r;
      }
      pick = nativeChoice(ctx);
      // `--model` is an explicit instruction; the configured model is only a default.
      finalModel = args.model ? target : (pick?.model ?? target);
      // An overflow compaction must run whatever the flags say; a cancel would leave the
      // context over the window.
      if (args.effort !== undefined && event.reason !== "overflow") {
        const level = EFFORT_LEVELS.find((name) => name === args.effort);
        if (!level) {
          ctx.ui.notify(
            `/compact: --effort ${args.effort} is not a thinking level. Valid: ${EFFORT_LEVELS.join(", ")}.`,
            "error",
          );
          return { cancel: true };
        }
        effort = level;
      }
      // `--effort` wins; the configured default was validated against whatever model was
      // active at session start, so re-check it against the model that will actually run.
      finalEffort = effort ?? pick?.effort;
      if (
        finalEffort !== undefined &&
        !supportedEfforts(finalModel).includes(finalEffort)
      )
        finalEffort = undefined;
      const differs = modelKey(target) !== modelKey(cur);
      let snap: Snapshot | undefined;
      if (replayEnabled) {
        const key = snapshotKey(ctx);
        const saved =
          snaps.get(key) ??
          (ctx.sessionManager.getSessionFile()
            ? loadSnap(key, modelKey(cur))
            : undefined);
        // Matching body text alone cannot establish ownership of system/tool data.
        if (saved && event.branchEntries.some((e) => e.id === saved.leafId))
          snap = saved;
      }
      const ttl = ttlMs(cur);
      stat.limit =
        ttl === undefined
          ? null
          : ttl <= TTL_MARGIN_MS
            ? ttl
            : ttl - TTL_MARGIN_MS;
      // Captured once: `snap` narrows to non-undefined below, but the timing must not
      // change between the gate and the notification.
      const idleMs = snap ? Date.now() - snap.at : undefined;
      stat.gap = idleMs;
      stat.snapModel = snap?.model;
      stat.snapThinking = snap?.thinking;

      const verdict = decide({
        reason: event.reason,
        forced: args.c,
        native: args.nc,
        modelDiffers: differs,
        hasSnapshot: snap !== undefined,
        idleMs,
        limitMs: stat.limit,
        headroom: summaryBudget(cur, event.preparation.tokensBefore),
      });
      why = verdict.why;
      if (effort !== undefined) {
        const summaryModel = why ? finalModel : cur;
        const allowed = supportedEfforts(summaryModel);
        if (!allowed.includes(effort)) {
          ctx.ui.notify(
            `/compact: ${modelKey(summaryModel)} does not support --effort ${effort}. Valid for this model: ${allowed.join(", ")}.`,
            "error",
          );
          return { cancel: true };
        }
      }
      if (verdict.warn === "c-vs-model")
        ctx.ui.notify(
          "/compact: -c and --model name different models; using native compaction.",
          "warning",
        );
      // `-c` wins over the TTL guess: say the risk, then do what the user asked.
      if (verdict.warn === "ttl" && idleMs !== undefined && stat.limit != null)
        ctx.ui.notify(
          `/compact -c: idle ${fmtDur(idleMs)} ≥ TTL guess ${fmtDur(stat.limit)}; appending anyway, and a miss bills the whole context.`,
          "warning",
        );

      if (!why && snap) {
        ctx.ui.setStatus("context-manager", "compacting (append)…");
        try {
          // A changed thinking level does not break the prefix, so the new parameters
          // win instead of dropping to native on every later compaction.
          const takeParams =
            effort !== undefined ||
            snap.thinking !== String(ctx.thinkingLevel ?? "");
          const r = await appendSummary(
            ctx,
            event,
            snap,
            cur,
            args.focus,
            effort,
            takeParams,
          );
          if (typeof r === "string") why = r;
          else {
            const prev = [...event.branchEntries]
              .reverse()
              .find((e) => e.type === "compaction");
            const ops = event.preparation.fileOps;
            const folded = collectCompactedFoldFiles(
              event.branchEntries,
              event.preparation.firstKeptEntryId,
            );
            const files = mergeFiles(
              prev?.type === "compaction" ? prev.details : undefined,
              [...ops.read, ...folded.readFiles],
              [...ops.written, ...ops.edited, ...folded.modifiedFiles],
              folded.unverifiedFiles,
            );
            pending = {
              ...stat,
              mode: "append",
              tag: args.c ? "forced" : "auto",
              ratio: r.ratio,
              outputBudget: r.outputTokens,
              thinking: String(effort ?? ctx.thinkingLevel ?? ""),
            };
            return {
              compaction: {
                summary: r.text + fileSection(files),
                firstKeptEntryId: event.preparation.firstKeptEntryId,
                tokensBefore: event.preparation.tokensBefore,
                usage: r.usage,
                details: { ...files, recovery },
              },
            };
          }
        } finally {
          ctx.ui.setStatus("context-manager", undefined);
        }
      }
    } catch (error) {
      why = `error: ${error instanceof Error ? error.message.slice(0, MAX_DIAGNOSTIC_CHARS) : "unknown"}`;
    }
    stat.tag = why ?? "fallback";
    pending = stat;
    // An aborted run would throw its result away; do not spend a request on it.
    if (event.signal.aborted) return { cancel: true };
    if (opaqueCodexPrior) {
      ctx.ui.notify(
        `context-manager: append compaction failed (${stat.tag}) and cannot fall back to local native compaction over an opaque Codex server checkpoint. Use /compact -codex.`,
        "error",
      );
      return { cancel: true };
    }
    return nativeCompact(
      ctx,
      event,
      { model: finalModel, effort: finalEffort },
      cur,
      args.focus,
      stat,
      recovery,
    );
  });
}

// ponytail: one runnable check, no framework. `CONTEXT_MANAGER_SELFTEST=1 bun extensions/context-manager/index.ts`.
if (
  process.env.CONTEXT_MANAGER_SELFTEST ||
  process.env.COMPACT_CACHE_SELFTEST
) {
  import("./selftest.ts")
    .then(({ runSelftest }) => runSelftest())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
