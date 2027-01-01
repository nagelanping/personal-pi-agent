import assert from "node:assert/strict";
import test from "node:test";
import "../message-editor/resolve-pi.mjs";

const { AssistantMessageComponent, UserMessageComponent, initTheme, getMarkdownTheme } =
  await import("@earendil-works/pi-coding-agent");
const { Box, Container, Markdown, ScrollView, Text, TuiAltScreen, stripTerminalSequences } =
  await import("@earendil-works/pi-tui");
const { default: fullscreenCopy } = await import("../fullscreen-copy.ts");
initTheme("dark", false);

const original = TuiAltScreen.prototype.getActiveSelectionText;
const example = "机主，已确认 Pi 的 `/copy` 取的是最近一条助手消息的文本，而全屏鼠标拖选取的是排版后的屏幕行。我会继续核对 compact 模式加了哪些空白，并用同一段原文在不同宽度下验证。";
const assistant = (text, theme = getMarkdownTheme()) =>
  new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }] }, true, theme);

function install(t, mode = "tui", notify = assert.fail) {
  const hooks = {};
  fullscreenCopy({ on: (name, hook) => { hooks[name] = hook; } });
  const start = mode => hooks.session_start({}, { mode, ui: { notify } });
  const stop = () => hooks.session_shutdown({ reason: "reload" });
  t.after(stop);
  start(mode);
  return { start, stop };
}

// Use Pi's real layout, mouse decoder and clipboard dispatch without touching
// the system clipboard or starting a terminal input loop.
function screen(width, ...children) {
  const doc = new Container();
  const chat = new Container();
  doc.addChild(chat);
  for (const child of children) chat.addChild(child);
  const view = new ScrollView(doc, { primary: true, scrollbar: "never" });
  const clipboard = [];
  const terminal = { columns: width, rows: 50, write() {} };
  const ui = new TuiAltScreen(terminal, false, undefined, {
    copySelection(text) { clipboard.push(text); return true; },
  });
  ui.flash = () => {};
  ui.setLayoutRoot(view);
  function render(columns) {
    terminal.columns = columns;
    ui.stopped = false;
    ui.altScreenActive = true;
    ui.doRender();
    ui.stopped = true;
    return doc.render(columns).map(line => stripTerminalSequences(line).trimEnd());
  }
  function select(y, x, y2, x2) {
    ui.selectionAnchor = { row: y, col: x, scrollView: view };
    ui.selectionFocus = { row: y2, col: x2, scrollView: view };
    return ui.getActiveSelectionText();
  }
  function drag(y, x, y2, x2) {
    ui.resetTextSelection();
    ui.handleViewportInput(`\x1b[<0;${x + 1};${y + 1}M`);
    ui.handleViewportInput(`\x1b[<32;${x2 + 1};${y2 + 1}M`);
    ui.handleViewportInput(`\x1b[<0;${x2 + 1};${y2 + 1}m`);
  }
  return { ui, lines: render(width), render, select, drag, clipboard };
}

test("fullscreen mouse release copies only the selected text across 哪/些 in either direction", async t => {
  install(t);
  const { ui, lines, drag, clipboard } = screen(124, assistant(example));
  assert.ok(lines[1].endsWith("哪") && lines[2].startsWith(" 些"));
  const before = ui.getScreenLines();
  drag(1, 0, 2, 123);
  assert.equal(original.call(ui), lines.slice(1).join("\n"));
  assert.deepEqual(clipboard, [example.replaceAll("`", "")]);
  drag(2, 2, 1, 122);
  assert.equal(clipboard[1], "哪些");
  ui.setCopyOnSelect(false);
  drag(1, 121, 2, 1);
  assert.equal(clipboard.length, 2);
  assert.equal(await ui.copyActiveSelectionToClipboard(), true);
  assert.equal(clipboard[2], "哪些");
  assert.deepEqual(ui.getScreenLines(), before);
});

test("user paragraphs, hard breaks, multiple spaces and repeated text survive reflow", t => {
  install(t);
  const text = "一二三四五六七八九十\n第二行\n\nalpha   beta gamma\n\n" + example;
  const { render, select } = screen(22, new UserMessageComponent(text));
  for (const width of [22, 38, 124, 192, 22]) {
    const lines = render(width);
    assert.equal(select(1, 0, lines.length - 2, width - 1), text.replaceAll("`", ""));
  }
});

test("manual copy keeps an active selection when it covers only a visual line break", async t => {
  install(t);
  const { ui, drag, clipboard } = screen(14, assistant("abcdefghijklmn"));
  ui.setCopyOnSelect(false);
  drag(1, 13, 2, 0);
  // Pi falls back to copying the entire last reply if this check fails.
  assert.equal(ui.hasActiveSelection(), true);
  await ui.copyActiveSelectionToClipboard();
  assert.deepEqual(clipboard, ["\n"]);
});

test("selected spaces survive Pi's trimEnd, but right padding does not", t => {
  install(t);
  const { drag, clipboard, select } = screen(32, assistant("alpha    beta\nnext\n\n```py\na  \n  b\n```"));
  drag(1, 1, 1, 8);
  drag(1, 8, 1, 6);
  assert.deepEqual(clipboard, ["alpha   ", "   "]);
  assert.equal(select(1, 0, 1, 31), "alpha    beta");
  assert.equal(select(1, 16, 1, 31), undefined);
  assert.equal(select(5, 0, 6, 31), "a  \n  b");
});

test("a selection starting inside or past a wrapped code indent clips that indent", t => {
  install(t);
  const { drag, lines, clipboard } = screen(14, assistant("```py\n    abcdefghijklmnopqrstuvwxyz\n```"));
  assert.equal(lines[2], "");
  drag(2, 12, 3, 3);
  drag(3, 3, 2, 5);
  drag(2, 0, 3, 3);
  assert.deepEqual(clipboard, ["abc", "  abc", "    abc"]);
});

test("literal bars on wrapped rows survive list and quote padding with LF or CRLF", t => {
  install(t);
  for (const eol of ["\n", "\r\n"]) {
    for (const prefix of ["- ", "> "]) {
      for (const tail of ["│ test", "│ │ test", "│"]) {
        const text = `abcdefghi ${tail}`;
        const { lines, select } = screen(14, assistant(`${prefix}${text}${eol}${eol}abcdefghijklmn`));
        assert.equal(select(1, 0, 2, 13), (prefix === "> " ? "│ " : prefix) + text);
        assert.equal(select(lines.length - 2, 0, lines.length - 1, 13), "abcdefghijklmn");
      }
    }
  }
});

test("quoted and listed rules or tables do not break copying nearby paragraphs", t => {
  install(t);
  const text = "abcdefghijklmn";
  for (const block of ["> quote\n>\n> ---", "- item\n\n  ---", "> | A | B |\n> |---|---|\n> | first column | two |"]) {
    const { lines, select } = screen(14, assistant(`${text}\n\n${block}\n\n${text}`));
    assert.equal(select(1, 0, 2, 13), text);
    assert.equal(select(lines.length - 2, 0, lines.length - 1, 13), text);
  }
});

test("a failing re-lex falls back for that component only and is not retried on the same frame", t => {
  const warnings = [];
  install(t, "tui", message => warnings.push(message));
  let calls = 0;
  const md = new Markdown("original", 1, 0, getMarkdownTheme(), undefined, {
    transform(text) {
      if (++calls > 1) throw new Error("failed to re-lex");
      return text;
    },
  });
  const { select } = screen(14, md, assistant("abcdefghijklmn"));
  md.cachedTokens = undefined;
  assert.equal(select(0, 0, 0, 13), " original");
  assert.equal(select(0, 0, 3, 13), " original\n\nabcdefghijklmn");
  assert.equal(select(2, 0, 3, 13), "abcdefghijklmn");
  assert.equal(calls, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /failed to re-lex/);
});

test("fenced code loses only display indentation, even around blank rows and long identifiers", t => {
  install(t);
  const body = "if ready:\n    first = very_long_tag_for_this_line\n    if second:\n        return True\n\nmore(things)";
  const code = "```py\n" + body + "\n```";
  for (const indent of ["", "  ", "    "]) {
    const { render, select } = screen(80, assistant(code, { ...getMarkdownTheme(), codeBlockIndent: indent }));
    for (const width of [80, 10, 15, 24, 36]) {
      const lines = render(width);
      assert.equal(select(1, 0, lines.length - 1, width - 1), code);
      assert.equal(select(2, 0, lines.length - 2, width - 1), body);
    }
    render(80);
    assert.equal(select(3, indent.length + 3, 3, indent.length + 9), "  first");
  }
});

test("code selected inside a list or quote is independent of the surrounding indentation", t => {
  install(t);
  const body = "if a:\n    return some_really_long_function(t)";
  for (const prefix of ["- item\n\n  ", "> "]) {
    const block = ("```py\n" + body + "\n```").replaceAll("\n", "\n" + prefix.slice(-2));
    for (const width of [14, 26, 80]) {
      const { lines, select } = screen(width, assistant(prefix + block));
      const opening = lines.findIndex(line => line.endsWith("```py"));
      assert.equal(select(opening + 1, 0, lines.length - 2, width - 1), body);
      // The drag touches both fence rows but selects only their empty margins.
      assert.equal(select(opening, width - 1, lines.length - 1, 0), "\n" + body + "\n");
      const indent = prefix === "> " ? "│ " : "  ";
      assert.equal(select(opening, 0, lines.length - 1, width - 1),
        ["```py", ...body.split("\n"), "```"].map(line => indent + line).join("\n"));
    }
  }
});

test("deep code indentation can disappear while its list or quote prefix stays on screen", t => {
  install(t);
  const intro = "abcdefghijklmnop";
  const body = "        return something";
  for (const prefix of ["- item\n\n  ", "> "]) {
    const code = ("```py\n" + body + "\n```").replaceAll("\n", "\n" + prefix.slice(-2));
    const { lines, drag, clipboard } = screen(12, assistant(`${intro}\n\n${prefix}${code}`));
    const opening = lines.findIndex(line => line.endsWith("```py"));
    drag(1, 0, 2, 11);
    drag(opening + 1, 0, lines.length - 2, 11);
    drag(opening + 1, 4, opening + 1, 6);
    assert.deepEqual(clipboard, [intro, body, "etu"]);
  }
});

test("Text notices, nested padding and Markdown keep their own boundaries", t => {
  install(t);
  const notice = "Codex\n" + example;
  const box = new Box(2, 0);
  box.addChild(new Text("\x1b[36mCodex\x1b[0m\n" + example, 0, 0));
  const text = "- long list item 中文内容继续展开\n- item two\n\n**abc**   def";
  const { lines, select } = screen(18, box, assistant(text));
  assert.equal(select(0, 0, lines.length - 1, 17), notice + "\n\n" + text.replaceAll("**", ""));
});

test("expired tokens use the original transform width; unknown and non-scroll selections stay native", t => {
  install(t);
  const calls = [];
  const md = new Markdown("original", 1, 0, getMarkdownTheme(), undefined, {
    transform(_, width) { calls.push(width); return `width ${width} 中文内容测试`; },
  });
  const other = { render: () => ["  fixed", "  lines"] };
  const { ui, lines, select } = screen(14, md, other);
  md.cachedTokens = undefined;
  assert.equal(select(0, 0, lines.length - 3, 13), "width 12 中文内容测试");
  assert.equal(select(0, 0, lines.length - 1, 13), "width 12 中文内容测试\n  fixed\n  lines");
  assert.deepEqual(calls, [12, 12]);
  ui.selectionAnchor = { row: 0, col: 0 };
  ui.selectionFocus = { row: 1, col: 13 };
  assert.equal(ui.getActiveSelectionText(), original.call(ui));
});

test("only TUI sessions install the hook and reload restores the previous method", t => {
  const { start, stop } = install(t, "rpc");
  const proto = TuiAltScreen.prototype;
  assert.equal(proto.getActiveSelectionText, original);
  start("tui");
  const installed = proto.getActiveSelectionText;
  assert.notEqual(installed, original);
  start("tui");
  assert.equal(proto.getActiveSelectionText, installed);
  stop();
  assert.equal(proto.getActiveSelectionText, original);
  start("tui");
  stop();
  assert.equal(proto.getActiveSelectionText, original);
});
