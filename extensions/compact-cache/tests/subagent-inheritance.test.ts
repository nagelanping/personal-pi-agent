import { test } from "bun:test";
import assert from "node:assert/strict";
import { buildParentContext } from "../../../npm/node_modules/@gotgenes/pi-subagents/src/session/context.ts";
import { hostModuleURL } from "./pi-test-host.mjs";

const { SessionManager } = await import(
  hostModuleURL("core/session-manager.js")
);

function fixture() {
  const sessionManager = SessionManager.inMemory();
  return {
    sessionManager,
    add: (content: string) =>
      sessionManager.appendMessage({ role: "user", content, timestamp: 0 }),
    inherit: () => buildParentContext({ sessionManager }),
  };
}

test("inheritance uses replacements, omissions and the active compaction boundary", () => {
  const { add, inherit, sessionManager } = fixture();
  add("pre-compaction message");
  const folded = add("folded original");
  const omitted = add("omitted original");
  add("retained message");
  sessionManager.appendContextEdit(folded, { content: "fold synopsis" });
  sessionManager.appendContextEdit(omitted, null);
  assert.match(inherit(), /fold synopsis/);
  assert.doesNotMatch(inherit(), /folded original|omitted original/);

  sessionManager.appendCompaction("active summary", folded, 2_000);
  const inherited = inherit();
  assert.match(
    inherited,
    /\[Summary\]: active summary[\s\S]+fold synopsis[\s\S]+retained message/,
  );
  assert.doesNotMatch(
    inherited,
    /pre-compaction message|folded original|omitted original/,
  );
});

test("inheritance bounds long history and retains recent text", () => {
  const { add, inherit, sessionManager } = fixture();
  assert.equal(inherit(), "");
  add("never inherited");
  sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "😀".repeat(20_000) }],
    timestamp: 0,
  });
  add("latest message");
  const inherited = inherit();
  assert.match(inherited, /\[Earlier context omitted\]/);
  assert.match(inherited, /latest message/);
  assert.doesNotMatch(inherited, /never inherited/);
  const history = inherited
    .split("[Earlier context omitted]\n\n")[1]
    .split("\n\n---\n")[0];
  assert.match(history, /^\[Assistant\]: 😀/);
  assert.equal(
    history.length,
    23_999,
    "the partial emoji at the cut is discarded",
  );
  assert.equal(history, history.toWellFormed());
});
