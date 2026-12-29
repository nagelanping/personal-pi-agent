import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

test("a failed snapshot replacement keeps the last good snapshot and removes staging files", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "pi 快照-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { loadSnap, persist, snapFile } = await import("../replay.ts");
  const file = snapFile("session");
  assert.equal(dirname(file), join(dir, "context-manager"));
  const snap = { leafId: "a", at: Date.now(), model: "test", thinking: "", payload: {} };
  persist("session", snap);
  const warn = t.mock.method(console, "warn", () => {});
  const rename = t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("locked"), { code: "EBUSY" });
  });
  syncBuiltinESMExports();
  try {
    persist("session", { ...snap, leafId: "b" });
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(rename.mock.callCount(), process.platform === "win32" ? 2 : 1);
  assert.match(warn.mock.calls[0].arguments[0], /snapshot persist failed: locked/);
  assert.deepEqual(loadSnap("session", "test"), snap);
  assert.deepEqual(fs.readdirSync(dirname(file)), [basename(file)]);
});
