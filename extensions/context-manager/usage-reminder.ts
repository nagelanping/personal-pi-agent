import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export const USAGE_REMINDER = "context-manager/usage-reminder/v1";
const WATERMARK = "context-manager/usage-watermark/v1";
const MAX_WINDOW = 1_000_000;
const levels = [80, 60, 40, 20];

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

function recordedLevel(entry: SessionEntry, window: number) {
  if (entry.type === "compaction") return 0;
  const value = entry.type === "custom_message" && entry.customType === USAGE_REMINDER ? entry.details
    : entry.type === "custom" && entry.customType === WATERMARK ? entry.data : undefined;
  // The original numeric details are absolute thresholds on the 1M scale.
  if (typeof value === "number" && window === MAX_WINDOW) {
    return levels.find(level => value === level * 10_000);
  }
  if (value && typeof value === "object" && "window" in value && value.window === window &&
      "level" in value && typeof value.level === "number" && (value.level === 0 || levels.includes(value.level))) {
    return value.level;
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
    let level = 0;
    for (const entry of ancestors(ctx.sessionManager)) {
      leaf ??= entry;
      const found = cache.get(entry) ?? recordedLevel(entry, window);
      if (found !== undefined) {
        level = found;
        break;
      }
    }
    if (leaf) cache.set(leaf, level);
    return level;
  }

  function reminder(ctx: ExtensionContext) {
    if (ctx.signal?.aborted) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || !Number.isFinite(usage.tokens) || usage.tokens <= 0) return;
    const { contextWindow, tokens } = usage;
    const window = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.min(contextWindow, MAX_WINDOW) : MAX_WINDOW;
    const previous = watermark(ctx, window);
    const percent = tokens * 100 / window;
    const level = levels.find(n => percent >= n) ?? 0;
    if (level <= previous) {
      // Keep each crossed level armed against jitter until five points below it.
      const retained = levels.find(n => percent >= n - 5) ?? 0;
      if (retained < previous) return { type: "custom" as const, customType: WATERMARK, data: { window, level: retained } };
      return;
    }
    const threshold = Math.ceil(window * level / 100);
    return {
      type: "custom_message" as const,
      customType: USAGE_REMINDER,
      details: window === MAX_WINDOW ? threshold : { window, level },
      display: false,
      content: `[Automatic context reminder: estimated usage reached ${threshold / 1000}k tokens. ` +
        'At a phase boundary, use context_status({view:"segments"}) to find completed work to fold in batches. ' +
        'Keep active requirements and unresolved work. If nothing is reclaimable, continue without polling.]',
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
