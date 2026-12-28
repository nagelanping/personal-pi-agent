import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importPi, piRoot } from "./pi-host.mjs";

const extensionDir = fileURLToPath(new URL("..", import.meta.url));

async function loadModules(t) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-codex-native-test-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  });

  const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
  const hostRequire = createRequire(join(piRoot, "package.json"));
  const jiti = createJiti(join(extensionDir, "package.json"), {
    fsCache: false,
    alias: {
      "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
      "@earendil-works/pi-ai": join(piRoot, "dist/core/extensions/pi-ai-extension-view.js"),
      "@earendil-works/pi-tui": hostRequire.resolve("@earendil-works/pi-tui"),
      typebox: hostRequire.resolve("typebox"),
    },
  });
  return {
    agentDir,
    load: (path) => jiti.import(join(extensionDir, "src", path)),
  };
}

test("Astra keeps its adjusted effort through automatic continuation and restores it at settlement", async (t) => {
  const { load } = await loadModules(t);
  const { registerAutoReasoning } = await load("tools/change-reasoning/definition.ts");
  const handlers = new Map();
  let tool;
  let thinkingLevel = "medium";
  registerAutoReasoning({
    on: (name, handler) => handlers.set(name, handler),
    registerTool: (definition) => { tool = definition; },
    getActiveTools: () => ["change_reasoning"],
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (level) => { thinkingLevel = level; },
  });
  const ctx = {
    model: { id: "gpt-6-astra", provider: "openai-codex", api: "openai-codex-responses" },
    sessionManager: { getSessionId: () => "test-session" },
  };
  const emit = (type, fields = {}) => handlers.get(type)?.({ type, ...fields }, ctx);
  const adjust = async (level) => (await tool.execute("call", { level }, undefined, undefined, ctx)).details;

  await emit("before_agent_start");
  await adjust("high");
  await emit("agent_end", { messages: [] });
  assert.equal(thinkingLevel, "high");

  // Pi can continue without another before_agent_start. The original floor still applies.
  const next = await adjust("low");
  assert.equal(next.floor, "medium");
  assert.equal(next.level, "medium");
  await adjust("high");
  await emit("agent_end", { messages: [] });
  assert.equal(thinkingLevel, "high");
  await emit("agent_settled", { aborted: false });
  assert.equal(thinkingLevel, "medium");

  await emit("before_agent_start");
  await adjust("high");
  await emit("session_shutdown", { reason: "quit" });
  assert.equal(thinkingLevel, "medium");
});

test("Codex publishes only its override and leaves native and CC footers alone", async (t) => {
  const { load } = await loadModules(t);
  const { registerCodexSettingsCommand } = await load("settings-command.ts");
  const { registerReasoningFooter } = await load("ui/reasoning-footer.ts");
  const handlers = new Map(), branch = [], statuses = new Map([["other", "keep"]]);
  let command;
  const pi = {
    on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerCommand(name, def) { if (name === "codex") command = def; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
  };
  registerCodexSettingsCommand(pi, {});
  registerReasoningFooter(pi);
  const model = { id: "gpt-6.3-astra", provider: "openai-codex", api: "openai-codex-responses" };
  const ctx = {
    model, mode: "tui", hasUI: true,
    sessionManager: { getSessionId: () => "footer", getBranch: () => branch },
    ui: {
      notify() {}, setStatus(key, value) { if (value) statuses.set(key, value); else statuses.delete(key); },
      setFooter: assert.fail, setWidget: assert.fail, setEditorComponent: assert.fail,
    },
  };
  const emit = async name => { for (const fn of handlers.get(name)) await fn({}, ctx); };
  const choose = args => command.handler(args, ctx);
  const mode = () => statuses.get("codex-native-reasoning");
  await emit("session_start");
  assert.equal(mode(), undefined);
  await choose("reasoningMode ultra");
  assert.equal(mode(), "ultra (xhigh)");
  await choose("reasoningMode persistent");
  assert.equal(mode(), "persistent");
  ctx.model = { ...model, provider: "other" };
  await emit("model_select");
  assert.equal(mode(), undefined);
  ctx.model = model;
  await emit("model_select");
  assert.equal(mode(), "persistent");
  await choose("reset reasoningMode");
  assert.equal(mode(), undefined);
  branch.pop();
  await emit("session_tree");
  assert.equal(mode(), "persistent");
  await emit("session_shutdown");
  assert.deepEqual([...statuses], [["other", "keep"]]);
});

test("the settings submenu saves one valid edit and discards invalid or cancelled edits", async (t) => {
  const { load, agentDir } = await loadModules(t);
  const { initTheme, theme } = await importPi("dist/modes/interactive/theme/theme.js");
  initTheme();
  const { registerCodexSettingsCommand } = await load("settings-command.ts");
  const { subscribeCodexNativeSettings } = await load("settings.ts");
  const savedIntervals = [];
  t.after(subscribeCodexNativeSettings((settings) => savedIntervals.push(settings.currentTimeReminderIntervalSeconds)));
  let command;
  registerCodexSettingsCommand({
    on() {},
    registerCommand: (_name, definition) => { command = definition; },
  }, {});
  const ctx = {
    hasUI: true,
    sessionManager: { getSessionId: () => "test-session" },
    ui: {
      notify: (message) => assert.fail(message),
      custom: (factory, options) => new Promise((done) => {
        assert.equal(options.overlay, true);
        const panel = factory({ terminal: { rows: 20 }, requestRender() {} }, theme, undefined, done);
        assert.equal(panel.constructor.name, "SettingsList");
        const press = (...keys) => {
          for (const key of keys) panel.handleInput(key);
        };
        press(..."Time reminder interval", "\r");
        press("\x7f", "x", "\r");
        assert.match(panel.render(100).join("\n"), /Must be a non-negative integer/);
        press("\x7f", "5", "\r");
        press("\r", "\x7f", "9", "\x1b", "\x1b");
      }),
    },
  };
  await command.handler("", ctx);
  assert.deepEqual(savedIntervals, ["5"]);
  const saved = JSON.parse(readFileSync(join(agentDir, "pi-codex-native.json"), "utf8"));
  assert.equal(saved.currentTimeReminderIntervalSeconds, "5");
});

test("settings detect same-size external edits with a coarse timestamp", async (t) => {
  const { load, agentDir } = await loadModules(t);
  const settings = await load("settings.ts");
  const path = settings.getCodexNativeSettingsPath(agentDir);
  for (const contextWindowPreset of ["smart", "large"]) {
    writeFileSync(path, JSON.stringify({ contextWindowPreset }));
    utimesSync(path, 1700000000, 1700000000);
    assert.equal(settings.getCodexNativeSettings(undefined, agentDir).contextWindowPreset, contextWindowPreset);
  }
});
