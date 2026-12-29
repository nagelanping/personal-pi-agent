import { PREVIEW_MIN_CHARS, PREVIEW_MIN_ROWS, PREVIEW_SAMPLES } from "./config.ts";
import { isRecord, type Payload } from "./shared.ts";

type Listing = { rows: string[]; notice?: string; description: string };

// Pi 1.11 find emits relative POSIX paths and (only at the limit) a separate notice.
function findListing(lines: string[], limit: number, details: Payload): Listing | undefined {
  let notice: string | undefined;
  if (Object.keys(details).length) {
    if (Object.keys(details).length !== 1 || details.resultLimitReached !== limit) return;
    notice = lines.pop();
    if (lines.pop() !== "" || lines.length !== limit ||
        (notice !== `[${limit} results limit reached]` &&
         notice !== `[${limit} results limit reached. Use limit=${limit * 2} for more, or refine pattern]`)) return;
  }
  if (lines.length > limit || new Set(lines).size !== lines.length ||
      !lines.every(path => /^[\p{L}\p{N}_.@+/-]+$/u.test(path) &&
        !path.startsWith("/") && !path.includes("//") && !/(^|\/)\.{1,2}(\/|$)/.test(path) &&
        (path.includes("/") || path.includes(".")))) return;
  return { rows: lines, notice, description: "路径" };
}

// pi-hashline-edit-pro persists metrics, not structuredContent. Reject context rows,
// clipped fragments, partial searches and unknown footers rather than hiding notices.
function grepListing(lines: string[], limit: number, details: Payload): Listing | undefined {
  const { metrics } = details;
  if (!isRecord(metrics) || Object.keys(details).length !== 1 ||
      Object.keys(metrics).length !== 3 || typeof metrics.truncated !== "boolean") return;
  let notice: string | undefined;
  if (metrics.truncated) {
    notice = lines.pop();
    if (metrics.matches !== limit || notice !== `[grep: showing first ${limit} matches; increase limit to see more.]`) return;
  }
  const rows: string[] = [];
  const files = new Set<string>();
  let file = "", last = 0, firstBody = "", identical = true;
  for (const line of lines) {
    const header = /^=== (.+) ===$/.exec(line);
    if (header) {
      if ((file && !last) || files.has(header[1])) return;
      file = header[1];
      files.add(file);
      last = 0;
      continue;
    }
    const hit = /^ *([1-9]\d*):│ [a-z]{5}│(.*)$/.exec(line);
    if (!file || !hit || Number(hit[1]) <= last) return;
    last = Number(hit[1]);
    if (!rows.length) firstBody = hit[2];
    else if (hit[2] !== firstBody) identical = false;
    rows.push(`${file} ${line}`);
  }
  if (!last || files.size !== metrics.files || rows.length !== metrics.matches || rows.length > limit) return;
  // A successful search says nothing about the build. Only sample repeated,
  // explicit success records in logs; never infer success from the tool status.
  // Rotated logs may have date, backup or multiple suffixes after ".log".
  if ([...files].some(path => /\.log(?:[.-][^/]*)?$/i.test(path)) &&
      (!identical || !/^(?:BUILD SUCCESS(?:FUL)?|PASS|OK)$/.test(firstBody))) return;
  const repeated = identical ? `，${rows.length} 条命中正文相同` : "";
  return { rows, notice, description: `命中（${files.size} 个文件${repeated}）` };
}

/** Only describe the saved result. The caller checks provenance, closure and savings. */
export function previewText(entryId: string, call: Payload, result: Payload): string | undefined {
  const { name, arguments: args } = call;
  const { content, details = {} } = result;
  if (!entryId.trim() || call.type !== "toolCall" || typeof call.id !== "string" || !call.id ||
      result.role !== "toolResult" || result.toolCallId !== call.id || result.toolName !== name ||
      result.isError !== false || (name !== "find" && name !== "grep") ||
      !isRecord(args) || typeof args.pattern !== "string" || !args.pattern || !isRecord(details) ||
      !Array.isArray(content) || content.length !== 1 || !isRecord(content[0]) || content[0].type !== "text") return;
  const text = content[0].text;
  const { limit = name === "find" ? 1000 : 100 } = args;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 ||
      typeof text !== "string" || text.length < PREVIEW_MIN_CHARS) return;
  const lines = text.split(/\r?\n/);
  const listing = name === "find" ? findListing(lines, limit, details) : grepListing(lines, limit, details);
  if (!listing || listing.rows.length < PREVIEW_MIN_ROWS) return;
  const { rows, notice, description } = listing;
  const samples = Array.from({ length: PREVIEW_SAMPLES }, (_, i) => {
    const index = Math.round(i * (rows.length - 1) / (PREVIEW_SAMPLES - 1));
    return `#${index + 1} ${rows[index]}`;
  });
  const recall = JSON.stringify({ sources: [entryId], view: "original" });
  return [
    `[${name} 预览，工具成功，退出码未提供；仅展示已保存的 ${rows.length} 条${description}中的 ${samples.length} 条]`,
    notice ? `上游已截断，总量未知：${notice}` : "上游未标记截断",
    `展开已保存原文：recall_context(${recall})`,
    ...samples,
  ].join("\n");
}
