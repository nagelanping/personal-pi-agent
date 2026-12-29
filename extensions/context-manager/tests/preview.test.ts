import { expect, test } from "bun:test";
import { AUTO_PREVIEW } from "../config.ts";
import { previewText } from "../preview.ts";

const call = { type: "toolCall", name: "find", id: "c", arguments: { pattern: "*.ts", limit: 500 } };
const paths = Array.from({ length: 500 }, (_, i) => `src/components/module-${i}.ts`).join("\n");
const content = (text: string) => [{ type: "text", text }];
const result = { role: "toolResult", toolName: "find", toolCallId: "c", isError: false, content: content(paths) };

test("T3: opt-in only; find samples identify their original positions and expansion", () => {
  expect(AUTO_PREVIEW).toBe(false);
  const text = previewText("e4", call, result)!;
  expect(text).toContain('recall_context({"sources":["e4"],"view":"original"})');
  expect(text).toContain("#1 src/components/module-0.ts");
  expect(text).toContain("#500 src/components/module-499.ts");
  expect(text).not.toContain("module-43.ts");
  expect(text).toContain("上游未标记截断");
  expect(text).toContain("退出码未提供");
});

test("T3: find limit is not a total; unknown or inconsistent notices fail closed", () => {
  const notice = "[500 results limit reached. Use limit=1000 for more, or refine pattern]";
  const limited = { ...result, content: content(`${paths}\n\n${notice}`) };
  const details = { resultLimitReached: 500 };
  const text = previewText("e4", call, { ...limited, details })!;
  expect(text).toContain(notice);
  expect(text).toContain("总量未知");
  expect(previewText("e4", call, limited)).toBeUndefined();
  expect(previewText("e4", call, { ...result, details })).toBeUndefined();
});

const grep = { ...call, name: "grep", arguments: { pattern: "SUCCESS", limit: 500 } };
const rows = Array.from({ length: 500 }, (_, i) => `${String(i + 1).padStart(3)}:│ abcde│BUILD SUCCESS`);
const log = `=== build.log ===\n${rows.join("\n")}`;
const metrics = { files: 1, matches: 500, truncated: false };
const hits = { ...result, toolName: "grep", content: content(log), details: { metrics } };

test("T3: CRLF listings produce the same previews without changing saved text", () => {
  for (const [tool, saved] of [[call, result], [grep, hits]] as const) {
    const crlf = saved.content[0].text.replaceAll("\n", "\r\n");
    const windows = { ...saved, content: content(crlf) };
    expect(previewText("e", tool, windows)).toBe(previewText("e", tool, saved));
    expect(windows.content[0].text).toBe(crlf);
  }
});

test("T3: hashline grep counts only verified rows, not inferred build status", () => {
  const text = previewText("g", grep, hits)!;
  expect(text).toContain("build.log");
  expect(text).toContain("500 条命中正文相同");
  expect(text).toContain(rows[499]);
  const note = "[grep: showing first 500 matches; increase limit to see more.]";
  const limited = { ...hits, content: content(`${log}\n${note}`), details: { metrics: { ...metrics, truncated: true } } };
  expect(previewText("g", grep, limited)).toContain(note);
  for (const patch of [
    { details: undefined }, { details: { metrics: { ...metrics, files: 2 } } },
    { content: content(log + "\n[grep: some paths could not be searched]") },
    { content: content(log.replace(rows[233], "fatal: failed")) },
  ]) expect(previewText("g", grep, { ...hits, ...patch })).toBeUndefined();
});

test("T3: raw text, shell success logs, recall, mixed media and diagnostics remain intact", () => {
  for (const name of ["read", "recall_context", "bash", "powershell", "unknown"]) {
    expect(previewText("e", { ...call, name }, { ...result, toolName: name, content: content("BUILD SUCCESS\n".repeat(500)) })).toBeUndefined();
  }
  for (const patch of [
    { isError: true }, { isError: undefined }, { toolCallId: "other" }, { role: "user" },
    { content: [...content(paths), { type: "image" }] }, { content: content("abc.ts") },
    { content: content(paths.replace("module-40.ts", "error: permission denied")) },
    { details: { exitCode: 1 } }, { details: { truncation: { truncated: true } } },
  ]) expect(previewText("e", call, { ...result, ...patch })).toBeUndefined();
});

test("T3: never sample away a failed step in a build log", () => {
  for (const body of [log.replace(rows[213], rows[213].replace("SUCCESS", "FAILED")), log.replaceAll("SUCCESS", "FAILED")]) {
    expect(previewText("g", { ...grep, arguments: { pattern: "BUILD", limit: 500 } }, { ...hits, content: content(body) })).toBeUndefined();
  }
});

test("T3: rotated logs retain failures outside the sampled rows", () => {
  const mixed = log.replace(rows[40], rows[40].replace("SUCCESS", "FAILED"));
  for (const path of ["build.log.old", "build.log.2025-01-01", "build.LOG-20250101"]) {
    const call = { ...grep, arguments: { pattern: "BUILD", limit: 500 } };
    const result = { ...hits, content: content(mixed.replace("build.log", path)) };
    expect(previewText("g", call, result)).toBeUndefined();
  }
});
