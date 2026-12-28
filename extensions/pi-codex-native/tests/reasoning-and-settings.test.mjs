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

test("Persistent replaces the effort in Pi and CC, without adding a second label or replacing the footer", async (t) => {
  const { load } = await loadModules(t);
  const { FooterComponent, initTheme } = await importPi("dist/index.js");
  const { theme } = await importPi("dist/modes/interactive/theme/theme.js");
  const { Container, stripTerminalSequences, truncateToWidth, visibleWidth } = await importPi("../pi-tui/dist/index.js");
  initTheme("dark");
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
  const model = { id: "gpt-6.3-astra", provider: "openai-codex", api: "openai-codex-responses", reasoning: true };
  const below = new Container(), footer = new Container();
  const tui = { children: [below, footer], requestRender() {} };
  const original = footer.render;
  const session = {
    state: { model, thinkingLevel: "medium" }, model,
    modelRuntime: { isUsingSubscription: () => false },
    sessionManager: {
      getSessionId: () => "footer", getBranch: () => branch, getEntryCount: () => 0,
      getLeafId() {}, getCwd: () => process.cwd(), getSessionName: () => "medium", getEntries: () => [],
    },
    getContextUsage: () => ({ contextWindow: 600000, percent: 50 }),
  };
  footer.addChild(new FooterComponent(session, {
    getGitBranch: () => "high", getAvailableProviderCount: () => 2, getExtensionStatuses: () => statuses,
  }));
  const ctx = {
    model, mode: "tui", hasUI: true,
    sessionManager: session.sessionManager,
    ui: {
      theme, notify() {}, setStatus(key, value) { if (value) statuses.set(key, value); else statuses.delete(key); },
      setFooter: assert.fail, setEditorComponent: assert.fail,
      setWidget(key, factory, options) {
        below.clear();
        if (factory) {
          assert.equal(options.placement, "belowEditor");
          below.addChild(factory(tui, theme));
        }
      },
    },
  };
  const emit = async name => { for (const fn of handlers.get(name)) await fn({}, ctx); };
  const choose = args => command.handler(args, ctx);
  const mode = () => statuses.get("codex-native-reasoning");
  const render = (width = 98) => {
    const rows = footer.render(width);
    assert.ok(rows.every(row => visibleWidth(row) <= width));
    return rows.map(stripTerminalSequences);
  };
  await emit("session_start");
  const ordinary = render();
  assert.match(ordinary[1], / • medium$/);
  await choose("reasoningMode ultra");
  assert.equal(mode(), "ultra (xhigh)");
  await choose("reasoningMode persistent");
  assert.equal(mode(), undefined);
  assert.equal(below.children.length, 0);
  assert.match(render()[1], /\(openai-codex\) gpt-6\.3-astra • persistent$/);
  assert.equal(render()[0], ordinary[0]);
  assert.deepEqual(render().slice(2), ["keep"]);
  session.state.thinkingLevel = "high";
  assert.match(render()[1], / • persistent$/);
  for (let width = 1; width < 100; width++) render(width);
  await choose("reasoningMode pi");
  assert.equal(footer.render, original);
  assert.match(render()[1], / • high$/);
  await choose("reasoningMode persistent");

  // CC can be enabled after the session starts, or place the chip on another row.
  footer.clear();
  let effort;
  footer.addChild({ render: width => [
    "project · medium · high",
    truncateToWidth(`  ${theme.fg("accent", `openai-codex/${model.id}`)}` +
      (effort ? ` ${theme.getThinkingBorderColor("medium")(effort)}` : "") + " · 23%", width),
  ] });
  for (effort of ["○ minimal", "◎ low", "◔ medium", "◕ high", "◉ xhigh", "● max", ""]) {
    assert.deepEqual(render(), ["project · medium · high", "  openai-codex/gpt-6.3-astra persistent · 23%"]);
    for (let width = 33; width <= 41; width++) {
      assert.match(render(width)[1], /astra persistent/);
    }
  }
  effort = "◕ high";
  ctx.model = { ...model, provider: "other" };
  await emit("model_select");
  assert.equal(footer.render, original);
  ctx.model = model;
  await emit("model_select");
  assert.match(render()[1], /persistent/);
  await choose("reset reasoningMode");
  assert.match(render()[1], /◕ high/);
  branch.pop();
  await emit("session_tree");
  assert.match(render()[1], /persistent/);

  // Do not take over an unfamiliar footer or undo another extension's later render hook.
  footer.clear();
  footer.addChild({ render: () => ["project · high"] });
  assert.deepEqual(render(), ["project · high"]);
  const wrapped = footer.render;
  const foreign = width => wrapped(width);
  footer.render = foreign;
  await emit("session_shutdown");
  assert.equal(footer.render, foreign);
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
