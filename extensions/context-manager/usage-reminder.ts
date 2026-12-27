import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const USAGE_REMINDER = "context-manager/usage-reminder/v1";
const thresholds = [800_000, 600_000, 400_000, 200_000];

function reminder(ctx: ExtensionContext) {
  const tokens = ctx.getContextUsage()?.tokens;
  if (tokens == null || !Number.isFinite(tokens)) return;
  const threshold = thresholds.find(limit => tokens >= limit);
  if (!threshold) return;

  // The committed message doubles as a branch-local watermark, including after /reload.
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "compaction") break;
    if (entry.type === "custom_message" && entry.customType === USAGE_REMINDER &&
        typeof entry.details === "number" && entry.details >= threshold) return;
  }
  return {
    customType: USAGE_REMINDER,
    details: threshold,
    display: false,
    content: `[Automatic context reminder: estimated usage reached ${threshold / 1000}k tokens. ` +
      "Preserve current requirements and unresolved work. Consider folding completed exploration in batches.]",
  };
}

export function registerUsageReminders(pi: ExtensionAPI): void {
  // Include an existing long session on its first prompt, and long tool loops
  // on their next natural inference. Never request an extra model turn.
  pi.on("before_agent_start", (_event, ctx) => {
    const message = reminder(ctx);
    if (message) return { message };
  });
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || ctx.signal?.aborted ||
        event.entries.some(entry => entry.type === "compaction")) return;
    const message = reminder(ctx);
    if (message) return { entries: [...event.entries, { type: "custom_message", ...message }] };
  });
}
