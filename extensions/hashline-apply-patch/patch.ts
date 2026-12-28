/*
 * Patch syntax and matching derived from OpenAI Codex apply_patch.
 * Copyright 2025 OpenAI. SPDX-License-Identifier: Apache-2.0
 */
import { stripBOM } from "../../npm/node_modules/pi-hashline-edit-pro/src/normalize.ts";
import type { Chunk, Hunk, Line } from "./types.ts";

export function linesOf(text: string): Line[] {
  return Array.from(text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g), (match) => ({
    text: match[1] ?? "",
    ending: match[2] ?? "",
  })).filter(
    (line, index, lines) =>
      index !== lines.length - 1 || line.text !== "" || line.ending !== "",
  );
}

function bytesOf(lines: Line[]): string {
  return lines
    .map((line, index) => {
      // Keep a lone CR and a following empty LF line from merging into one CRLF.
      const ending =
        line.text === "" &&
        line.ending === "\n" &&
        lines[index - 1]?.ending === "\r"
          ? "\r\n"
          : line.ending;
      return line.text + ending;
    })
    .join("");
}

export function parsePatch(input: string): Hunk[] {
  // UTF-8 encoding would silently replace an isolated surrogate with U+FFFD.
  if (/[\uD800-\uDFFF]/u.test(input))
    throw new Error("Patch contains an unpaired Unicode surrogate.");
  let lines = input
    .trim()
    .split("\n")
    .map((line) => line.replace(/\r$/, ""));
  if (
    /^<<(?:EOF|'EOF'|"EOF")$/.test(lines[0] ?? "") &&
    lines.at(-1)?.endsWith("EOF")
  )
    lines = lines.slice(1, -1);
  if (
    lines[0]?.trim() !== "*** Begin Patch" ||
    lines.at(-1)?.trim() !== "*** End Patch"
  )
    throw new Error(
      "Invalid patch: expected *** Begin Patch and *** End Patch boundaries.",
    );
  const hunks: Hunk[] = [];
  let current: Hunk | undefined;
  const fail = (index: number, message: string): never => {
    throw new Error(`Invalid patch hunk on line ${index + 1}: ${message}`);
  };
  const finish = (index: number) => {
    if (current?.kind !== "update") return;
    const last = current.chunks.at(-1);
    if (!last && current.movePath !== undefined) return;
    if (!last || (!last.oldLines.length && !last.newLines.length))
      fail(
        index,
        `Update hunk for ${current.path} does not contain any lines.`,
      );
  };
  for (let index = 1; index < lines.length - 1; index++) {
    const line = lines[index]!;
    const directive = current?.kind === "update" ? line : line.trimStart();
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(directive);
    if (header) {
      finish(index);
      const path = header[2]!;
      if (path.includes("\0"))
        fail(index, "Patch paths cannot contain NUL bytes.");
      current = {
        kind: header[1]!.toLowerCase() as Hunk["kind"],
        path,
        contents: "",
        chunks: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) fail(index, "Expected an Add, Delete or Update File header.");
    const hunk = current!;
    if (hunk.kind === "add") {
      if (!line.startsWith("+"))
        fail(index, "Add File contents must start with '+'.");
      hunk.contents += line.slice(1) + "\n";
      continue;
    }
    if (hunk.kind === "delete")
      fail(index, "Unexpected text after Delete File.");
    const marker = line.trimEnd();
    let chunk = hunk.chunks.at(-1);
    if (chunk?.eof) {
      if (marker === "") continue;
      if (marker !== "@@" && !marker.startsWith("@@ "))
        fail(index, "Expected @@ after *** End of File.");
    }
    if (
      !chunk &&
      hunk.movePath === undefined &&
      line.startsWith("*** Move to: ")
    ) {
      hunk.movePath = line.slice("*** Move to: ".length);
      if (!hunk.movePath || hunk.movePath.includes("\0"))
        fail(index, "Invalid Move path.");
      continue;
    }
    if (marker === "@@" || marker.startsWith("@@ ")) {
      if (chunk && !chunk.oldLines.length && !chunk.newLines.length)
        fail(index, "Empty update chunk.");
      hunk.chunks.push({
        changeContext: marker === "@@" ? undefined : marker.slice(3),
        oldLines: [],
        newLines: [],
        contexts: [],
        eof: false,
      });
      continue;
    }
    if (marker === "*** End of File") {
      if (!chunk || (!chunk.oldLines.length && !chunk.newLines.length))
        fail(index, "Empty EOF chunk.");
      chunk!.eof = true;
      continue;
    }
    if (line !== "" && !/^[ +\-]/.test(line))
      fail(index, "Expected context, '+' or '-' line.");
    if (!chunk) {
      chunk = { oldLines: [], newLines: [], contexts: [], eof: false };
      hunk.chunks.push(chunk);
    }
    if (line === "" || line.startsWith(" ")) {
      chunk.contexts.push([chunk.oldLines.length, chunk.newLines.length]);
      chunk.oldLines.push(line.slice(1));
      chunk.newLines.push(line.slice(1));
    } else if (line.startsWith("+")) chunk.newLines.push(line.slice(1));
    else chunk.oldLines.push(line.slice(1));
  }
  finish(lines.length - 1);
  if (!hunks.length) throw new Error("No files were modified.");
  return hunks;
}

function normaliseForMatch(text: string): string {
  return text
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

const passes = [
  (text: string) => text,
  (text: string) => text.trimEnd(),
  (text: string) => text.trim(),
  normaliseForMatch,
];

function seek(
  lines: Line[],
  pattern: string[],
  start: number,
  eof = false,
): number | undefined {
  if (!pattern.length) return start;
  const last = lines.length - pattern.length;
  if (start > last) return undefined;
  const from = eof ? last : start;
  // Finish each pass before relaxing whitespace: a later exact match wins.
  for (const normalize of passes) {
    if (pattern.length === 1) {
      const expected = normalize(pattern[0]!);
      for (let at = from; at <= last; at++)
        if (normalize(lines[at]!.text) === expected) return at;
      continue;
    }
    // Repeated lines (notably blank lines) can share long prefixes. Reuse
    // the longest matching suffix instead of retrying every line in a run.
    const expected = pattern.map(normalize);
    const prefix = new Uint32Array(expected.length);
    for (let i = 1, n = 0; i < expected.length; i++) {
      while (n && expected[i] !== expected[n]) n = prefix[n - 1]!;
      if (expected[i] === expected[n]) n++;
      prefix[i] = n;
    }
    for (let i = from, n = 0; i < lines.length; i++) {
      const text = normalize(lines[i]!.text);
      while (n && text !== expected[n]) n = prefix[n - 1]!;
      if (text === expected[n]) n++;
      if (n === expected.length) return i + 1 - n;
    }
  }
  return undefined;
}

function mismatch(
  path: string, chunk: Chunk, index: number, cursor: number, title = false,
): Error {
  // Quote the submitted pattern only. Preflight has not run the nested read.
  const expected = title ? [chunk.changeContext!] : chunk.oldLines;
  const preview = expected.slice(0, 6).map(line =>
    line.length > 240 ? `${line.slice(0, 240).replace(/[\uD800-\uDBFF]$/, "")}…` : line,
  );
  if (expected.length > preview.length) preview.push(`… ${expected.length - preview.length} more lines`);
  const hint = expected.some(line => /^(?:\d+[:\-]│ )?[a-z]{5}│/.test(line))
    ? "If copied from read or grep, omit the hashline prefixes."
    : "Read the current file and retry with matching context.";
  const where = `chunk ${index + 1}, from line ${cursor + 1}${!title && chunk.eof ? ", EOF only" : ""}`;
  return new Error(
    `Failed to find ${title ? "context" : "expected lines"} in ${path} (${where}):\n${preview.join("\n")}\n${hint}`,
  );
}

export function applyChunks(raw: string, path: string, chunks: Chunk[]): string {
  const { bom, text } = stripBOM(raw);
  const lines = linesOf(text);
  const ending = lines.find((line) => line.ending)?.ending ?? "\n";
  const edits: { at: number; count: number; replacement: Line[] }[] = [];
  let cursor = 0;
  for (const [index, chunk] of chunks.entries()) {
    if (chunk.changeContext !== undefined) {
      const context = seek(lines, [chunk.changeContext], cursor);
      if (context === undefined) throw mismatch(path, chunk, index, cursor, true);
      cursor = context + 1;
    }
    if (!chunk.oldLines.length) {
      edits.push({
        at: lines.length,
        count: 0,
        replacement: chunk.newLines.map((text) => ({ text, ending })),
      });
      continue;
    }
    let old = chunk.oldLines;
    let added = chunk.newLines;
    let at = seek(lines, old, cursor, chunk.eof);
    // A trailing blank can be optional, but it cannot be the entire match.
    if (at === undefined && old.length > 1 && old.at(-1) === "") {
      old = old.slice(0, -1);
      // Drop the unmatched context at its own output position, not an insertion.
      const context = chunk.contexts.at(-1);
      if (context && context[0] === old.length)
        added = added.filter((_, index) => index !== context[1]);
      // Only an explicit EOF can pair missing and added blank sentinels.
      else if (chunk.eof && added.at(-1) === "" && context?.[1] !== added.length - 1)
        added = added.slice(0, -1);
      at = seek(lines, old, cursor, chunk.eof);
    }
    if (at === undefined) throw mismatch(path, chunk, index, cursor);
    const replacement = added.map((text) => ({ text, ending }));
    // Preserve actual context, not the patch's whitespace/Unicode approximation.
    for (const [oldIndex, newIndex] of chunk.contexts)
      if (oldIndex < old.length && newIndex < replacement.length)
        replacement[newIndex] = lines[at + oldIndex]!;
    edits.push({ at, count: old.length, replacement });
    cursor = at + old.length;
  }
  edits.sort((left, right) => left.at - right.at);
  // Stable ordering keeps multiple appends in patch order. Assemble once,
  // rather than copying the entire source and all prior edits per chunk.
  const result: Line[] = [];
  let previousEnd = 0;
  for (const edit of edits) {
    if (edit.at < previousEnd)
      throw new Error(`Overlapping update chunks in ${path}.`);
    for (let i = previousEnd; i < edit.at; i++) result.push(lines[i]!);
    for (const line of edit.replacement) result.push(line);
    previousEnd = edit.at + edit.count;
  }
  for (let i = previousEnd; i < lines.length; i++) result.push(lines[i]!);
  for (const line of result) if (!line.ending) line.ending = ending;
  return bom + bytesOf(result);
}
