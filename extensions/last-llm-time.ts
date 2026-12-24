import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "last-llm";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatStatus(timestampMs: number): string | undefined {
  if (!Number.isFinite(timestampMs)) return undefined;
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return undefined;
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  return `止于 ${month}月${day}日 ${hours}:${minutes}`;
}

function findLastAssistantTimestamp(ctx: ExtensionContext): number | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    // Pi appends the entry at message_end; the message may date from stream start.
    const entryTs = Date.parse(entry.timestamp);
    if (Number.isFinite(entryTs)) return entryTs;
    const msgTs = entry.message.timestamp;
    if (typeof msgTs === "number" && Number.isFinite(msgTs)) return msgTs;
  }
  return undefined;
}

export default function (pi: ExtensionAPI): void {
  const applyStatus = (
    ctx: ExtensionContext,
    timestampMs: number | undefined,
  ): void => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(
      STATUS_KEY,
      timestampMs === undefined ? undefined : formatStatus(timestampMs),
    );
  };

  const restoreFromBranch = (_event: unknown, ctx: ExtensionContext): void => {
    applyStatus(ctx, findLastAssistantTimestamp(ctx));
  };

  pi.on("session_start", restoreFromBranch);
  pi.on("session_tree", restoreFromBranch);

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    applyStatus(ctx, Date.now());
  });

  pi.on("session_shutdown", (_event, ctx) => {
    applyStatus(ctx, undefined);
  });
}
