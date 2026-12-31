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
  renderToken(token: Token, width: number, next?: string): string[];
};
type Row = { skip: number; hardBreak: boolean; gap: string };

// Use Pi's inline formatting (including link labels, transformations and math),
// not the raw assistant message. Only lists and quotes wrap inside renderToken.
function* logicalLines(leaf: Leaf, markdown: boolean) {
  if (!markdown) {
    for (const text of leaf.cachedText.replaceAll("\t", "   ").split(/\r\n?|\n/)) {
      yield { text: plain(text), indent: "", hanging: false };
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
  for (const [i, token] of tokens.entries()) {
    const hanging = token.type === "list" || token.type === "blockquote";
    const columns = hanging ? Math.max(width, token.raw.length * 2 + 16) : width;
    const lines = parser.renderToken(token, columns, tokens[i + 1]?.type);
    for (const line of lines) {
      for (const part of line.split(/\r\n?|\n/)) {
        const text = plain(part);
        const code = /^(?:│ | )*\t/.exec(text);
        const indent = code ? code[0].slice(0, -1) + plain(md.theme.codeBlockIndent ?? "  ") : "";
        yield { text: code ? text.slice(code[0].length) : text, indent, hanging };
      }
    }
  }
}

// Match whole logical lines against the actual painted rows. A soft break
// may consume zero spaces (CJK, URLs), several spaces, or even a whole row
// of indentation before an overlong word. Never guess from terminal width.
function mapRows(leaf: Leaf, markdown: boolean): Row[] | undefined {
  const pad = markdown ? leaf.paddingX : Math.min(leaf.paddingX, Math.floor((leaf.cachedWidth - 1) / 2));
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
      // When the indent alone exceeds the width, Pi can drop it entirely.
      let prefix = first && painted.startsWith(line.indent) ? line.indent : "";
      if (first && painted === line.indent.trimEnd()) prefix = painted;
      if (!first && line.hanging) prefix = /^(?:│(?: |$)| )*/.exec(painted)![0];
      const part = painted.slice(prefix.length);
      const gap = text.startsWith(part, cursor) ? "" : /^\s*/.exec(text.slice(cursor))![0];
      cursor += gap.length;
      if (!text.startsWith(part, cursor)) return;
      rows.push({ skip: pad + visibleWidth(prefix), hardBreak: first, gap });
      cursor += part.length;
      first = false;
    } while (cursor < text.length);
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
const mappedRows = new WeakMap<string[], Row[]>();

function cleanSelection(ui: Viewport, native: string) {
  const bounds = ui.getSelectionBounds();
  if (!bounds?.start.scrollView) return native;
  const { start, end } = bounds;
  const pieces = native.split("\n");
  if (pieces.length !== end.row - start.row + 1) return native;
  const separators: string[] = pieces.map((_, i) => i ? "\n" : "");
  visit(bounds.start.scrollView.child, 0, 0, undefined, bounds, (leaf, markdown, top, left) => {
    const rows = mappedRows.get(leaf.cachedLines) ?? mapRows(leaf, markdown);
    if (!rows) return;
    mappedRows.set(leaf.cachedLines, rows);
    const from = Math.max(start.row, top);
    const to = Math.min(end.row, top + rows.length - 1);
    for (let row = from; row <= to; row++) {
      const source = ui.getSelectionSourceLine({ ...start, row });
      const expected = " ".repeat(left) + plain(leaf.cachedLines[leaf.paddingY + row - top]);
      if (plain(source).trimEnd() !== expected.trimEnd()) return;
    }
    for (let row = from; row <= to; row++) {
      const i = row - start.row;
      const { skip, hardBreak, gap } = rows[row - top];
      const source = ui.getSelectionSourceLine({ ...start, row });
      const columns = ui.getSelectionColumns(source, row, bounds);
      const remove = Math.max(0, left + skip - columns.start);
      if (remove) pieces[i] = sliceByColumn(pieces[i], remove, columns.end - columns.start, true);
      if (i && !hardBreak) separators[i] = "";
      if (gap && pieces[i] && (i || (hardBreak && columns.start === 0))) pieces[i] = gap + pieces[i];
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
    function copy(this: Viewport) {
      const native = original.call(this);
      if (!active || !native) return native;
      try {
        return cleanSelection(this, native) || undefined;
      } catch (error) {
        active = false;
        ctx.ui.notify(`fullscreen-copy：已恢复原生复制。${String(error)}`, "warning");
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
