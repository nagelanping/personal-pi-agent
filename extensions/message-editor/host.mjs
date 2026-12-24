import { readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { replace, source, targets, unchanged, unsupported } from "./model.ts";

const views = new WeakMap();
export function bindMessageEditor(view) {
  views.set(view.session, view);
}

// Use Pi's raw entries for everything except the latest manual replacements.
// This includes foreign omissions, which should remain visible in the chat.
export function displayEntries(sm, entries) {
  const edits = new Map();
  for (const e of sm.buildContextEntries()) if (e.type === "context_edit") edits.set(e.targetId, e);
  if (![...edits.values()].some((e) => e.source === source)) return entries;
  const changed = new Map(
    targets({ sessionManager: sm })
      .filter((t) => t.revisionId && !t.readonlyReason)
      .map((t) => [t.targetId, t.content]),
  );
  return entries.map((e) =>
    changed.has(e.id) ? { ...e, message: { ...e.message, content: changed.get(e.id) } } : e,
  );
}

// Pi has a single writer per session. Detect an already stale mirror without
// opening a second SessionManager (which could itself migrate the file).
function matchesDisk(sm) {
  const lines = readFileSync(sm.getSessionFile(), "utf8").split("\n");
  if (lines.pop() !== "") return false;
  const entries = [sm.getHeader(), ...sm.getEntries()];
  return (
    entries.length === lines.length &&
    lines.every((line, i) => isDeepStrictEqual(JSON.parse(line), JSON.parse(JSON.stringify(entries[i]))))
  );
}

export function attachMessageEditor(session, ctx, command) {
  const view = views.get(session),
    sm = session.sessionManager;
  if (!view || !sm.getSessionFile() || !command.sourceInfo?.path) return;
  const entry = realpathSync(new URL("./index.ts", import.meta.url));
  try {
    if (![entry, import.meta.dirname].includes(realpathSync(command.sourceInfo.path))) return;
  } catch {
    return;
  }
  ctx.messageEditorV1 = {
    protocol: "atomic-context-edit/v1",
    // No await between revalidation and native append. UI rebuild happens
    // only after the durable entry; never retry if a renderer fails.
    async commit({ expected, edit }) {
      let replacement;
      try {
        if (
          view.session !== session ||
          ctx.sessionManager !== sm ||
          view.sessionManager !== sm ||
          session.isBashRunning ||
          session.hasPendingBashMessages ||
          session._promptPreflightCount ||
          session._pendingNextTurnMessages.length ||
          session._pendingCustomMessages.length ||
          session._isEmittingAgentSettled ||
          session.cacheWarmingStatus?.state === "refreshing" ||
          view.pendingUserInputs.length ||
          view.compactionQueuedMessages.length ||
          !unchanged(ctx, expected) ||
          !matchesDisk(sm)
        )
          return "conflict";
        const content = edit.replacement.content;
        const text = typeof content === "string" ? content : content.find((b) => b.type === "text")?.text;
        if (typeof text !== "string" || !text.trim() || unsupported.test(text) || text === expected.text)
          return "failed";
        replacement = { content: replace(expected.content, text) };
        if (
          !isDeepStrictEqual(edit, { type: "context_edit", targetId: expected.targetId, source, replacement })
        )
          return "failed";
      } catch {
        return "conflict";
      }
      try {
        sm.appendContextEdit(expected.targetId, replacement, source);
      } catch {
        return "unknown";
      }
      try {
        session.refreshContext();
        view.rebuildChatFromMessages();
        view.renderProjectTrustWarningIfNeeded();
        view.footer.invalidate();
        view.ui.requestRender();
        return "saved";
      } catch {
        return "reload";
      }
    },
  };
}
