import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readMessage } from "../read-session.mjs";
import { registerRecall } from "../recall.ts";
import { hostModuleURL } from "./pi-test-host.mjs";
const { buildSessionProjection } = await import(hostModuleURL("core/session-manager.js"));

test("read-session only returns selected projected text as of an explicit leaf", async t => {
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
  let recall;
  registerRecall({ registerTool(tool) { recall = tool; } });
  const sessionManager = {
    getSessionId: () => "parent",
    getSessionFile: () => file,
    getLeafId: () => "a",
    buildSessionProjection: () => buildSessionProjection(rows.slice(1), "a"),
  };
  for (const [id, role, text] of [["u", "user", "revised"], ["a", "assistant", "reply"]]) {
    const result = await recall.execute("id", { session: true, role }, undefined, undefined, { sessionManager });
    const { sessionFile, leafId, messages } = JSON.parse(result.content[0].text);
    assert.deepEqual(messages.map(m => [m.entryId, m.preview]), [[id, text]]);
    assert.deepEqual(await readMessage(sessionFile, leafId, messages[0].entryId), { id, role, text, truncated: false });
  }
  for (const [leaf, id] of [["a", "sibling"], ["drop", "u"], ["c", "a"], ["missing", "u"]]) {
    await assert.rejects(readMessage(file, leaf, id), /No visible|not on disk/);
  }
  const long = await readMessage(file, "long", "long");
  assert.equal(long.truncated, true);
  assert.equal(long.text, "a".repeat(3999));
  assert.equal(readFileSync(file, "utf8"), contents);
});
