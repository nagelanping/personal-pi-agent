import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hostModuleURL } from "./pi-test-host.mjs";

test("T10: /compact -c rejects the accepted pre-edit prefix before sending the native summary", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-replay-workset-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  });
  const { loadExtensions } = await import(hostModuleURL("core/extensions/loader.js"));
  const { SessionManager } = await import(hostModuleURL("core/session-manager.js"));
  const { prepareCompaction } = await import(hostModuleURL("core/compaction/compaction.js"));
  const { convertToLlm } = await import(hostModuleURL("core/messages.js"));
  const path = fileURLToPath(new URL("../index.ts", import.meta.url));
  const loaded = await loadExtensions([path], temp);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getCommands = () => [];
  const sessionManager = SessionManager.inMemory();
  const model = {
    provider: "mock", id: "chat", api: "openai-completions",
    contextWindow: 262144, maxTokens: 65536, reasoning: true,
  };
  const attempts = [], rejected = [], sent = [];
  const ctx = {
    sessionManager, model, thinkingLevel: "high",
    ui: { notify() {}, setStatus() {}, setWidget() {} },
    modelRegistry: {
      getAvailable: () => [model],
      streamSimple(_model, context, options) {
        attempts.push({ messages: context.messages, cache: options.cacheRetention });
        return {
          async result() {
            let payload;
            try {
              payload = await options.onPayload({ messages: context.messages });
            } catch (error) {
              rejected.push(error.message);
              return { stopReason: "error", errorMessage: error.message };
            }
            sent.push(payload);
            return {
              stopReason: "stop",
              content: [{ type: "text", text: "## Goal\ncontinue from synopsis" }],
              usage: { cost: { total: 0 }, input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
            };
          },
        };
      },
    },
  };
  async function emit(type, fields) {
    let result;
    for (const handler of loaded.extensions[0].handlers.get(type) ?? [])
      result = await handler({ type, ...fields }, ctx);
    return result;
  }
  await emit("session_start", { reason: "startup" });

  const add = (content) =>
    sessionManager.appendMessage({ role: "user", content, timestamp: 0 });
  add("stable prefix");
  const old = add("unloaded task body");
  const omitted = add("unrelated history");
  const messages = convertToLlm(sessionManager.buildSessionProjection().messages);
  await emit("before_provider_request", { payload: { messages } });
  await emit("after_provider_response", { status: 200, headers: {} });

  // Keep a visible turn between the omission and the retention boundary.
  add("stable conclusion");
  const tail = add("current request");
  sessionManager.appendContextEdit(old, { content: "approved synopsis" });
  sessionManager.appendContextEdit(omitted, null);

  const branchEntries = sessionManager.getBranch();
  const preparation = prepareCompaction(branchEntries, {
    enabled: true, reserveTokens: 16384, keepRecentTokens: 1,
  });
  const { compaction } = await emit("session_before_compact", {
    branchEntries, preparation, customInstructions: "-c", reason: "manual",
    signal: new AbortController().signal, willRetry: false,
  });

  assert.deepEqual(rejected, ["context-manager:prefix-mismatch item 1/3"]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].cache, "none");
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /approved synopsis/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /current request/);
  assert.equal(compaction.firstKeptEntryId, tail);
  sessionManager.appendCompaction(compaction.summary, tail, compaction.tokensBefore);
  const projected = sessionManager.buildSessionProjection().messages;
  assert.match(JSON.stringify(projected), /continue from synopsis.*current request/);
  assert.doesNotMatch(
    JSON.stringify({ attempts, sent, projected }),
    /unloaded task body|unrelated history/,
  );
});
