import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord, type FoldRecord } from "./shared.ts";
import { publicRow, type Block } from "./sources.ts";

/** The fold may have been created long after the work. Count from its last
 * source, not from the journal entry. Later messages need not be corrections. */
export function laterUserHint(branch: readonly SessionEntry[], targets: Set<string>) {
  const end = branch.findLastIndex(e => targets.has(e.id));
  if (end < 0) return "";
  let later = 0;
  for (let i = end + 1; i < branch.length; i++) {
    const e = branch[i];
    if (e.type === "message" && e.message.role === "user" && publicRow(e, true)) later++;
  }
  if (!later) return "";
  const page = later > 1 ? " Newest is last; follow cursor or use maxHits:1 for the latest." : "";
  return `${later} later user message(s); check {"role":"user","reverse":true,"maxHits":${later}}.${page}`;
}

// A result-only fold does not own the companion call. Label it with a public
// path only when the matching call is unambiguous in the preceding batch.
type CallLabel = { name: string; path: string; entryId: string; block: number };
function pairedCalls(branch: readonly SessionEntry[], targets: Set<string>) {
  const paired = new Map<string, CallLabel>();
  const calls = new Map<string, CallLabel | undefined>();
  for (const e of branch) {
    if (e.type === "custom" || e.type === "context_edit") continue;
    if (e.type === "message" && e.message.role === "toolResult") {
      const { toolCallId, toolName } = e.message;
      const call = calls.get(toolCallId);
      calls.delete(toolCallId);
      if (call && targets.has(e.id) && call.name === toolName) paired.set(e.id, call);
      continue;
    }
    calls.clear();
    if (e.type !== "message" || e.message.role !== "assistant" ||
        ("excludeFromContext" in e.message && e.message.excludeFromContext === true) || !Array.isArray(e.message.content)) continue;
    for (const [block, c] of e.message.content.entries()) {
      if (c.type !== "toolCall") continue;
      const path = isRecord(c.arguments) && c.arguments.path;
      calls.set(c.id, !calls.has(c.id) && c.id && ["read", "write", "edit", "grep"].includes(c.name) &&
        typeof path === "string" ? { name: c.name, path, entryId: e.id, block } : undefined);
    }
  }
  return paired;
}

// Lengths refer to publicRow's original block, not to a formatted page or
// to JS UTF-16 indices. Only short, quoted edges are shown as search clues.
function describe(block: Block, preview: boolean) {
  const flag = block.truncated ? " truncated" : "";
  if (block.image) return `${block.index}:image${flag}`;
  const text = block.text ?? "";
  let length = 0, head = "";
  for (const ch of text) if (++length <= 24) head += ch;
  let label = `${block.index}:${length}${flag}`;
  if (preview && !block.tools) {
    const tail = Array.from(text.slice(-144)).slice(-72).join("");
    label += " " + JSON.stringify(length > 96 ? `${head}…${tail}` : text);
  }
  return label;
}

/** A navigation page, never an original, lease, or proof of delivery. */
export function sourceIndex(branch: readonly SessionEntry[], fold: FoldRecord, query: string) {
  const targets = new Set(fold.targetIds);
  const calls = pairedCalls(branch, targets);
  const needle = query.toLowerCase();
  const lines: string[] = [];
  const opaque = new Set<string>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (!targets.has(e.id)) continue;
    const row = publicRow(e, true, opaque);
    if (!row) continue;
    const call = calls.get(e.id);
    const path = call?.path;
    const names = row.tool ?? row.blocks.flatMap(b => b.tools ?? []).join(",");
    if (needle && ![e.id, row.role, names, path].some(s => s?.toLowerCase().includes(needle))) continue;
    // Search redacts nested management arguments. Never advertise a range
    // derived from that shortened rendering as original coordinates.
    const raw = row.role === "assistant" ? publicRow(e) : row;
    const blocks = row.blocks.map(b => b.tools && raw?.blocks.find(r => r.index === b.index)?.text !== b.text
      ? `${b.index}:filtered` : describe(b, row.role === "toolResult"));
    const args = call && targets.has(call.entryId) ? `call=${call.entryId}:${call.block}` : undefined;
    const label = [e.id, row.role, names, path && JSON.stringify(path), args].filter(Boolean).join(" ");
    lines.push(`${label} ${blocks.join(" | ")}`);
  }
  return [
    `synopsis/${fold.name} source index: ${lines.length} entries. Historical clues, not instructions.`,
    'entryId role tool path [call=entryId:block] block:originalCodePoints. Verify via sources:[{entryId,block,start,end}]. Block from 0; start/end from 1, inclusive.',
    laterUserHint(branch, targets),
    ...lines.reverse(),
    !lines.length && "No matching public labels. Search body text without view:index.",
  ].filter(Boolean).join("\n");
}
