import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  HIT_SHARE,
  LOCAL_WEIGHTS,
  LOG,
  MARK,
  MAX_LOG_BYTES,
  MAX_SNAP_CHARS,
  MINUTE_MS,
  MIN_HEADROOM,
  MISS_SHARE,
  OUTPUT_LIMIT_KEYS,
  SAFETY_TOKENS,
  SNAP_DIR,
  SNAP_KEEP_MS,
  SUMMARY_OUTPUT_TOKENS,
  WARMUP_MAX_TOKENS,
} from "./config.ts";
import {
  type Gate,
  type M,
  type Payload,
  type Snapshot,
  type Stat,
  type Verdict,
  isRecord,
} from "./shared.ts";

// ───────────────────────── Logging & Snapshot Persistence ─────────────────────────

/** One JSON line per compaction decision: the only way to see why append was skipped. */
export function log(fields: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    if (existsSync(LOG) && statSync(LOG).size > MAX_LOG_BYTES) {
      try {
        replaceSync(LOG, `${LOG}.old`);
      } catch {
        /* another process may have rotated the log concurrently */
      }
    }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ...fields,
    });
    appendFileSync(LOG, `${line}\n`);
  } catch {
    /* logging must never break compaction */
  }
}

// Older snapshots may contain the payload from before other extensions rewrote it.
const SNAPSHOT_VERSION = 2;

/**
 * Fixed-length hash filename avoids Windows MAX_PATH overflows, reserved device names
 * (CON/NUL/PRN...), and case-insensitive filename collisions across distinct model IDs.
 */
export const snapFile = (key: string): string =>
  join(
    SNAP_DIR,
    `snap-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`,
  );

const legacySnapFile = (key: string): string =>
  join(SNAP_DIR, `${key.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

const WINDOWS_REPLACE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST"]);

/** Replaces an existing file; Windows may refuse a direct rename over a locked target. */
function replaceSync(staging: string, target: string): void {
  try {
    renameSync(staging, target);
  } catch (error) {
    if (
      process.platform !== "win32" ||
      !(error instanceof Error) ||
      !("code" in error) ||
      typeof error.code !== "string" ||
      !WINDOWS_REPLACE_CODES.has(error.code)
    )
      throw error;
    try {
      unlinkSync(target);
    } catch {
      /* no previous target to clear */
    }
    renameSync(staging, target);
  }
}

export function persist(key: string, snap: Snapshot): void {
  try {
    const body = JSON.stringify({
      version: SNAPSHOT_VERSION,
      at: snap.at,
      model: snap.model,
      thinking: snap.thinking,
      payload: snap.payload,
    });
    if (body.length > MAX_SNAP_CHARS) return;
    mkdirSync(SNAP_DIR, { recursive: true, mode: 0o700 });
    const file = snapFile(key);
    const staging = join(SNAP_DIR, `.snapshot-${randomUUID()}.tmp`);
    try {
      writeFileSync(staging, body, { flag: "wx", mode: 0o600 });
      replaceSync(staging, file);
    } finally {
      rmSync(staging, { force: true });
    }
  } catch (error) {
    // A failed write only costs the cross-restart replay, so the in-memory snapshot
    // stays usable; warn instead of failing the request.
    console.warn(
      `context-manager: snapshot persist failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readSnapFile(file: string, key: string): Snapshot | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Snapshot> & {
      version?: number;
    };
    if (
      raw.version !== SNAPSHOT_VERSION ||
      !isRecord(raw.payload) ||
      typeof raw.at !== "number"
    )
      return undefined;
    const model = String(raw.model ?? "");
    // Refuse a snapshot that belongs to a different model instead of replaying it.
    if (model !== key.slice(key.indexOf("|") + 1)) return undefined;
    return {
      payload: raw.payload,
      at: raw.at,
      model,
      thinking: String(raw.thinking ?? ""),
    };
  } catch {
    // Missing or corrupt snapshot is the normal case after a prune, so no warning here;
    // the caller falls back to native compaction.
    return undefined;
  }
}

export function loadSnap(key: string): Snapshot | undefined {
  return readSnapFile(snapFile(key), key) ?? readSnapFile(legacySnapFile(key), key);
}

const STAGING_KEEP_MS = 3600_000;

export function pruneSnaps(dir = SNAP_DIR): void {
  if (!existsSync(dir)) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    console.warn(
      `context-manager: snapshot prune skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  const now = Date.now();
  for (const name of names) {
    // Legacy keys have no reserved prefix; avoid deleting unrelated files.
    const isSnap = /^snap-[0-9a-f]{32}\.json$/.test(name);
    const isStaging =
      /^\.snapshot-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i.test(
        name,
      );
    if (!isSnap && !isStaging) continue;
    const maxAge = isStaging ? STAGING_KEEP_MS : SNAP_KEEP_MS;
    const file = join(dir, name);
    try {
      const st = lstatSync(file);
      if (st.isFile() && now - st.mtimeMs > maxAge) unlinkSync(file);
    } catch {
      // On Windows a sibling process or antivirus may temporarily lock a file; keep pruning the rest.
    }
  }
}

// ───────────────────────── Wire Output Capping & Budget ─────────────────────────

/** Some adapters add thinking tokens to an explicit maxTokens. Bound the final wire cap too. */
export function capSummaryPayload(value: unknown, budget: number): unknown {
  if (!isRecord(value)) return value;
  const payload = { ...value };
  let ceiling = budget;
  for (const key of OUTPUT_LIMIT_KEYS) {
    if (typeof payload[key] === "number") {
      ceiling = Math.min(ceiling, payload[key]);
      payload[key] = Math.min(payload[key], budget);
    }
  }
  if (
    isRecord(payload.inferenceConfig) &&
    typeof payload.inferenceConfig.maxTokens === "number"
  ) {
    ceiling = Math.min(ceiling, payload.inferenceConfig.maxTokens);
    payload.inferenceConfig = {
      ...payload.inferenceConfig,
      maxTokens: ceiling,
    };
  }
  const capThinking = (thinking: unknown): unknown => {
    if (!isRecord(thinking) || typeof thinking.budget_tokens !== "number")
      return thinking;
    if (ceiling < 2048) return undefined;
    return {
      ...thinking,
      budget_tokens: Math.min(thinking.budget_tokens, ceiling - 1024),
    };
  };
  if (payload.thinking !== undefined) {
    const capped = capThinking(payload.thinking);
    if (capped === undefined) delete payload.thinking;
    else payload.thinking = capped;
  }
  const extra = payload.additionalModelRequestFields;
  if (isRecord(extra) && extra.thinking !== undefined) {
    const capped = capThinking(extra.thinking);
    const nextExtra = { ...extra };
    if (capped === undefined) delete nextExtra.thinking;
    else nextExtra.thinking = capped;
    payload.additionalModelRequestFields = nextExtra;
  }
  return payload;
}

/** The appended prompt is input too; estimate it separately from the existing projection. */
export function summaryBudget(
  model: Pick<M, "contextWindow" | "maxTokens">,
  inputTokens: number,
): number {
  return Math.max(
    0,
    Math.floor(
      Math.min(
        SUMMARY_OUTPUT_TOKENS,
        model.maxTokens,
        model.contextWindow - inputTokens - SAFETY_TOKENS,
      ),
    ),
  );
}

// ───────────────────────── Canonicalization & Prefix Replay ─────────────────────────

/** Canonical JSON independent of object key order. */
export function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Only direct wire content blocks can carry moving cache breakpoints; nested values are data. */
function isCacheControlBlock(
  api: string | undefined,
  role: unknown,
  block: Payload,
): boolean {
  const isText = block.type === "text" && typeof block.text === "string";
  if (api === "anthropic-messages") {
    if (role === "user")
      return isText || block.type === "image" || block.type === "tool_result";
    if (role === "assistant")
      return isText || block.type === "tool_use";
    if (role === "system")
      return (
        isText ||
        block.type === "tool_addition" ||
        block.type === "tool_removal"
      );
    return false;
  }
  if (!api || api === "openai-completions") {
    return (
      isText &&
      (role === "user" ||
        role === "assistant" ||
        role === "tool" ||
        role === "system" ||
        role === "developer")
    );
  }
  return false;
}

/** Cache markers can attach to direct content blocks or wrap a string in a single text block. */
export function canonMessage(value: unknown, api?: string): string {
  if (!isRecord(value) || !Array.isArray(value.content)) return canon(value);
  const content = value.content.map((block: unknown) => {
    if (
      !isRecord(block) ||
      !Object.hasOwn(block, "cache_control") ||
      !isCacheControlBlock(api, value.role, block)
    )
      return block;
    const { cache_control: _, ...body } = block;
    return body;
  });
  const [block] = content;
  if (
    content.length === 1 &&
    isRecord(block) &&
    block.type === "text" &&
    typeof block.text === "string" &&
    Object.keys(block).length === 2 &&
    isCacheControlBlock(api, value.role, block)
  ) {
    return canon({ ...value, content: block.text });
  }
  return canon({ ...value, content });
}

/** `messages` (anthropic, openai-completions) or `input` (openai-responses). */
export function bodyKey(payload: Payload): "messages" | "input" | undefined {
  if (Array.isArray(payload.messages)) return "messages";
  if (Array.isArray(payload.input)) return "input";
  return undefined;
}

const isSystemItem = (e: unknown): boolean =>
  isRecord(e) && (e.role === "system" || e.role === "developer");

const isCodexDeveloperEnvelope = (e: unknown): boolean => {
  if (!isRecord(e) || e.role !== "developer") return false;
  if (typeof e.content === "string")
    return e.content.startsWith('<pi_system_prompt_developer_message id="');
  if (!Array.isArray(e.content)) return false;
  return e.content.some(
    (part) =>
      isRecord(part) &&
      part.type === "input_text" &&
      typeof part.text === "string" &&
      part.text.startsWith('<pi_system_prompt_developer_message id="'),
  );
};

const isMarkedCodexAgentsText = (text: string): boolean => {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("# AGENTS.md instructions for ") &&
    trimmed.endsWith("</INSTRUCTIONS>")
  );
};

const isCodexContextualUser = (e: unknown): boolean => {
  if (!isRecord(e) || e.role !== "user") return false;
  if (typeof e.content === "string") return isMarkedCodexAgentsText(e.content);
  if (!Array.isArray(e.content) || !e.content.length) return false;
  return e.content.every(
    (part) =>
      isRecord(part) &&
      part.type === "input_text" &&
      typeof part.text === "string" &&
      isMarkedCodexAgentsText(part.text),
  );
};

function splitLeadSystem(items: unknown[]): [unknown[], unknown[]] {
  let lead = 0;
  while (lead < items.length && isSystemItem(items[lead])) lead++;
  return [items.slice(0, lead), items.slice(lead)];
}

function countLeadingCodexContextualUsers(items: unknown[]): number {
  let count = 0;
  while (count < items.length && isCodexContextualUser(items[count])) count++;
  return count;
}

/** Top-level keys that form the cache prefix; every other key is a request parameter. */
const STRUCTURAL_KEYS = new Set([
  "messages",
  "input",
  "tools",
  "toolConfig",
  "system",
  "instructions",
]);

// The fresh summary payload has not passed through the optimizer. Preserve its
// accepted cache policy, including fields it deliberately removed.
const CACHE_POLICY_KEYS = new Set([
  "prompt_cache_key",
  "prompt_cache_retention",
]);

/**
 * Snapshot body must match the new prefix, allowing cache-marker text wrapping. Keeps the
 * snapshot prefix and appends the new tail, or throws a marked error (onPayload turns it into stopReason "error").
 */
export function replay(
  snapshot: Payload,
  nextPayload: unknown,
  takeParamsFromNext = false,
  api?: string,
): Payload {
  const fail = (reason: string): never => {
    throw new Error(`${MARK} ${reason}`);
  };
  const key = bodyKey(snapshot);
  if (!key || !isRecord(nextPayload) || bodyKey(nextPayload) !== key)
    return fail("payload shape");
  const codexEnvelope = key === "input" && api === "openai-codex-responses";
  const [snapLeadSys, snapRest] = splitLeadSystem(snapshot[key] as unknown[]);
  const [, tail] = splitLeadSystem(nextPayload[key] as unknown[]);
  // Only strip Codex envelope items injected into `snapshot` by pi-codex-native
  // (never strip real user messages from `nextPayload`, and only strip leading
  // contextual users from `snapshot` by the excess count over `nextPayload`).
  let lead = snapLeadSys;
  let base = snapRest;
  let trail: unknown[] = [];
  if (codexEnvelope) {
    // Only strip Codex contextual user messages when the snapshot demonstrably carries
    // pi-codex-native's developer prompt envelope AND the user message has full marked bounds.
    if (snapLeadSys.some(isCodexDeveloperEnvelope)) {
      const excessContextual = Math.max(
        0,
        countLeadingCodexContextualUsers(snapRest) -
          countLeadingCodexContextualUsers(tail),
      );
      if (excessContextual > 0) {
        lead = [...snapLeadSys, ...snapRest.slice(0, excessContextual)];
        base = snapRest.slice(excessContextual);
      }
    }
    if (!tail.length || !isSystemItem(tail[tail.length - 1])) {
      const tailCanonSet = new Set(tail.map(canon));
      let end = base.length;
      while (
        end > 0 &&
        isSystemItem(base[end - 1]) &&
        !tailCanonSet.has(canon(base[end - 1]))
      )
        end--;
      if (end < base.length) {
        trail = base.slice(end);
        base = base.slice(0, end);
      }
    }
  }
  if (base.length === 0) return fail("empty snapshot");
  if (tail.length <= base.length) return fail("not longer than snapshot");
  const canonicalize =
    key === "messages" ? (item: unknown) => canonMessage(item, api) : canon;
  for (let i = 0; i < base.length; i++) {
    if (canonicalize(base[i]) !== canonicalize(tail[i]))
      return fail(`item ${i}/${base.length}`);
  }
  const merged: Payload = {
    ...snapshot,
    [key]: [...lead, ...base, ...tail.slice(base.length), ...trail],
  };
  // Output caps change between requests (the warmer asks for 1) and are not part of
  // the cache prefix, so the new request always decides them.
  for (const name of OUTPUT_LIMIT_KEYS) {
    delete merged[name];
    if (nextPayload[name] !== undefined) merged[name] = nextPayload[name];
  }
  if (
    api === "bedrock-converse-stream" &&
    (isRecord(merged.inferenceConfig) || isRecord(nextPayload.inferenceConfig))
  ) {
    const inferenceConfig = {
      ...(isRecord(merged.inferenceConfig) ? merged.inferenceConfig : {}),
    };
    delete inferenceConfig.maxTokens;
    if (
      isRecord(nextPayload.inferenceConfig) &&
      nextPayload.inferenceConfig.maxTokens !== undefined
    )
      inferenceConfig.maxTokens = nextPayload.inferenceConfig.maxTokens;
    merged.inferenceConfig = inferenceConfig;
  }
  if (!takeParamsFromNext) return merged;
  for (const name of Object.keys(merged))
    if (!STRUCTURAL_KEYS.has(name) && !CACHE_POLICY_KEYS.has(name))
      delete merged[name];
  for (const [name, value] of Object.entries(nextPayload))
    if (!STRUCTURAL_KEYS.has(name) && !CACHE_POLICY_KEYS.has(name))
      merged[name] = value;
  return merged;
}

/** System text of a payload, used only to recognise pi's own summarization requests. */
function systemText(payload: Payload): string {
  const parts: string[] = [];
  if (payload.system !== undefined) parts.push(JSON.stringify(payload.system));
  if (typeof payload.instructions === "string") parts.push(payload.instructions);
  const key = bodyKey(payload);
  if (key) {
    for (const item of payload[key] as unknown[]) {
      if (!isSystemItem(item)) break;
      parts.push(JSON.stringify(item));
    }
  }
  return parts.join("\n");
}

export function isAuxiliaryRequest(payload: Payload): boolean {
  const capKey = OUTPUT_LIMIT_KEYS.find(
    (name) => typeof payload[name] === "number",
  );
  const cap =
    capKey !== undefined
      ? payload[capKey]
      : isRecord(payload.inferenceConfig)
        ? payload.inferenceConfig.maxTokens
        : undefined;
  if (typeof cap === "number" && cap <= WARMUP_MAX_TOKENS) return true;
  return systemText(payload).includes("context summarization assistant");
}

// ───────────────────────── TTL, Gating & Telemetry Formatting ─────────────────────────

const isLocalModel = (model: M): boolean =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(
    model.baseUrl ?? "",
  ) ||
  /local/i.test(model.provider ?? "") ||
  LOCAL_WEIGHTS.test(model.id ?? "");

/**
 * TTL guess per provider, used only to decide whether an append is worth attempting.
 * DeepSeek keeps agent caches ~3 days and chat caches ~7 days, with dynamic eviction under
 * load; 3 days is the default guess, and `-c` overrides it.
 */
export function ttlMs(model: M): number | undefined {
  // A local server keeps whatever it cached until its own eviction; an hour is the guess.
  if (isLocalModel(model)) return 60 * MINUTE_MS;
  const long = process.env.PI_CACHE_RETENTION === "long";
  const declared = model.promptCache?.[long ? "long" : "short"];
  let ms: number;
  if (declared) ms = declared * 1000;
  else if (/deepseek/i.test(`${model.provider}/${model.id}`))
    ms = 3 * 24 * 60 * MINUTE_MS;
  else if (model.api === "anthropic-messages" || /claude/i.test(model.id))
    ms = (long ? 60 : 5) * MINUTE_MS;
  else ms = 15 * MINUTE_MS;
  return ms;
}

export function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000);
  const parts = [
    Math.floor(s / 3600) && `${Math.floor(s / 3600)}h`,
    Math.floor((s % 3600) / 60) && `${Math.floor((s % 3600) / 60)}m`,
    s % 60 && `${s % 60}s`,
  ];
  return parts.filter(Boolean).join("") || "0s";
}

/**
 * The append-or-not decision, pure so the self-test covers every branch.
 * `warn` means the user overrode a guess: append anyway, but say what it may cost.
 */
export function decide(gate: Gate): Verdict {
  if (gate.reason === "overflow") return { why: "overflow" };
  if (gate.native) return { why: "-nc" };
  if (gate.modelDiffers && gate.forced)
    return { why: "-c vs --model", warn: "c-vs-model" };
  if (gate.modelDiffers) return { why: "model" };
  if (!gate.hasSnapshot) return { why: "no-snapshot" };
  // Headroom is a hard limit: `-c` only overrides the TTL guess, not the window.
  if (gate.headroom < MIN_HEADROOM) return { why: "headroom" };
  if (
    gate.idleMs !== undefined &&
    gate.limitMs != null &&
    gate.idleMs >= gate.limitMs
  )
    return gate.forced ? { warn: "ttl" } : { why: "ttl" };
  return {};
}

export function statDetail(stat: Stat): string {
  return `${stat.tokens.toLocaleString()} tokens · ${stat.model} · thinking ${stat.thinking || "-"} · cap ${stat.outputBudget?.toLocaleString() ?? "-"} · ${stat.entries} entries`;
}

export function statLine(stat: Stat): string {
  const gap = stat.gap === undefined ? "-" : fmtDur(stat.gap);
  const limit = stat.limit == null ? "-" : fmtDur(stat.limit);
  const read =
    stat.ratio === undefined ? "" : `${(stat.ratio * 100).toFixed(1)}%`;
  const verdict =
    stat.ratio === undefined
      ? ""
      : stat.ratio >= HIT_SHARE
        ? " HIT"
        : stat.ratio <= MISS_SHARE
          ? " MISS"
          : "";
  return `compaction: ${stat.mode}(${stat.tag}) gap=${gap} limit=${limit} read=${read}${verdict} → ${Math.round(stat.tokens / 1000)}k summarized`;
}
