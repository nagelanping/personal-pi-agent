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

test("persistent replaces the active footer's effort and follows model, branch, reset and shutdown", async (t) => {
  const { load } = await loadModules(t);
  const { FooterComponent, initTheme } = await importPi("dist/index.js");
  const { theme } = await importPi("dist/modes/interactive/theme/theme.js");
  const { Container, stripTerminalSequences, visibleWidth } = await importPi("../pi-tui/dist/index.js");
  const { registerCodexSettingsCommand } = await load("settings-command.ts");
  const { registerReasoningFooter } = await load("ui/reasoning-footer.ts");
  initTheme("dark");
  const handlers = new Map();
  const branch = [];
  let command;
  const pi = {
    on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerCommand(name, def) { if (name === "codex") command = def; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
  };
  registerCodexSettingsCommand(pi, {});
  registerReasoningFooter(pi);

  const below = new Container();
  const footer = new Container();
  const tui = { children: [below, footer], requestRender() {} };
  const model = { id: "gpt-6.3-astra", provider: "openai-codex", api: "openai-codex-responses" };
  const ctx = {
    model, mode: "tui", hasUI: true,
    sessionManager: { getSessionId: () => "footer", getBranch: () => branch },
    ui: {
      theme, notify() {},
      setWidget(_key, factory) {
        below.clear();
        if (factory) below.addChild(factory(tui, theme));
      },
    },
  };
  const emit = async name => { for (const fn of handlers.get(name)) await fn({}, ctx); };
  const choose = args => command.handler(args, ctx);
  const render = (width = 96) => {
    const rows = footer.render(width);
    assert.ok(rows.every(row => visibleWidth(row) <= width));
    return rows.map(stripTerminalSequences);
  };
  const original = footer.render;
  const native = Object.create(FooterComponent.prototype);
  native.render = () => ["project", ` 0%    ${model.id} • medium`, "last-llm"];
  footer.addChild(native);
  await emit("session_start");
  assert.equal(footer.render, original);
  await choose("reasoningMode persistent");
  assert.match(render()[1], /gpt-6\.3-astra • persistent$/);
  assert.deepEqual(render(27), ["project", " 0%" + model.id.padStart(24), "last-llm", "persistent"]);

  // Another extension may install its custom footer after session restoration.
  let effort = "◔ medium";
  footer.clear();
  footer.addChild({
    render: () => [
      `  ${theme.fg("accent", `openai-codex/${model.id}`)}` +
        (effort ? ` ${theme.getThinkingBorderColor("medium")(effort)}` : "") + " · 23%",
      "project · high · last-llm",
    ],
  });
  for (effort of ["◔ medium", "◕ high", "◉ xhigh", "● max", ""]) {
    assert.deepEqual(render(), ["  openai-codex/gpt-6.3-astra persistent · 23%", "project · high · last-llm"]);
    assert.equal(render(36)[0], "  gpt-6.3-astra persistent · 23%");
  }
  effort = "◕ high";
  ctx.model = { ...model, provider: "other" };
  await emit("model_select");
  assert.equal(footer.render, original);
  ctx.model = model;
  await emit("model_select");
  assert.match(render()[0], /persistent/);
  await choose("reset reasoningMode");
  assert.match(render()[0], /◕ high/);
  branch.pop();
  await emit("session_tree");
  assert.match(render()[0], /persistent/);
  ctx.mode = "rpc";
  await emit("model_select");
  assert.equal(footer.render, original);
  ctx.mode = "tui";
  await emit("model_select");
  assert.match(render()[0], /persistent/);
  await emit("session_shutdown");
  assert.equal(footer.render, original);
  assert.equal(below.children.length, 0);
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
      custom: (factory) => new Promise((done) => {
        const panel = factory({ requestRender() {} }, theme, undefined, done);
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
