import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  Box, Markdown, MouseRegion, Text, TuiAltScreen, sliceByColumn,
  stripTerminalSequences as plain, visibleWidth,
  type DefaultTextStyle, type MarkdownOptions, type MarkdownTheme,
} from "@earendil-works/pi-tui";

// Pi exposes no selection formatter. Read the last fullscreen layout only at
// copy time; never add markers to terminal output or mutate a component cache.
type Point = { row: number; col: number; scrollView?: { child: unknown } };
type Bounds = { start: Point; end: Point };
type Viewport = {
  getActiveSelectionText(): string | undefined;
  getSelectionBounds(): Bounds | undefined;
  getSelectionColumns(line: string, row: number, bounds: Bounds): { start: number; end: number };
  getSelectionSourceLine(point: Point): string;
};
type Layout = {
  children: unknown[];
  entries: ({ kind: "nested"; childLines: Layout } | { kind: "lines"; lines: string[] })[];
  height: number;
};
type Leaf = {
  cachedText: string;
  cachedWidth: number;
  cachedLines: string[];
  paddingX: number;
  paddingY: number;
};
type Token = { type: string; raw: string };
type MarkdownCache = Leaf & {
  theme: MarkdownTheme;
  options: MarkdownOptions;
  defaultTextStyle?: DefaultTextStyle;
  cachedTokens?: WeakRef<{ tokens: Token[] }>;
  renderToken(token: Token, width: number, next?: string, style?: unknown): string[];
};
type Row = { skip: number; hardBreak: boolean; text: string; hiddenIndent: string; codePrefix?: string };

// Use Pi's inline formatting (including link labels, transformations and math),
// not the raw assistant message. Only lists and quotes wrap inside renderToken.
function* logicalLines(leaf: Leaf, markdown: boolean) {
  if (!markdown) {
    for (const text of leaf.cachedText.replaceAll("\t", "   ").split(/\r\n?|\n/)) {
      yield { text: plain(text), codePrefix: undefined, hanging: false };
    }
    return;
  }
  const md = leaf as MarkdownCache;
  const width = Math.max(1, md.cachedWidth - 2 * md.paddingX);
  // Pi expands tabs before lexing. On this private renderer only, a tab marks
  // where the code starts, even inside a list or quote. It never reaches the TUI.
  const scratch = new Markdown(md.cachedText, md.paddingX, 0,
    { ...md.theme, highlightCode: undefined, codeBlockIndent: "\t" }, md.defaultTextStyle, md.options);
  const parser = scratch as unknown as MarkdownCache;
  let tokens = md.cachedTokens?.deref()?.tokens;
  if (!tokens) {
    // Pi holds the parsed tokens weakly. Re-lex old messages at their real
    // width so width-dependent transformers see the same input as before.
    scratch.render(md.cachedWidth);
    tokens = parser.cachedTokens?.deref()?.tokens;
  }
  if (!tokens) return;
  // Unwrap prose in lists/quotes without stretching nested rules, tables or
  // equations. Pi already subtracts the bullet/border width on the way down.
  const render = parser.renderToken.bind(parser);
  let extra = 0;
  parser.renderToken = (token, columns, next, style) => {
    const fixed = token.type === "hr" || token.type === "table" || token.type === "latexBlock";
    return render(token, fixed ? Math.max(1, columns - extra) : columns, next, style);
  };
  for (const [i, token] of tokens.entries()) {
    const hanging = token.type === "list" || token.type === "blockquote";
    extra = hanging ? Math.max(0, token.raw.length * 2 + 16 - width) : 0;
    const lines = parser.renderToken(token, width + extra, tokens[i + 1]?.type);
    for (const line of lines) {
      for (const part of line.split(/\r\n?|\n/)) {
        const text = plain(part);
        const code = /^((?:│ | )*)\t/.exec(text);
        const content = code ? text.slice(code[0].length) : hanging ? text.trimEnd() : text;
        yield { text: content, codePrefix: code?.[1], hanging };
      }
    }
  }
}

function continuationPrefix(painted: string, text: string, cursor: number) {
  const prefix = /^(?:│(?: |$)| )*/.exec(painted)![0];
  // A literal │ may follow the list padding or the quote border. Keep the
  // longest suffix that actually matches the unwrapped content.
  if (prefix.includes("│")) {
    const rest = text.slice(cursor).trimStart();
    for (let i = prefix.indexOf("│"); i >= 0; i = prefix.indexOf("│", i + 1)) {
      if (rest.startsWith(painted.slice(i))) return prefix.slice(0, i);
    }
  }
  return prefix;
}

// Match whole logical lines against the actual painted rows. A soft break
// may consume zero spaces (CJK, URLs), several spaces, or even a whole row
// of indentation before an overlong word. Never guess from terminal width.
function mapRows(leaf: Leaf, markdown: boolean): Row[] | undefined {
  const pad = markdown ? leaf.paddingX : Math.min(leaf.paddingX, Math.floor((leaf.cachedWidth - 1) / 2));
  const codeIndent = markdown ? plain((leaf as MarkdownCache).theme.codeBlockIndent ?? "  ") : "";
  const rows: Row[] = [];
  const end = leaf.cachedLines.length - leaf.paddingY;
  for (const line of logicalLines(leaf, markdown)) {
    const text = line.text.trimEnd();
    let cursor = 0;
    let first = true;
    do {
      const index = leaf.paddingY + rows.length;
      if (index >= end) return;
      const painted = plain(leaf.cachedLines[index]).slice(pad).trimEnd();
      let prefix = "";
      if (first && line.codePrefix !== undefined) {
        // Pi can drop an over-wide indent before adding the list/quote prefix.
        const indent = line.codePrefix + codeIndent;
        if (painted.startsWith(indent) || painted === indent.trimEnd()) prefix = indent;
        else if (painted.startsWith(line.codePrefix)) prefix = line.codePrefix;
      } else if (!first && line.hanging) {
        prefix = continuationPrefix(painted, text, cursor);
      }
      const part = painted.slice(prefix.length);
      const gap = text.startsWith(part, cursor) ? "" : /^\s*/.exec(text.slice(cursor))![0];
      cursor += gap.length;
      if (!text.startsWith(part, cursor)) return;
      // A wrap consumes spaces at the end of the preceding row. Give them
      // back to that row so a partial selection can start inside the gap.
      if (!first && gap) rows[rows.length - 1].text += gap;
      rows.push({ skip: pad + visibleWidth(prefix), hardBreak: first, text: part,
        hiddenIndent: first ? gap : "", codePrefix: line.codePrefix });
      cursor += part.length;
      first = false;
    } while (cursor < text.length);
    rows[rows.length - 1].text += line.text.slice(cursor);
  }
  return rows.length === end - leaf.paddingY ? rows : undefined;
}

// Container snapshots keep both nested layouts and flat child outputs.
// Resolve by document row, not by searching for text (which may repeat).
function visit(component: unknown, top: number, left: number, height: number | undefined,
  bounds: Bounds, apply: (leaf: Leaf, markdown: boolean, top: number, left: number) => void) {
  if (component instanceof MouseRegion) component = (component as unknown as { child: unknown }).child;
  if (component instanceof Markdown || component instanceof Text) {
    const leaf = component as unknown as Leaf;
    if (leaf.cachedLines && (height === undefined || height === leaf.cachedLines.length)) {
      apply(leaf, component instanceof Markdown, top + leaf.paddingY, left);
    }
    return;
  }
  const node = component as { childLines?: Layout; paddingX: number; paddingY: number };
  const layout = node?.childLines;
  if (!layout) return;
  const padY = component instanceof Box ? node.paddingY : 0;
  if (height !== undefined && height !== layout.height + 2 * padY) return;
  top += padY;
  if (component instanceof Box) left += node.paddingX;
  for (const [i, entry] of layout.entries.entries()) {
    if (top > bounds.end.row) break;
    const size = entry.kind === "nested" ? entry.childLines.height : entry.lines.length;
    if (size && top + size > bounds.start.row) visit(layout.children[i], top, left, size, bounds, apply);
    top += size;
  }
}

// Pi also queries the selection before a manual copy. Cached line arrays are
// immutable and replaced on edits or resize; don't retain the message itself.
const mappedRows = new WeakMap<string[], Row[] | null>();

function cleanSelection(ui: Viewport, native: string | undefined, warn: (error: unknown) => void) {
  const bounds = ui.getSelectionBounds();
  if (!bounds?.start.scrollView) return native;
  const { start, end } = bounds;
  // Pi trims every selected row, even when the selection ends in the middle
  // of the text. A selection of real spaces alone can therefore be undefined.
  const pieces = (native ?? "").split("\n");
  if (pieces.length !== end.row - start.row + 1) return native;
  const separators: string[] = pieces.map((_, i) => i ? "\n" : "");
  visit(bounds.start.scrollView.child, 0, 0, undefined, bounds, (leaf, markdown, top, left) => {
    let rows = mappedRows.get(leaf.cachedLines);
    if (rows === undefined) {
      try {
        rows = mapRows(leaf, markdown) ?? null;
      } catch (error) {
        rows = null;
        warn(error);
      }
      mappedRows.set(leaf.cachedLines, rows);
    }
    if (!rows) return;
    const from = Math.max(start.row, top);
    const to = Math.min(end.row, top + rows.length - 1);
    for (let row = from; row <= to; row++) {
      const source = ui.getSelectionSourceLine({ ...start, row });
      const expected = " ".repeat(left) + plain(leaf.cachedLines[leaf.paddingY + row - top]);
      if (plain(source).trimEnd() !== expected.trimEnd()) return;
    }
    let fence: number | undefined;
    for (let row = from; row <= to; row++) {
      const i = row - start.row;
      const { skip, hardBreak, text, hiddenIndent, codePrefix } = rows[row - top];
      const source = ui.getSelectionSourceLine({ ...start, row });
      const columns = ui.getSelectionColumns(source, row, bounds);
      const x = left + skip;
      const begin = Math.max(0, columns.start - x);
      const limit = row === end.row ? columns.end - x : Infinity;
      pieces[i] = sliceByColumn(text, begin, limit - begin, true);
      if (hiddenIndent && pieces[i] && columns.start === 0) pieces[i] = hiddenIndent + pieces[i];
      // Restore the container only when both fences, not just the margins
      // of their rows, are selected. Code copied on its own stays unindented.
      if (markdown && hardBreak && codePrefix === undefined) {
        const selectedFence = pieces[i].includes("```");
        if (selectedFence && fence !== undefined) {
          for (let j = fence + 1; j < i; j++) {
            const line = rows[start.row + j - top];
            if (line.hardBreak && line.codePrefix) pieces[j] = line.codePrefix + pieces[j];
          }
        }
        fence = selectedFence ? i : undefined;
      }
      if (i && !hardBreak) separators[i] = "";
    }
  });
  return pieces.map((piece, i) => separators[i] + piece).join("");
}

export default function fullscreenCopy(pi: ExtensionAPI) {
  let uninstall: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || uninstall) return;
    const proto = TuiAltScreen.prototype as unknown as Viewport;
    const original = proto.getActiveSelectionText;
    if (![original, proto.getSelectionBounds, proto.getSelectionColumns, proto.getSelectionSourceLine]
      .every(method => typeof method === "function")) {
      ctx.ui.notify("fullscreen-copy：此版本的 Pi 不支持选区修正，已保留原生复制。", "warning");
      return;
    }
    let active = true;
    let warned = false;
    function warn(error: unknown) {
      if (warned) return;
      warned = true;
      ctx.ui.notify(`fullscreen-copy：无法还原的内容将使用原生复制。${String(error)}`, "warning");
    }
    function copy(this: Viewport) {
      const native = original.call(this);
      if (!active) return native;
      try {
        // Never turn a native selection into "no selection": manual copy
        // would then copy the entire last assistant reply instead.
        return cleanSelection(this, native, warn) || native;
      } catch (error) {
        warn(error);
        return native;
      }
    }
    proto.getActiveSelectionText = copy;
    uninstall = () => {
      active = false;
      if (proto.getActiveSelectionText === copy) proto.getActiveSelectionText = original;
    };
  });
  pi.on("session_shutdown", () => {
    uninstall?.();
    uninstall = undefined;
  });
}
