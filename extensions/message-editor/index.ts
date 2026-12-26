import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Editor, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { idle, targets, unchanged, unsupported, type Target } from "./model.ts";
import { bindDisplayHook, canSave, commit, unbindDisplayHook } from "./runtime.ts";

const overlay = {
  overlay: true,
  overlayOptions: { width: "90%" },
  blocked: { kind: "question", message: "历史正文" },
} as const;
const role = (t: Target) => (t.role === "assistant" ? "模型" : "用户");
const key = (t: Target) => JSON.stringify([t.sessionId, t.sessionFile, t.targetId, t.role, t.original]);
const safe = (text: string) => text.replaceAll("\t", "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "�");
const snippet = (text: string) =>
  safe(Array.from(text.slice(0, 320)).slice(0, 160).join("")).replace(/\s+/g, " ");
type Choice = { target: Target; action: "edit" | "restore" | "draft" };

function choose(
  ctx: ExtensionCommandContext,
  rows: Target[],
  readonlyFallback: string | undefined,
  drafts: Map<string, string>,
) {
  const writable = !readonlyFallback;
  return ctx.ui.custom<Choice | undefined>((tui, theme, kb, done) => {
    let index = rows.findLastIndex((t) => !t.readonlyReason);
    if (index < 0) index = rows.length - 1;
    let original = false,
      offset = 0,
      page = 1;
    let cached: { text: string; width: number; lines: string[] } | undefined;
    const reason = (t: Target) => t.readonlyReason || readonlyFallback;
    const changed = (t: Target) => t.revisionId && t.original !== t.text;
    return {
      invalidate() {
        cached = undefined;
      },
      handleInput(data) {
        const target = rows[index];
        if (kb.matches(data, "tui.select.cancel")) return done(undefined);
        if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
          index = Math.max(
            0,
            Math.min(rows.length - 1, index + (kb.matches(data, "tui.select.up") ? -1 : 1)),
          );
          original = false;
          offset = 0;
        } else if (kb.matches(data, "tui.select.pageUp") || matchesKey(data, "left")) offset -= page;
        else if (kb.matches(data, "tui.select.pageDown") || matchesKey(data, "right")) offset += page;
        else if (!reason(target)) {
          if (kb.matches(data, "tui.select.confirm"))
            return done({ target, action: original ? "restore" : "edit" });
          if ((matchesKey(data, "r") || matchesKey(data, "shift+r") || data === "R") && changed(target)) {
            original = !original;
            offset = 0;
          } else if (
            !original &&
            (matchesKey(data, "d") || matchesKey(data, "shift+d") || data === "D") &&
            drafts.has(key(target))
          )
            return done({ target, action: "draft" });
        }
        tui.requestRender();
      },
      render(width) {
        const height = Math.min(tui.terminal.rows, Math.max(5, tui.terminal.rows - 3));
        const count = Math.max(1, Math.min(7, rows.length, Math.floor(height / 3)));
        const start = Math.max(0, Math.min(rows.length - count, index - Math.floor(count / 2)));
        const t = rows[index],
          text = original ? t.original : t.text;
        if (!cached || cached.text !== text || cached.width !== width) {
          cached = { text, width, lines: wrapTextWithAnsi(safe(text), Math.max(2, width)) };
        }
        const lines = cached.lines;
        page = Math.max(1, height - count - 3);
        offset = Math.max(0, Math.min(offset, lines.length - page));
        const hint = reason(t)
          ? `只读：${reason(t)}`
          : original
            ? "Enter 确认恢复 · R 返回"
            : `Enter 编辑${changed(t) ? " · R 预览原文" : ""}${drafts.has(key(t)) ? " · d 打开保留稿" : ""}`;
        return [
          theme.fg("accent", `${writable ? "历史正文" : "只读预览"} · 当前分支 ${index + 1}/${rows.length}`),
          ...rows.slice(start, start + count).map((row, i) => {
            const selected = start + i === index;
            return theme.fg(
              selected ? "accent" : "muted",
              `${selected ? ">" : " "} ${start + i + 1} ${role(row)}${row.revisionId ? "*" : ""} ${snippet(row.text)}`,
            );
          }),
          theme.fg(
            "accent",
            `${role(t)} · ${original ? "首次原文" : "当前正文"} ${offset + 1}–${Math.min(lines.length, offset + page)}/${lines.length}`,
          ),
          ...lines.slice(offset, offset + page),
          theme.fg(reason(t) ? "warning" : "muted", `${hint} · ↑↓ 选择 · ←→ 翻页 · Esc 退出`),
        ].map((line) => truncateToWidth(line, width));
      },
    };
  }, overlay);
}

function edit(ctx: ExtensionCommandContext, target: Target, draft?: string) {
  return ctx.ui.custom<string | undefined>((tui, theme, kb, done) => {
    const accent = (s: string) => theme.fg("accent", s);
    const editor = new Editor(tui, {
      borderColor: accent,
      selectList: {
        selectedPrefix: accent,
        selectedText: accent,
        description: accent,
        scrollInfo: accent,
        noMatch: accent,
      },
    });
    // Pi's default submit trims Markdown. Read the literal buffer instead.
    editor.disableSubmit = true;
    editor.setText(draft ?? target.text);
    let error = "";
    let paste: string | undefined;
    const isBackslashNewline = () => {
      const { line, col } = editor.getCursor();
      return (editor.getLines()[line] ?? "").slice(0, col).endsWith("\\");
    };
    return {
      get focused() {
        return editor.focused;
      },
      set focused(value: boolean) {
        editor.focused = value;
      },
      invalidate() {
        editor.invalidate();
      },
      render(width) {
        return [
          truncateToWidth(
            accent(`${role(target)}${draft === undefined ? "" : " · 保留稿"} · 保留后文，仅当前分支`),
            width,
          ),
          ...editor.render(width),
          truncateToWidth(error || "Enter 保存 · Shift+Enter / Ctrl+J 换行 · Esc 取消", width),
        ];
      },
      handleInput(data) {
        // Prompt paste markers can collide with literal [paste #N] in Markdown.
        // Insert each paste literally as a single undo unit instead.
        while (paste !== undefined || data.startsWith("\x1b[200~")) {
          paste = paste === undefined ? data.slice(6) : paste + data;
          const end = paste.indexOf("\x1b[201~");
          if (end < 0) return;
          const text = paste.slice(0, end).replace(/\r\n?/g, "\n");
          data = paste.slice(end + 6);
          paste = undefined;
          if (unsupported.test(text)) error = "未粘贴：含制表符或控制字符";
          else {
            error = "";
            editor.insertTextAtCursor(text);
          }
          tui.requestRender();
          if (!data) return;
        }
        if (kb.matches(data, "tui.select.cancel")) return done(undefined);
        error = "";
        if (kb.matches(data, "tui.input.newLine") || data === "\n") {
          editor.handleInput(data);
        } else if (kb.matches(data, "tui.input.submit")) {
          if (isBackslashNewline()) {
            editor.handleInput("\x7f");
            editor.handleInput("\n");
          } else {
            const text = editor.getText();
            if (text.trim() && !unsupported.test(text)) return done(text);
            error = "不能保存空白正文或控制字符";
          }
        } else editor.handleInput(data);
        tui.requestRender();
      },
    };
  }, overlay);
}

export default function messageEditor(pi: ExtensionAPI) {
  const owner = Symbol("message-editor");
  bindDisplayHook(owner);
  pi.on?.("session_start", (_event, ctx) => bindDisplayHook(owner, ctx));
  pi.on?.("session_shutdown", (event) => unbindDisplayHook(owner, event?.reason, event?.targetSessionFile));

  const drafts = new Map<string, string>();
  let active = false;
  pi.registerCommand("edit", {
    description: "查看、编辑或恢复当前分支的历史正文",
    async handler(_args, ctx) {
      if (!ctx.hasUI || ctx.mode !== "tui") return ctx.ui.notify("/edit 仅支持交互终端", "warning");
      if (active || !idle(ctx)) return ctx.ui.notify("请在会话空闲后打开 /edit", "warning");
      active = true;
      try {
        bindDisplayHook(owner, ctx);
        const writable = canSave(ctx);
        const rows = targets(ctx);
        if (!rows.length) return ctx.ui.notify("当前上下文没有可预览的单段正文", "info");
        const readonlyFallback = writable
          ? undefined
          : !ctx.sessionManager.getSessionFile()
            ? "--no-session 仅支持预览"
            : "当前宿主不支持即时保存";
        const choice = await choose(ctx, rows, readonlyFallback, drafts);
        if (!writable || !choice) return;
        const { action, target } = choice;
        if (!unchanged(ctx, target)) return ctx.ui.notify("上下文已变，请重新打开 /edit", "warning");
        const id = key(target);
        const text =
          action === "restore"
            ? target.original
            : await edit(ctx, target, action === "draft" ? drafts.get(id) : undefined);
        if (text === undefined) return;
        const result = await commit(ctx, target, text);
        if (result === "reload" || result === "saved") {
          drafts.delete(id);
          return ctx.ui.notify(
            result === "reload" ? "已保存，需重新加载" : "已保存，仅当前分支",
            result === "reload" ? "warning" : "info",
          );
        }
        if (result === "same") {
          if (action === "draft") drafts.delete(id);
          return ctx.ui.notify("正文未变", "info");
        }
        if (action !== "restore") drafts.set(id, text);
        const reason = {
          conflict: "会话或修订冲突",
          unknown: "保存结果未知，请先核实",
          invalid: "正文无效",
        }[result];
        const suffix =
          action === "restore" ? "。请在原会话重新打开 /edit 对照" : "。请在原会话重新打开 /edit 对照，按 d 查看保留稿";
        ctx.ui.notify(`${reason}${suffix}`, "warning");
      } catch {
        // A replaced runtime may no longer allow notifications.
        try {
          ctx.ui.notify("无法读取当前会话，请重新打开 /edit", "error");
        } catch {}
      } finally {
        active = false;
      }
    },
  });
}
