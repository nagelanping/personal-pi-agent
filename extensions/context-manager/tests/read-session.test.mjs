import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const reader = fileURLToPath(new URL("../read-session.mjs", import.meta.url));

test("read-session only returns selected projected text as of an explicit leaf", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "父会话 1.jsonl");
  const rows = [
    { type: "session", version: 3, id: "parent" },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: "obsolete" } },
    { type: "message", id: "sibling", parentId: "u", message: { role: "user", content: "other branch" } },
    { type: "context_edit", id: "edit", parentId: "u", targetId: "u", replacement: { content: "revised" } },
    { type: "message", id: "a", parentId: "edit", message: { role: "assistant", content: [
      { type: "thinking", thinking: "not displayed" }, { type: "text", text: "reply" },
      { type: "toolCall", arguments: { value: "not displayed" } },
    ] } },
    { type: "context_edit", id: "drop", parentId: "a", targetId: "u", replacement: null },
    { type: "compaction", id: "c", parentId: "drop", firstKeptEntryId: "c", summary: "summary" },
    { type: "message", id: "long", parentId: "c", message: { role: "user", content: "a".repeat(3999) + "😀" } },
  ];
  const contents = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  writeFileSync(file, contents);
  const read = (leaf, id) => spawnSync(process.execPath, [reader, file, leaf, id], { encoding: "utf8", timeout: 15000 });
  for (const [id, role, text] of [["u", "user", "revised"], ["a", "assistant", "reply"]]) {
    const result = read("a", id);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { id, role, text, truncated: false });
  }
  for (const [leaf, id] of [["a", "sibling"], ["drop", "u"], ["c", "a"], ["missing", "u"]]) {
    const result = read(leaf, id);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /No visible|not on disk/);
  }
  const long = JSON.parse(read("long", "long").stdout);
  assert.equal(long.truncated, true);
  assert.equal(long.text, "a".repeat(3999));
  assert.equal(readFileSync(file, "utf8"), contents);
});
