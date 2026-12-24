import assert from "node:assert/strict";
import test from "node:test";
import register from "../last-llm-time.ts";

test("restore the assistant completion time in the local time zone", () => {
  const handlers = new Map();
  register({ on: (event, handler) => handlers.set(event, handler) });
  const entry = {
    type: "message",
    timestamp: new Date(2026, 0, 2, 0, 3).toISOString(),
    message: { role: "assistant", timestamp: new Date(2026, 0, 1, 23, 59).getTime() },
  };
  let status;
  const ctx = {
    hasUI: true,
    sessionManager: { getBranch: () => [entry] },
    ui: { setStatus: (_, value) => { status = value; } },
  };
  handlers.get("session_start")({}, ctx);
  assert.equal(status, "止于 01月02日 00:03");
  entry.timestamp = "invalid";
  handlers.get("session_tree")({}, ctx);
  assert.equal(status, "止于 01月01日 23:59");
});
