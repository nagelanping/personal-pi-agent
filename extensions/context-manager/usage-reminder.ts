import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { WORKING_SET_TOKENS } from "./config.ts";
import { activeTools } from "./shared.ts";

export const USAGE_REMINDER = "context-manager/usage-reminder/v1";
const WATERMARK = "context-manager/usage-watermark/v1";
const FALLBACK_WINDOW = 1_000_000;
const levels = [80, 60, 40, 20];

function validTokenCount(window: number) {
  return Number.isSafeInteger(window) && window > 0;
}

export function workingSetTarget(contextWindow: number): number {
  if (!validTokenCount(contextWindow)) return FALLBACK_WINDOW / 5;
  const fifth = Math.ceil(contextWindow / 5);
  return validTokenCount(WORKING_SET_TOKENS) ? Math.min(fifth, WORKING_SET_TOKENS) : fifth;
}

function* ancestors(sm: ExtensionContext["sessionManager"]) {
  if (!sm.getLeafEntry || !sm.getEntry) {
    const branch = sm.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) yield branch[i];
    return;
  }
  let entry = sm.getLeafEntry();
  while (entry) {
    yield entry;
    entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
  }
}

function recordedTokens(entry: SessionEntry, window: number) {
  if (entry.type === "compaction") return 0;
  const value = entry.type === "custom_message" && entry.customType === USAGE_REMINDER ? entry.details
    : entry.type === "custom" && entry.customType === WATERMARK ? entry.data : undefined;
  // Read pre-cap logs as absolute tokens. Only numeric reminders used the 1M scale.
  if (typeof value === "number" && window === FALLBACK_WINDOW && levels.includes(value / 10_000)) return value;
  if (!value || typeof value !== "object" || !("window" in value) || value.window !== window) return;
  if ("at" in value && typeof value.at === "number" && Number.isFinite(value.at) && value.at >= 0) return value.at;
  if ("level" in value && typeof value.level === "number" && (value.level === 0 || levels.includes(value.level))) {
    return Math.ceil(window * value.level / 100);
  }
}

export function registerUsageReminders(pi: ExtensionAPI): void {
  // Only committed ancestors count. Cache by entry identity, not by session or
  // leaf ID, so /tree and discarded boundary drafts need no invalidation.
  const byWindow = new Map<number, WeakMap<SessionEntry, number>>();
  function watermark(ctx: ExtensionContext, window: number) {
    let cache = byWindow.get(window);
    if (!cache) byWindow.set(window, cache = new WeakMap());
    let leaf: SessionEntry | undefined;
    let mark = 0;
    for (const entry of ancestors(ctx.sessionManager)) {
      leaf ??= entry;
      const found = cache.get(entry) ?? recordedTokens(entry, window);
      if (found !== undefined) {
        mark = found;
        break;
      }
    }
    if (leaf) cache.set(leaf, mark);
    return mark;
  }

  function reminder(ctx: ExtensionContext) {
    if (ctx.signal?.aborted) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || !Number.isFinite(usage.tokens) || usage.tokens <= 0) return;
    const { tokens } = usage;
    const contextWindow = usage.contextWindow ?? ctx.model?.contextWindow ?? 0;
    const window = validTokenCount(contextWindow) ? contextWindow : FALLBACK_WINDOW;
    const target = workingSetTarget(contextWindow);
    const capped = target < window / 5;
    // Keep exact fifths on small/unknown windows. Otherwise stop at the multiple
    // nearest 80% (480k on 600k, 768k on 1M), without a short final interval.
    const step = capped ? target : window / 5;
    const last = Math.round(window * 0.8 / step);
    const stage = (n: number) => Math.min(last, Math.floor(n / step));
    const previous = watermark(ctx, window);
    const priorStage = stage(previous);
    const current = stage(tokens);
    // Include the old percentage for older readers. `at` preserves the actual
    // reading across reloads/config changes; a silent reset stores the retained rung.
    const details = (at: number) => {
      const level = levels.find(n => at * 100 >= window * n) ?? 0;
      return capped ? { window, level, at } : { window, level };
    };
    if (current <= priorStage) {
      const retained = stage(tokens + step / 4);
      if (retained < priorStage) {
        return { type: "custom" as const, customType: WATERMARK, data: details(Math.ceil(retained * step)) };
      }
      return;
    }
    // A jump just shy of the next rung shouldn't prompt again a few tokens later.
    if (capped && tokens - previous < step / 4) return;
    const active = activeTools(pi);
    if (active && (!active.has("context_status") || !active.has("fold_context"))) return;
    const threshold = Math.ceil(current * step);
    return {
      type: "custom_message" as const,
      customType: USAGE_REMINDER,
      details: !capped && window === FALLBACK_WINDOW ? threshold : details(tokens),
      display: false,
      content: `[Automatic context reminder: estimated usage reached ${threshold / 1000}k tokens. ` +
        'At a natural phase boundary, check context_status({view:"recommended"}). ' +
        'Preserve key constraints, unresolved work and references for verification. ' +
        'Then fold large results from completed work in batches. If there is no gain, continue without polling.]',
    };
  }

  pi.on("before_agent_start", (_event, ctx) => {
    const entry = reminder(ctx);
    if (entry?.type === "custom") pi.appendEntry(entry.customType, entry.data);
    if (entry?.type === "custom_message") {
      const { type, ...message } = entry;
      return { message };
    }
  });
  pi.on("turn_end", (event, ctx) => {
    // Usage excludes draft edits. Wait for a natural check after a fold attempt,
    // even if rejected, rather than immediately asking for another one.
    if (event.outcome !== "completed" || event.toolResults?.some(r => r.toolName === "fold_context") ||
        event.entries.some(e => e.type === "compaction" || e.type === "context_edit" ||
          e.customType === USAGE_REMINDER || e.customType === WATERMARK)) return;
    const entry = reminder(ctx);
    if (entry) return { entries: [...event.entries, entry] };
  });
}
