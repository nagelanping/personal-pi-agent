import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importPi, piRoot } from "./pi-host.mjs";

const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
const host = createRequire(join(piRoot, "package.json"));
const root = fileURLToPath(new URL("..", import.meta.url));
const jiti = createJiti(join(root, "package.json"), {
  fsCache: false,
  alias: { "@earendil-works/pi-tui": host.resolve("@earendil-works/pi-tui") },
});
const load = path => jiti.import(join(root, "src", path));
const { safeText, safeLine } = await load("ui/terminal-text.ts");
const { registerWebCitations } = await load("ui/web-citations.ts");
const content = text => [{ type: "text", text }];
const cite = "\uE200cite\uE202turn0search0\uE201";

test("untrusted plain text strips terminal control strings without breaking Unicode", () => {
  const raw = "\x1b]52;c;secret\x07A\r\n\x9b31m界\x1b[0m\x7f\u202e\x00\x1b_hidden\x1b\\\t👩🏾‍💻e\u0301";
  assert.equal(safeText(raw), "A\n界   👩🏾‍💻e\u0301");
  assert.equal(safeLine(raw), "A 界 👩🏾‍💻e\u0301");
});

test("web citations survive branch replay and legacy nested calls, without terminal escapes", () => {
  const handlers = new Map();
  let transform;
  registerWebCitations({
    on: (name, handler) => handlers.set(name, handler),
    registerMarkdownTransformer: callback => { transform = callback; },
  });
  const format = (text = cite, isStreaming = false) => transform(text, { messageType: "assistant", isStreaming });
  const source = { toolName: "web__run", content: content(`\x1b[32m指南 [A]\x1b[0m (https://example.org/a(b))\n${cite}`) };
  const link = "[指南 \\[A\\]](https://example.org/a%28b%29)";
  handlers.get("tool_result")(source);
  assert.equal(format(), link);
  assert.equal(transform(cite, { messageType: "user" }), cite);
  assert.equal(format(cite.slice(0, -1), true), "");
  assert.equal(format(cite.slice(0, -1)), "[source unavailable]");
  const restore = (name, message) => handlers.get(name)({}, {
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "toolResult", ...message } }] },
  });
  restore("session_tree", { toolName: "web__run", content: content(`Bad (https://abc@example.org)\n${cite}`) });
  assert.equal(format(), "[turn0search0]");
  restore("session_tree", source);
  assert.equal(format(), link);
  handlers.get("session_shutdown")();
  assert.equal(format(), "[turn0search0]");
  restore("session_start", {
    toolName: "codemode", content: [],
    details: { libtuiNestedCalls: { version: 1, calls: [null, { name: "web__run", result: source }] } },
  });
  assert.equal(format(), link);
});
