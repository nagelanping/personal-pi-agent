import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importPi, piRoot } from "./pi-host.mjs";

const EXT_DIR = fileURLToPath(new URL("..", import.meta.url));
const EXT_ENTRY = join(EXT_DIR, "src", "extension.ts");
const EXT_PKG_JSON = join(EXT_DIR, "package.json");
const EXT_NODE_MODULES = join(EXT_DIR, "node_modules");
const LEGACY_NPM_NODE_MODULES = join(homedir(), ".pi", "agent", "npm", "node_modules");

function isInsideDirectory(directory, path) {
  const fromDirectory = relative(directory, path);
  return fromDirectory !== "" && fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`) && !isAbsolute(fromDirectory);
}

test("pi-codex-native loads with the installed Pi and registers core hooks, tools, and provider", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-load-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    globalThis.fetch = () => {
      throw new Error("network forbidden");
    };

    const { loadExtensions } = await importPi("dist/core/extensions/loader.js");
    const loaded = await loadExtensions([EXT_ENTRY], temp);

    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);

    const ext = loaded.extensions[0];
    const expectedHooks = [
      "session_before_compact",
      "before_provider_request",
      "cache_warming_decision",
      "session_start",
      "model_select",
      "session_shutdown",
      "before_agent_start",
      "turn_end",
      "agent_end",
      "tool_result",
      "session_compact",
      "session_tree",
    ];
    for (const hook of expectedHooks) {
      assert.ok((ext.handlers.get(hook)?.length ?? 0) > 0, `expected event hook "${hook}" to be registered`);
    }

    assert.ok(ext.tools.has("web__run"), "expected web__run tool to be registered");
    assert.ok(ext.tools.has("change_reasoning"), "expected change_reasoning tool to be registered");
    for (const name of ["web__run", "change_reasoning"]) {
      const tool = ext.tools.get(name).definition;
      assert.equal(tool.renderCall, undefined);
      assert.equal(tool.renderResult, undefined);
      assert.equal(tool.renderShell, undefined);
    }
    assert.ok(ext.commands.has("codex"), "expected /codex command to be registered");

    const registeredProviders = [
      ...loaded.runtime.pendingNativeProviderRegistrations.map((r) => r.provider.id),
      ...loaded.runtime.pendingProviderRegistrations.map((r) => r.name),
    ];
    assert.ok(
      registeredProviders.includes("openai-codex"),
      `expected openai-codex provider registration, got ${JSON.stringify(registeredProviders)}`,
    );

    const callHandlers = async (name, event, ctx) => {
      let result;
      for (const handler of ext.handlers.get(name) ?? []) {
        const next = await handler(event, ctx);
        if (next !== undefined) result = next;
      }
      return result;
    };

    const baseCtx = {
      cwd: temp,
      hasUI: false,
      model: {
        provider: "openai-codex",
        api: "openai-codex-responses",
        id: "gpt-5.4",
        name: "GPT-5.4",
        baseUrl: "https://chatgpt.com/backend-api",
        reasoning: true,
        input: ["text"],
        contextWindow: 272000,
        maxTokens: 128000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      modelRegistry: {
        getAvailable: () => [],
      },
      sessionManager: {
        getSessionId: () => "test-session",
        getBranch: () => [],
        getEntries: () => [],
        getHeader: () => null,
        getSessionFile: () => undefined,
      },
      ui: {
        notify() {},
        setWidget() {},
        setStatus() {},
        theme: { fg: (_c, s) => s },
      },
    };

    const codexWarmDecision = await callHandlers("cache_warming_decision", {}, baseCtx);
    assert.deepEqual(codexWarmDecision, { action: "stop" });

    const otherWarmDecision = await callHandlers(
      "cache_warming_decision",
      {},
      { ...baseCtx, model: { ...baseCtx.model, provider: "anthropic" } },
    );
    assert.equal(otherWarmDecision, undefined);

    const peers = ["smart_fetch", "smart_batch_fetch", "web_search", "web_fetch", "computer_use_linux_tools"];
    let active = [...peers, "web__run"];
    loaded.runtime.getActiveTools = () => [...active];
    loaded.runtime.setActiveTools = names => { active = names; };
    loaded.runtime.setModel = async () => true;
    loaded.runtime.getThinkingLevel = () => "medium";
    const other = { ...baseCtx, model: { ...baseCtx.model, provider: "deepseek", api: "openai-completions" } };
    await callHandlers("session_start", { reason: "startup" }, other);
    assert.deepEqual(active, peers);

    // At the root there is no recorded loadout. Pi keeps the current selection.
    await callHandlers("session_tree", {}, other);
    active.push("computer_use_linux_screenshot");
    const astra = { ...baseCtx, model: { ...baseCtx.model, id: "gpt-6-astra" } };
    await callHandlers("model_select", { model: astra.model }, astra);
    await callHandlers("before_agent_start", {}, astra);
    // change_reasoning wasn't in the selected tool set, even though Astra supports it.
    assert.deepEqual(active, [...peers, "computer_use_linux_screenshot", "web__run"]);
    active = [...peers, "change_reasoning"];
    await callHandlers("model_select", { model: other.model }, other);
    assert.deepEqual(active, peers);
    await callHandlers("model_select", { model: astra.model }, astra);
    assert.deepEqual(active, [...peers, "change_reasoning"]);

    // Pi 1.12 restores the target branch's tools before session_tree, without model_select.
    const audio = { ...astra, model: { ...astra.model, id: "gpt-6.3-astra" } };
    await callHandlers("model_select", { model: other.model }, other);
    const restored = ["read_audio", "web__run", "clock__curr_time"];
    baseCtx.sessionManager.getBranch = () => [{ type: "message", message: { role: "system" } }];
    active = [...peers, ...restored]; // change_reasoning is now deliberately absent.
    await callHandlers("session_tree", {}, other);
    assert.deepEqual(active, peers);
    await callHandlers("model_select", { model: audio.model }, audio);
    assert.deepEqual(active, [...peers, ...restored]);

    await callHandlers("model_select", { model: other.model }, other);
    active = [...peers]; // A different recorded branch excluded all three.
    await callHandlers("session_tree", {}, other);
    await callHandlers("model_select", { model: audio.model }, audio);
    assert.deepEqual(active, peers);

    await callHandlers("session_shutdown", { reason: "quit" }, baseCtx);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("Pi discovers only ./src/extension.ts, including through a directory link (junction on Windows)", async (t) => {
  const manifest = JSON.parse(readFileSync(EXT_PKG_JSON, "utf8"));
  assert.deepEqual(manifest.pi?.extensions, ["./src/extension.ts"]);
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ["partial-json", "proxy-from-env", "undici"]);

  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-discover-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const emptyCwd = join(temp, "cwd");
  const emptyAgentDir = join(temp, "agent-empty");
  const linkedAgentDir = join(temp, "agent-linked");
  mkdirSync(emptyCwd, { recursive: true });
  mkdirSync(emptyAgentDir, { recursive: true });
  mkdirSync(join(linkedAgentDir, "extensions"), { recursive: true });
  symlinkSync(EXT_DIR, join(linkedAgentDir, "extensions", "pi-codex-native"), process.platform === "win32" ? "junction" : "dir");

  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
    const { discoverAndLoadExtensions } = await importPi("dist/core/extensions/loader.js");

    // 1. Direct directory discovery
    const direct = await discoverAndLoadExtensions([EXT_DIR], emptyCwd, emptyAgentDir);
    assert.deepEqual(direct.errors, []);
    assert.equal(direct.extensions.length, 1);
    assert.equal(realpathSync(direct.extensions[0].path), realpathSync(EXT_ENTRY));

    // 2. Standard agentDir/extensions/<plugin> discovery
    const viaAgentDir = await discoverAndLoadExtensions([], emptyCwd, linkedAgentDir);
    assert.deepEqual(viaAgentDir.errors, []);
    assert.equal(viaAgentDir.extensions.length, 1);
    assert.equal(realpathSync(viaAgentDir.extensions[0].path), realpathSync(EXT_ENTRY));
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  }
});

test("runtime dependencies resolve strictly inside extensions/pi-codex-native/node_modules", async () => {
  const realLocalNm = realpathSync(EXT_NODE_MODULES);
  const realLegacyNm = existsSync(LEGACY_NPM_NODE_MODULES)
    ? realpathSync(LEGACY_NPM_NODE_MODULES)
    : LEGACY_NPM_NODE_MODULES;

  const assertInLocalNodeModules = (specifier, resolvedPath) => {
    const realResolved = realpathSync(resolvedPath);
    assert.ok(
      isInsideDirectory(realLocalNm, realResolved),
      `expected "${specifier}" to resolve inside ${realLocalNm}, got ${realResolved}`,
    );
    assert.equal(
      isInsideDirectory(realLegacyNm, realResolved),
      false,
      `expected "${specifier}" not to escape to ${realLegacyNm}, got ${realResolved}`,
    );
    return realResolved;
  };

  const assertLocalResolution = (req, specifier) => {
    const resolved = req.resolve(specifier);
    // Bun resolves bare undici to its builtin. Check the installed package entry instead.
    return assertInLocalNodeModules(specifier, resolved === "undici" ? req.resolve("undici/") : resolved);
  };

  const extRequire = createRequire(EXT_PKG_JSON);
  const { packages } = JSON.parse(readFileSync(join(EXT_DIR, "package-lock.json"), "utf8"));
  const directRequireSpecs = Object.keys(packages[""].dependencies);
  assert.ok(!Object.keys(packages).some(key => /node_modules\/(?:@luan\.sh\/|@xterm\/|@pierre\/|shiki$)/.test(key)));
  const resolvedMap = {};
  for (const spec of directRequireSpecs) {
    resolvedMap[spec] = assertLocalResolution(extRequire, spec);
  }

  // Verify runtime imports of dynamically loaded external packages work from local paths
  const partialJson = await import(pathToFileURL(resolvedMap["partial-json"]).href);
  assert.equal(typeof partialJson.parse, "function");
  assert.deepEqual(partialJson.parse('{"a": 1'), { a: 1 });

  const proxyFromEnv = await import(pathToFileURL(resolvedMap["proxy-from-env"]).href);
  assert.equal(typeof proxyFromEnv.getProxyForUrl, "function");

  const undici = await import(pathToFileURL(resolvedMap["undici"]).href);
  assert.equal(typeof undici.ProxyAgent, "function");
  assert.equal(typeof undici.WebSocket, "function");

  // Keep Pi's peers, unrelated extensions and compiler out of the top-level install.
  for (const forbidden of [
    "@earendil-works",
    "@mariozechner",
    "typebox",
    "@sinclair",
    "typescript",
    "@luan.sh/pi-xsettings",
    "@luan.sh/pi-libactions",
  ]) {
    assert.equal(
      existsSync(resolve(EXT_NODE_MODULES, forbidden)),
      false,
      `forbidden package "${forbidden}" must not be inside local node_modules`,
    );
  }
});

test("/codex command persists native settings, scopes reasoningMode to session, and avoids pi-cc-extensions UI conflicts", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-settings-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    const { loadExtensions } = await importPi("dist/core/extensions/loader.js");
    const loaded = await loadExtensions([EXT_ENTRY], temp);
    assert.deepEqual(loaded.errors, []);

    const ext = loaded.extensions[0];
    const codexCmd = ext.commands.get("codex");
    assert.ok(codexCmd, "expected /codex command");

    // Autocomplete sanity check
    const topCompletions = codexCmd.getArgumentCompletions?.("text") ?? [];
    assert.ok(topCompletions.some((c) => c.value === "textVerbosity"));
    const valCompletions = codexCmd.getArgumentCompletions?.("textVerbosity ") ?? [];
    assert.deepEqual(
      valCompletions.map((c) => c.label),
      ["low", "medium", "high"],
    );

    const notifications = [];
    const statusUpdates = [];
    const widgetUpdates = [];
    const appendedEntries = [];
    let activeTools = ["web__run"];
    loaded.runtime.appendEntry = (customType, data) => {
      appendedEntries.push({ type: "custom", customType, data });
    };
    loaded.runtime.getActiveTools = () => [...activeTools];
    loaded.runtime.setActiveTools = (tools) => {
      activeTools = [...tools];
    };
    loaded.runtime.setModel = async () => true;
    loaded.runtime.getThinkingLevel = () => "medium";
    loaded.runtime.setThinkingLevel = () => {};

    const callHandlers = async (name, event, ctx) => {
      for (const handler of ext.handlers.get(name) ?? []) {
        await handler(event, ctx);
      }
    };

    const ctx = {
      cwd: temp,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      model: {
        provider: "openai-codex",
        api: "openai-codex-responses",
        id: "gpt-5.4",
        name: "GPT-5.4",
        baseUrl: "https://chatgpt.com/backend-api",
        reasoning: true,
        input: ["text"],
        contextWindow: 272000,
        maxTokens: 128000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      modelRegistry: { getAvailable: () => [] },
      sessionManager: {
        getSessionId: () => "session-settings-test",
        getBranch: () => appendedEntries,
        getEntries: () => appendedEntries,
        getHeader: () => null,
        getSessionFile: () => undefined,
      },
      ui: {
        notify(msg, level) {
          notifications.push({ msg, level });
        },
        setWidget(key, value) {
          widgetUpdates.push({ key, value });
        },
        setStatus(key, value) {
          statusUpdates.push({ key, value });
        },
        theme: { fg: (_c, s) => s },
      },
    };

    // 1. session_start must NOT mount any hover widget or unsolicited codex-cache footer status
    await callHandlers("session_start", {}, ctx);
    assert.equal(widgetUpdates.length, 0, "must not mount pi-libtui hover widget");
    assert.equal(
      statusUpdates.some((s) => s.key === "codex-cache" && s.value !== undefined),
      false,
      "cacheDiagnostics must default to off so custom footers are not cluttered",
    );

    // 2. Setting a global option persists to pi-codex-native.json
    await codexCmd.handler("textVerbosity high", ctx);
    const configPath = join(temp, "pi-codex-native.json");
    assert.equal(existsSync(configPath), true);
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(saved.textVerbosity, "high");
    assert.equal("reasoningMode" in saved, false, "session-scoped reasoningMode must not leak into global config");

    // 3. Session-scoped reasoningMode persists via session entry and survives session_tree restore
    await codexCmd.handler("reasoningMode persistent", ctx);
    assert.ok(
      appendedEntries.some(
        (e) => e.customType === "pi-codex-native/session-settings/v1" && e.data?.reasoningMode === "persistent",
      ),
    );
    await callHandlers("session_tree", {}, ctx);
    notifications.length = 0;
    await codexCmd.handler("get reasoningMode", ctx);
    assert.ok(notifications.some((n) => n.msg.includes("reasoningMode = persistent")));

    // 4. External edit to pi-codex-native.json is picked up automatically
    writeFileSync(configPath, JSON.stringify({ ...saved, textVerbosity: "medium" }, null, 2));
    notifications.length = 0;
    await codexCmd.handler("get textVerbosity", ctx);
    assert.ok(notifications.some((n) => n.msg.includes("textVerbosity = medium")));

    // 5. Invalid value is rejected without crashing
    notifications.length = 0;
    await codexCmd.handler("textVerbosity invalid_value", ctx);
    assert.ok(notifications.some((n) => n.level === "warning" && n.msg.includes("Invalid value")));

    // 6. Web citation transformer outputs standard Markdown links with no OSC escape markers
    await callHandlers(
      "tool_result",
      {
        isError: false,
        toolName: "web__run",
        content: [
          {
            type: "text",
            text: "Example Docs (https://example.com/docs)\n\uE200cite\uE202turn0search0\uE201\nSome snippet",
          },
        ],
      },
      ctx,
    );
    const transformer = ext.markdownTransformer?.transformer;
    assert.ok(transformer, "expected web citation markdown transformer");
    const transformed = transformer("See \uE200cite\uE202turn0search0\uE201", {
      messageType: "assistant",
      availableWidth: 80,
      isStreaming: false,
    });
    assert.equal(transformed, "See [Example Docs](https://example.com/docs)");
    assert.equal(transformed.includes("\x1b]pi-citation:"), false);

    // 7. Reset restores defaults
    await codexCmd.handler("reset", ctx);
    const afterReset = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(afterReset.textVerbosity, "low");
    assert.equal(afterReset.cacheDiagnostics, "off");

    await callHandlers("session_shutdown", { reason: "quit" }, ctx);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("/codex fast switches service_tier and footer status live across model changes and session_tree", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-fast-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    const { loadExtensions } = await importPi("dist/core/extensions/loader.js");
    const loaded = await loadExtensions([EXT_ENTRY], temp);
    assert.deepEqual(loaded.errors, []);

    const ext = loaded.extensions[0];
    const codexCmd = ext.commands.get("codex");
    assert.ok(codexCmd);

    const fastCompletions = codexCmd.getArgumentCompletions?.("fast ") ?? [];
    assert.deepEqual(
      fastCompletions.map((c) => c.label),
      ["on", "off", "toggle", "status", "fast", "ultrafast"],
    );

    const statusByKey = new Map();
    const notifications = [];
    const appendedEntries = [];
    let activeTools = ["web__run"];
    loaded.runtime.appendEntry = (customType, data) => {
      appendedEntries.push({ type: "custom", customType, data });
    };
    loaded.runtime.getActiveTools = () => [...activeTools];
    loaded.runtime.setActiveTools = (tools) => {
      activeTools = [...tools];
    };
    loaded.runtime.setModel = async () => true;
    loaded.runtime.getThinkingLevel = () => "medium";
    loaded.runtime.setThinkingLevel = () => {};

    const callHandlers = async (name, event, ctx) => {
      let current = event;
      let result;
      for (const handler of ext.handlers.get(name) ?? []) {
        const next = await handler(current, ctx);
        if (next !== undefined) {
          result = next;
          if (name === "before_provider_request") current = { ...current, payload: next };
        }
      }
      return result;
    };

    const sessionManager = {
      getSessionId: () => "session-fast-live",
      getBranch: () => appendedEntries,
      getEntries: () => appendedEntries,
      getHeader: () => null,
      getSessionFile: () => undefined,
    };

    const ui = {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      setWidget() {},
      setStatus(key, value) {
        statusByKey.set(key, value);
      },
      theme: { fg: (_c, s) => s },
    };

    const localModel = {
      provider: "Local",
      api: "openai-completions",
      id: "qwen",
      name: "Qwen",
      baseUrl: "http://127.0.0.1:12434/v1",
      reasoning: true,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 32000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const codexModel = {
      provider: "openai-codex",
      api: "openai-codex-responses",
      id: "gpt-5.4",
      name: "GPT-5.4",
      baseUrl: "https://chatgpt.com/backend-api",
      reasoning: true,
      input: ["text"],
      contextWindow: 272000,
      maxTokens: 128000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const baseCtx = {
      cwd: temp,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      modelRegistry: { getAvailable: () => [] },
      sessionManager,
      ui,
    };

    // Start on non-Codex model, then switch to Codex model
    await callHandlers("session_start", {}, { ...baseCtx, model: localModel });
    const codexCtx = { ...baseCtx, model: codexModel };
    await callHandlers("model_select", {}, codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), undefined);

    // Enabling fastModeDefault via /codex updates live footer status immediately even after model switch
    await codexCmd.handler("fastModeDefault true", codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), "fast");
    const enabledPayload = await callHandlers("before_provider_request", { payload: { model: "gpt-5.4" } }, codexCtx);
    assert.equal(enabledPayload?.service_tier, "priority");

    // `/codex fast off` clears footer immediately and strips stale priority tier on next request
    await codexCmd.handler("fast off", codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), undefined);
    const disabledPayload = await callHandlers(
      "before_provider_request",
      { payload: { model: "gpt-5.4", service_tier: "priority" } },
      codexCtx,
    );
    assert.equal("service_tier" in (disabledPayload ?? {}), false);

    // `/codex fast on` re-enables immediately and survives session_tree restore
    await codexCmd.handler("fast on", codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), "fast");
    await callHandlers("session_tree", {}, codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), "fast");
    const reenabledPayload = await callHandlers("before_provider_request", { payload: { model: "gpt-5.4" } }, codexCtx);
    assert.equal(reenabledPayload?.service_tier, "priority");

    const fast = ext.commands.get("fast");
    const ultra = ext.commands.get("ultrafast");
    const request = (tier) => callHandlers("before_provider_request",
      { payload: { model: codexModel.id, service_tier: tier } }, codexCtx);
    await ultra.handler("", codexCtx);
    await callHandlers("session_tree", {}, codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), "ultrafast");
    assert.equal((await request("priority")).service_tier, "ultrafast");
    const count = appendedEntries.length;
    await fast.handler("status", codexCtx);
    await ultra.handler("on", codexCtx);
    await ultra.handler("", { ...baseCtx, model: localModel });
    assert.equal(appendedEntries.length, count);
    await fast.handler("", codexCtx);
    assert.equal((await request("ultrafast")).service_tier, "priority");
    await codexCmd.handler("fast ultra fast", codexCtx);
    assert.equal((await request("priority")).service_tier, "ultrafast");
    await ultra.handler("", codexCtx);
    assert.equal(statusByKey.get("codex-native-fast"), undefined);
    assert.equal("service_tier" in (await request("ultrafast")), false);
    appendedEntries.push({ type: "custom", customType: "pi-codex-native/fast-mode/v1", data: { enabled: true } });
    await callHandlers("session_tree", {}, codexCtx);
    assert.equal((await request("ultrafast")).service_tier, "priority");

    await callHandlers("session_shutdown", { reason: "quit" }, codexCtx);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("native compaction replay failure notifies once and does not throw or spam on subsequent requests", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-replay-once-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  let shutdown;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    const { loadExtensions } = await importPi("dist/core/extensions/loader.js");
    const loaded = await loadExtensions([EXT_ENTRY], temp);
    assert.deepEqual(loaded.errors, []);

    const ext = loaded.extensions[0];
    const notifications = [];

    const callHandlers = async (name, event, ctx) => {
      let current = event;
      let result;
      for (const handler of ext.handlers.get(name) ?? []) {
        const next = await handler(current, ctx);
        if (next !== undefined) {
          result = next;
          if (name === "before_provider_request") current = { ...current, payload: next };
        }
      }
      return result;
    };

    // Fake a persisted native compaction entry with an unreachable firstKeptEntryId / mismatched replay
    const branch = [
      {
        type: "compaction",
        id: "cmp-replay-1",
        parentId: null,
        timestamp: "2026-12-10T00:00:00.000Z",
        summary: "The user is checking compaction replay; the previous run stopped at the replay boundary.",
        firstKeptEntryId: "missing-entry-id",
        tokensBefore: 100000,
        details: {
          strategy: "openai-responses-compaction-v2",
          provider: "openai-codex",
          api: "openai-codex-responses",
          model: "gpt-5.4",
          baseUrl: "https://chatgpt.com/backend-api",
          compactedWindow: [{ type: "compaction", encrypted_content: "opaque-token" }],
          createdAt: "2026-12-10T00:00:00.000Z",
        },
      },
    ];

    const codexCtx = {
      cwd: temp,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      model: {
        provider: "openai-codex",
        api: "openai-codex-responses",
        id: "gpt-5.4",
        name: "GPT-5.4",
        baseUrl: "https://chatgpt.com/backend-api",
        reasoning: true,
        input: ["text"],
        contextWindow: 272000,
        maxTokens: 128000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      modelRegistry: {
        getAvailable: () => [],
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fake-token", headers: {} }),
      },
      sessionManager: {
        getSessionId: () => "session-replay-once",
        getBranch: () => branch,
        getEntries: () => branch,
        getHeader: () => null,
        getSessionFile: () => undefined,
      },
      ui: {
        notify(msg, level) {
          notifications.push({ msg, level });
        },
        setWidget() {},
        setStatus() {},
        theme: { fg: (_c, s) => s },
      },
    };

    shutdown = () => callHandlers("session_shutdown", { reason: "quit" }, codexCtx);
    const payload = {
      model: "gpt-5.4",
      instructions: "You are Pi.",
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
    };

    // First request: warns once, does not throw
    await callHandlers("before_provider_request", { payload }, codexCtx);
    const replayWarnings1 = notifications.filter((n) => n.msg.includes("Using the readable summary."));
    assert.equal(replayWarnings1.length, 1);
    assert.equal(replayWarnings1[0].level, "warning");

    // Second & third requests: zero additional warnings, still does not throw
    await callHandlers("before_provider_request", { payload }, codexCtx);
    await callHandlers("before_provider_request", { payload }, codexCtx);
    const replayWarningsAfter = notifications.filter((n) => n.msg.includes("Using the readable summary."));
    assert.equal(replayWarningsAfter.length, 1);

    // After session_compact, deduplication resets
    await callHandlers("session_compact", {}, codexCtx);
    await callHandlers("before_provider_request", { payload }, codexCtx);
    const replayWarningsReset = notifications.filter((n) => n.msg.includes("Using the readable summary."));
    assert.equal(replayWarningsReset.length, 2);

  } finally {
    try {
      await shutdown?.();
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

async function importCodexModule(path) {
  const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
  const hostRequire = createRequire(join(piRoot, "package.json"));
  const jiti = createJiti(EXT_PKG_JSON, {
    moduleCache: false,
    alias: {
      "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
      "@earendil-works/pi-ai": join(piRoot, "dist/core/extensions/pi-ai-extension-view.js"),
      "@earendil-works/pi-ai/providers/all": join(piRoot, "..", "pi-ai", "dist", "providers", "all.js"),
      "@earendil-works/pi-tui": hostRequire.resolve("@earendil-works/pi-tui"),
      typebox: hostRequire.resolve("typebox"),
    },
  });
  return jiti.import(join(EXT_DIR, "src", path));
}

test("Pi session replacement unregisters the outgoing global adapter and model policy", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-replace-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const { loadExtensions } = await importPi("dist/core/extensions/loader.js");
  const policyKey = Symbol.for("pi-model-tool-policy/v1");
  const adapterKey = Symbol.for("pi-developer-messages/provider-payload-adapters/v1");
  const previousPolicy = globalThis[policyKey];
  const previousAdapters = new Set(globalThis[adapterKey]?.values() ?? []);
  const ctx = { sessionManager: { getSessionId: () => "outgoing-session" } };
  for (const reason of ["new", "resume", "fork"]) {
    const loaded = await loadExtensions([EXT_ENTRY], temp);
    assert.deepEqual(loaded.errors, []);
    assert.notEqual(globalThis[policyKey], previousPolicy);
    const adapter = [...globalThis[adapterKey].values()].find((value) => !previousAdapters.has(value));
    assert.ok(adapter);
    for (const handler of loaded.extensions[0].handlers.get("session_shutdown")) {
      await handler({ type: "session_shutdown", reason }, ctx);
    }
    assert.equal(globalThis[policyKey], previousPolicy);
    assert.deepEqual(new Set(globalThis[adapterKey].values()), previousAdapters);
  }
});

test("overlapping extension reloads preserve foreign adapters and never replace an incompatible registry", async (t) => {
  const key = Symbol.for("pi-developer-messages/provider-payload-adapters/v1");
  const previous = globalThis[key];
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const registry = Object.assign(new Map([["other", { provider: "other" }]]), { version: 1, protocol: Symbol.keyFor(key) });
  globalThis[key] = registry;
  const a = await importCodexModule("prompt-payload-adapter.ts");
  const b = await importCodexModule("prompt-payload-adapter.ts");
  const outgoing = a.registerCodexPromptPayloadAdapter();
  const incoming = b.registerCodexPromptPayloadAdapter();
  assert.equal(registry.size, 3);
  outgoing();
  assert.equal(registry.size, 2);
  incoming();
  assert.deepEqual([...registry.keys()], ["other"]);
  const foreign = { version: 2 };
  globalThis[key] = foreign;
  a.registerCodexPromptPayloadAdapter()();
  assert.equal(globalThis[key], foreign);
});

test("ordinary OpenAI adapters replace a developer-role base prompt without changing prompt order", async (t) => {
  const { registerOpenAICompatiblePromptPayloadAdapters, serializeDeveloperMessage } =
    await importCodexModule("prompt-payload-adapter.ts");
  const provider = "test-openai-compatible-provider";
  t.after(registerOpenAICompatiblePromptPayloadAdapters(provider));
  const registry = globalThis[Symbol.for("pi-developer-messages/provider-payload-adapters/v1")];
  const managed = { role: "developer", content: serializeDeveloperMessage({ id: "fixture", content: "managed" }) };
  const base = { role: "developer", content: "original base" };
  const user = { role: "user", content: "request" };
  const update = { role: "developer", content: "later instruction" };
  const entries = [managed, base, user, update];
  for (const [api, key] of [["openai-completions", "messages"], ["openai-responses", "input"]]) {
    const adapter = [...registry.values()].find((value) => value.provider === provider && value.api === api);
    const payload = { [key]: entries };
    assert.equal(adapter.readSystemPrompt(payload), base.content);
    assert.deepEqual(adapter.replaceSystemPrompt(payload, "updated base"), {
      [key]: [managed, { ...base, content: "updated base" }, user, update],
    });
    assert.equal(payload[key][1].content, "original base");
  }
});

test("native compaction replay and live tail honor Pi context edits", async () => {
  const { buildSessionProjection } = await importPi("dist/index.js");
  const { serializeMessagesToResponsesInput } = await importCodexModule("compaction/serializer.ts");
  const { rewriteResponsesPayloadWithNativeReplay, serializeLiveTailToResponsesInput } =
    await importCodexModule("compaction/payload-rewrite.ts");
  const model = { id: "gpt-5.4", provider: "openai-codex", api: "openai-codex-responses", input: ["text"] };
  const timestamp = "2026-12-10T00:00:00.000Z";
  const checkpoint = { type: "compaction", encrypted_content: "test-checkpoint" };
  const compaction = {
    type: "compaction", id: "compact", parentId: null, timestamp,
    summary: "Test summary", firstKeptEntryId: "compact", tokensBefore: 100_000,
    details: { compactedWindow: [checkpoint] },
  };
  const user = (id, parentId, content) => ({
    type: "message", id, parentId, timestamp,
    message: { role: "user", timestamp: Date.parse(timestamp), content },
  });
  const branch = [
    compaction,
    user("discarded", "compact", "Discarded text"),
    user("edited", "discarded", "Original text"),
    { type: "context_edit", id: "omit", parentId: "edited", timestamp, targetId: "discarded", replacement: null },
    { type: "context_edit", id: "replace", parentId: "omit", timestamp, targetId: "edited", replacement: { content: "Edited text" } },
  ];
  const expected = [{ role: "user", content: [{ type: "input_text", text: "Edited text" }] }];
  assert.deepEqual(serializeLiveTailToResponsesInput({ model, branchEntries: branch, boundaryIndex: 0 }), expected);
  const payload = {
    model: model.id,
    instructions: "System prompt",
    input: serializeMessagesToResponsesInput(model, buildSessionProjection(branch).messages),
  };
  const rewrite = rewriteResponsesPayloadWithNativeReplay({ model, payload, branchEntries: branch, compactionEntry: compaction });
  assert.equal(rewrite.ok, true);
  assert.deepEqual(rewrite.rewrittenPayload.input, [checkpoint, ...expected]);
});

test("quota usage survives an optional reset-credit lookup timeout but honors cancellation", async (t) => {
  const { CodexQuotaClient } = await importCodexModule("quota/client.ts");
  const timeout = new AbortController();
  const cancellation = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  const token = `test.${Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
  })).toString("base64url")}.test`;
  const ctx = {
    signal: cancellation.signal,
    modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: token } }) },
  };
  const requests = [];
  const client = new CodexQuotaClient(async (url, { redirect, signal }) => {
    requests.push([new URL(url).pathname, redirect]);
    if (url.endsWith("/usage")) {
      return Response.json({ rate_limit_reset_credits: { available_count: 2 } });
    }
    timeout.abort(new Error("test lookup timeout"));
    signal.throwIfAborted();
  });
  const usage = await client.usage(ctx);
  assert.equal(usage.resetCredits.availableCount, 2);
  assert.equal(usage.accountId, "test-account");
  assert.deepEqual(requests, [
    ["/backend-api/wham/usage", "error"],
    ["/backend-api/wham/rate-limit-reset-credits", "error"],
  ]);
  const cancelledClient = new CodexQuotaClient(async (url, { signal }) => {
    if (url.endsWith("/usage")) return Response.json({});
    cancellation.abort(new Error("custom cancellation"));
    signal.throwIfAborted();
  });
  await assert.rejects(cancelledClient.usage(ctx), /custom cancellation/);
});

test("settings listeners and reset results use the requested agent profile", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-profile-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const { setCodexNativeSetting, resetCodexNativeSettings, subscribeCodexNativeSettings } =
    await importCodexModule("settings.ts");
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(temp, "default");
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  });
  const profile = { agentDir: join(temp, "other") };
  const snapshots = [];
  t.after(subscribeCodexNativeSettings((settings) => snapshots.push(settings)));
  await setCodexNativeSetting("contextWindowPreset", "large", profile);
  await setCodexNativeSetting("fastModeDefault", true, profile);
  const reset = await resetCodexNativeSettings("fastModeDefault", profile);
  assert.deepEqual(snapshots.map((snapshot) => [snapshot.contextWindowPreset, snapshot.fastModeDefault]), [
    ["large", false], ["large", true], ["large", false],
  ]);
  assert.deepEqual(reset, snapshots.at(-1));
});

test("settings accept UTF-8 BOM and CRLF in a Unicode directory", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "Pi 配置 "));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const settings = await importCodexModule("settings.ts");
  const file = settings.getCodexNativeSettingsPath(agentDir);
  writeFileSync(file, '\uFEFF{\r\n  "fastModeDefault": true\r\n}\r\n');
  assert.equal(settings.getCodexNativeSettings(undefined, agentDir).fastModeDefault, true);
  await settings.setCodexNativeSetting("fastModeDefault", false, { agentDir });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).fastModeDefault, false);
});

test("Windows sharing conflicts leave the previous settings intact", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-locked-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  // Load through require so renameSync comes from the same mutable fs object on both runtimes.
  const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
  const load = createJiti(EXT_PKG_JSON, {
    tryNative: false,
    moduleCache: false,
    alias: { "@earendil-works/pi-coding-agent": join(piRoot, "dist/config.js") },
  });
  const settings = load(join(EXT_DIR, "src", "settings.ts"));
  const file = settings.getCodexNativeSettingsPath(agentDir);
  const previous = '{"fastModeDefault":true}';
  writeFileSync(file, previous);
  const fs = createRequire(import.meta.url)("node:fs");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const rename = t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("locked"), { code: "EBUSY" });
  });
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    await assert.rejects(settings.setCodexNativeSetting("fastModeDefault", false, { agentDir }), /locked/);
  } finally {
    Object.defineProperty(process, "platform", platform);
    rename.mock.restore();
  }
  assert.equal(rename.mock.callCount(), 2);
  assert.equal(readFileSync(file, "utf8"), previous);
});

test("cache diagnostic log names avoid Windows device names before the first dot", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-log-name-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const { codexDiagnosticsLogPath, createCodexDiagnosticsLog } =
    await import(pathToFileURL(join(EXT_DIR, "src", "diagnostics", "logger.ts")).href);

  for (const [session, expected] of [
    [{ sessionId: "nUl" }, "-nUl.log"],
    [{ sessionId: "session", sessionFile: join(temp, "COM¹.trace.jsonl") }, "-COM1.trace.log"],
    [{ sessionId: "session", sessionName: "LPT9.notes" }, "-LPT9.notes--session.log"],
    [{ sessionId: "session", sessionName: "CON" }, "CON--session.log"],
    [{ sessionId: "session" }, "session.log"],
  ]) {
    assert.equal(basename(codexDiagnosticsLogPath({ agentDir: temp, ...session })), expected);
  }

  const sessionId = "会".repeat(80);
  const name = basename(codexDiagnosticsLogPath({ agentDir: temp, sessionId, sessionName: "测".repeat(80) }));
  assert.ok(Buffer.byteLength(name) <= 255);
  assert.ok(name.endsWith(`${sessionId}.log`));
  const log = await createCodexDiagnosticsLog({ agentDir: temp, cwd: temp, sessionId: "AUX", onError: assert.fail });
  await log.close();
  assert.equal(basename(log.path), "-AUX.log");
  assert.match(readFileSync(log.path, "utf8"), /^# Pi Codex cache diagnostics/);
});

test("cache diagnostics abandon queued writes after the first write failure", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-log-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const { createCodexDiagnosticsLog } = await import(pathToFileURL(join(EXT_DIR, "src/diagnostics/logger.ts")));
  const errors = [];
  const log = await createCodexDiagnosticsLog({
    sessionId: "test-session", cwd: temp, agentDir: temp, onError: (error) => errors.push(error),
  });
  const probe = await open(log.path, "r");
  const failure = new Error("test write failure");
  const appendFile = t.mock.method(Object.getPrototypeOf(probe), "appendFile", async () => { throw failure; });
  await probe.close();
  const event = { type: "request", lane: "response", transport: "websocket", continuation: "delta", attempt: 1 };
  log.record(event);
  log.record(event);
  await log.close();
  assert.equal(appendFile.mock.callCount(), 1);
  assert.deepEqual(errors, [failure]);
});

test("a pre-cancelled web tool call exits before resolving the native binary", async () => {
  const { createWebRunTool } = await importCodexModule("tools/web-run/definition.ts");
  const signal = AbortSignal.abort(new Error("web tool cancelled"));
  await assert.rejects(
    createWebRunTool().execute("tool", {}, signal, undefined, { model: undefined }),
    /web tool cancelled/,
  );
});

test("disabling Luna Reserve suppresses automatic return checks", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-ext-review-codex-reserve-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const { registerQuotaManagement } = await importCodexModule("quota/extension.ts");
  const handlers = new Map();
  registerQuotaManagement({ on: (name, handler) => handlers.set(name, handler) });
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
  });
  writeFileSync(join(temp, "pi-codex-native.json"), JSON.stringify({ lunaReserve: false }));
  let authReads = 0;
  const ctx = {
    model: {
      id: "gpt-reserve", provider: "openai-codex", api: "openai-codex-responses",
      baseUrl: "https://chatgpt.com/backend-api",
    },
    sessionManager: {
      getSessionId: () => "reserve-session",
      getLeafId: () => "reserve-return",
      getBranch: () => [{
        type: "custom", customType: "codex-reserve-return",
        data: { accountKey: "test-account", provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      }],
    },
    modelRegistry: { getProviderAuth: async () => { authReads++; return undefined; } },
    ui: { notify() {} },
  };
  await handlers.get("before_agent_start")({}, ctx);
  assert.equal(authReads, 0);
});

async function nativeCompactionFixture(t) {
  const { default: registerNativeCompaction } = await importCodexModule("compaction/extension.ts");
  const handlers = new Map();
  registerNativeCompaction({
    on: (name, handler) => handlers.set(name, handler),
    events: { emit() {} },
    getActiveTools: () => [],
    getAllTools: () => [],
    getThinkingLevel: () => "off",
  }, undefined, () => ({ fallbackCompaction: true }));
  const timestamp = "2026-12-10T00:00:00.000Z";
  const model = {
    id: "gpt-5.4", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api",
    input: ["text"],
  };
  const checkpoint = { type: "compaction", encrypted_content: "test-checkpoint" };
  const branch = [{
    type: "compaction", id: "cmp", parentId: null, timestamp, firstKeptEntryId: "cmp", summary: "Test summary",
    details: {
      strategy: "openai-responses-compaction-v2", provider: model.provider, api: model.api, model: model.id,
      baseUrl: model.baseUrl, createdAt: timestamp, compactedWindow: [checkpoint],
    },
  }];
  const ctx = {
    model,
    hasUI: true,
    ui: { notify: (message) => notifications.push(message) },
    sessionManager: { getSessionId: () => "compaction-guard", getBranch: () => branch, getLeafId: () => "cmp" },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "mock" }), getRegisteredNativeProvider: () => undefined },
    getContextUsage: () => ({ tokens: 100_000 }),
    getSystemPrompt: () => "Test system prompt",
  };
  const notifications = [];
  t.after(() => handlers.get("session_shutdown")({}, ctx));
  const payload = {
    model: model.id,
    instructions: "Test system prompt",
    input: [{ role: "user", content: [{ type: "input_text", text: "Test request" }] }],
  };
  return { handlers, ctx, branch, checkpoint, payload, notifications };
}

test("remote compaction failure only permits Pi fallback with a readable prior summary", async (t) => {
  const { handlers, ctx, branch, notifications } = await nativeCompactionFixture(t);
  const event = { signal: new AbortController().signal };
  branch[0].summary = "[OpenAI native compaction checkpoint]";
  assert.deepEqual(await handlers.get("session_before_compact")(event, ctx), { cancel: true });
  assert.match(notifications.at(-1), /no readable summary/);
  branch[0].summary = "Test summary";
  assert.equal(await handlers.get("session_before_compact")(event, ctx), undefined);
  assert.match(notifications.at(-1), /Pi compaction will run/);
});

test("only a verified active checkpoint locks the prompt; real history and request controls stay live", async t => {
  const { handlers, ctx, branch, checkpoint, payload } = await nativeCompactionFixture(t);
  const { buildSessionProjection } = await importPi("dist/index.js");
  const { serializeMessagesToResponsesInput } = await importCodexModule("compaction/serializer.ts");
  const { assertCompactionReplayAllowed } = await importCodexModule("compaction/request-guard.ts");
  const entry = branch[0];
  const user = text => ({ role: "user", content: [{ type: "input_text", text }] });
  const dev = content => ({ role: "developer", content });
  entry.summary = "[OpenAI native compaction checkpoint]";
  entry.systemMessage = { role: "system", content: "legacy", sections: { env: "Linux" }, toolsAdded: [{ name: "gone" }] };
  branch.push({
    type: "message", id: "tail", parentId: entry.id, timestamp: entry.timestamp,
    message: { role: "user", content: "<skill>quoted by the user</skill>", timestamp: 5 },
  });
  const history = serializeMessagesToResponsesInput(ctx.model, buildSessionProjection(branch).messages);
  const agents = user("# AGENTS.md instructions for /new\n<INSTRUCTIONS>new</INSTRUCTIONS>");
  const suffix = dev("live reminder");
  const request = {
    ...payload, tools: [{ name: "current" }], reasoning: { effort: "high" },
    input: [dev("new"), agents, ...history, suffix],
  };
  const send = (body = request) => handlers.get("before_provider_request")({ payload: body }, ctx);
  const legacy = await send();
  assert.deepEqual(legacy, {
    ...request, instructions: "legacy\n\nLinux", input: [checkpoint, history.at(-1), suffix],
  });
  const lock = { version: 1, instructions: "", leadingInput: [dev("saved"), user("saved context")] };
  entry.details.promptLock = lock;
  const next = await send();
  assert.deepEqual(next, {
    ...request, instructions: "", input: [...lock.leadingInput, checkpoint, history.at(-1), suffix],
  });
  next.input[1].content[0].text = "mutated";
  assert.equal(lock.leadingInput[1].content[0].text, "saved context");
  const instructions = "You are a context summarization assistant. Help write summaries.";
  assert.deepEqual((await send({ ...request, instructions })).input,
    [...lock.leadingInput, checkpoint, history.at(-1), suffix]);
  for (const extra of [
    { previous_response_id: "other" }, { conversation: "other" }, { max_output_tokens: 1 },
    { instructions }, { client_metadata: { session_id: "other" } },
  ]) {
    assert.equal(await send({ ...payload, ...extra }), undefined);
  }
  const altered = await send({ ...request, input: [history[0], dev("unknown middle item"), ...history.slice(1)] });
  assert.throws(() => assertCompactionReplayAllowed(altered), /expected-pi-replay-mismatch/);
  branch.push({ ...entry, id: "local", parentId: "tail", summary: "Local", details: {} });
  assert.equal(await send(), undefined);
  branch.pop();
  assert.equal((await send()).instructions, "");
  branch.length = 0;
  assert.equal(await send(), undefined);
});

test("invalid prompt locks cannot provide tools or supersede the latest checkpoint", async t => {
  const { branch } = await nativeCompactionFixture(t);
  const { resolveLatestNativeCompactionEntry } = await importCodexModule("compaction/details-store.ts");
  const lock = { version: 1, instructions: "original", leadingInput: [] };
  branch[0].details.promptLock = lock;
  for (const bad of [
    { ...lock, version: 2 }, { ...lock, instructions: null },
    { ...lock, leadingInput: [{ role: "developer", content: "new", tools: [] }] },
    { ...lock, leadingInput: [{ role: "user", content: [{ type: "input_image", image_url: "other" }] }] },
  ]) {
    const latest = { ...branch[0], id: "bad", parentId: "cmp", details: { ...branch[0].details, promptLock: bad } };
    assert.equal(resolveLatestNativeCompactionEntry([...branch, latest]).ok, false);
  }
});

test("opaque checkpoints block once per entry and preserve late results on retry", async (t) => {
  const { handlers, ctx, branch, payload, notifications } = await nativeCompactionFixture(t);
  const { assertCompactionReplayAllowed } = await importCodexModule("compaction/request-guard.ts");
  const request = { payload };
  branch[0].summary = "[OpenAI native compaction checkpoint]";
  const wrongEndpoint = { ...ctx, model: { ...ctx.model, baseUrl: "https://other.example" } };
  const mismatch = await handlers.get("before_provider_request")(request, wrongEndpoint);
  assert.throws(() => assertCompactionReplayAllowed({ ...mismatch }), /Request blocked.*mismatch.*可以继续发送.*全新对话/);
  assert.equal(JSON.stringify(mismatch), JSON.stringify(payload));
  const result = { role: "user", content: [{ type: "input_text", text: "Late subagent result" }] };
  payload.input.push(result);
  const retry = await handlers.get("before_provider_request")(request, ctx) ?? payload;
  assertCompactionReplayAllowed(retry);
  assert.deepEqual(retry.input.at(-1), result);
  assert.equal(await handlers.get("before_provider_request")(request, wrongEndpoint), undefined);
  branch.push({ ...branch[0], id: "next", parentId: "cmp", firstKeptEntryId: "next" });
  const historyMismatch = await handlers.get("before_provider_request")(request, ctx);
  assert.throws(() => assertCompactionReplayAllowed(historyMismatch), /expected-pi-replay-mismatch/);

  branch.at(-1).summary = "Test summary";
  assert.equal(await handlers.get("before_provider_request")(request, wrongEndpoint), undefined);
  assert.match(notifications.at(-1), /Using the readable summary/);
});

test("recovery blocks once per window and retries replay after repair", async (t) => {
  const { handlers, ctx, branch, checkpoint, payload } = await nativeCompactionFixture(t);
  const { assertCompactionReplayAllowed } = await importCodexModule("compaction/request-guard.ts");
  const key = Symbol.for("pi-context/window/v1");
  const original = globalThis[key];
  t.after(() => {
    if (original === undefined) delete globalThis[key];
    else globalThis[key] = original;
  });
  const window = { id: "restore-test", providerCheckpoint: "invalid JSON" };
  globalThis[key] = {
    protocol: "pi-context/window/v1",
    version: 1,
    entries: () => [],
    snapshot: (id) => id === ctx.sessionManager.getSessionId() ? window : undefined,
  };
  const recoveryPayload = {
    ...payload,
    input: [{ role: "user", content: [{ type: "input_text", text: `Current window: ${window.id}` }] }],
  };
  for (const item of [
    { type: "function_call_output", output: `Current window: ${window.id}` },
    { role: "user", content: `Summarize: Current window: ${window.id}` },
    { role: "user", content: `Current window: ${window.id}-other` },
  ]) {
    assert.equal(await handlers.get("before_provider_request")({ payload: { ...payload, input: [item] } }, ctx), undefined);
  }
  const blocked = await handlers.get("before_provider_request")({ payload: recoveryPayload }, ctx);
  assert.throws(() => assertCompactionReplayAllowed(blocked), /Request blocked: recovery window checkpoint/);
  assert.equal(await handlers.get("before_provider_request")({ payload: recoveryPayload }, ctx), undefined);
  assert.equal(await handlers.get("before_provider_request")({ payload }, ctx), undefined);

  window.id = "next-window";
  recoveryPayload.input[0].content[0].text = `Current window: ${window.id}`;
  window.providerCheckpoint = JSON.stringify(branch[0].details);
  const wrongEndpoint = { ...ctx, model: { ...ctx.model, baseUrl: "https://other.example" } };
  const mismatch = await handlers.get("before_provider_request")({ payload: recoveryPayload }, wrongEndpoint);
  assert.throws(() => assertCompactionReplayAllowed(mismatch), /different provider endpoint/);
  const replay = await handlers.get("before_provider_request")({ payload: recoveryPayload }, ctx);
  assert.doesNotThrow(() => assertCompactionReplayAllowed(replay));
  assert.deepEqual(replay.input, [checkpoint, ...recoveryPayload.input]);

  const promptLock = { version: 1, instructions: "window prompt", leadingInput: [{ role: "developer", content: "saved" }] };
  window.providerCheckpoint = JSON.stringify({ ...branch[0].details, promptLock });
  const changed = { ...recoveryPayload, input: [{ role: "developer", content: "changed" }, ...recoveryPayload.input] };
  assert.deepEqual(await handlers.get("before_provider_request")({ payload: changed }, ctx), {
    ...changed, instructions: promptLock.instructions,
    input: [...promptLock.leadingInput, checkpoint, ...recoveryPayload.input],
  });
  assert.equal(await handlers.get("before_provider_request")({ payload }, ctx), undefined);
});

test("the provider surfaces a blocked replay before SSE or WebSocket can send", async () => {
  const { CodexProviderRuntime } = await importCodexModule("provider/runtime.ts");
  const { blockCompactionReplay } = await importCodexModule("compaction/request-guard.ts");
  const runtime = new CodexProviderRuntime({ getSettings: () => ({}) });
  const apiKey = `test.${Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
  })).toString("base64url")}.test`;
  const model = {
    api: "openai-codex-responses", provider: "openai-codex", id: "gpt-5.4",
    name: "Codex test", baseUrl: "http://127.0.0.1:0", input: ["text"],
    contextWindow: 10_000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let fetchCalls = 0;
  for (const transport of ["sse", "websocket-cached"]) {
    const result = await runtime.stream(model, { messages: [] }, {
      apiKey, transport, maxRetries: 0,
      fetch: () => { fetchCalls++; throw new Error("unexpected fetch"); },
      onPayload: (payload) => blockCompactionReplay(payload, "Request blocked: checkpoint replay test"),
    }).result();
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage, /Request blocked: checkpoint replay test/);
  }
  assert.equal(fetchCalls, 0);
});

test("manual /compact -c/-nc defers to local compaction while -codex stays remote", async (t) => {
  const { handlers, ctx, notifications } = await nativeCompactionFixture(t);
  const manual = (customInstructions) => ({
    reason: "manual",
    customInstructions,
    signal: new AbortController().signal,
  });
  for (const flag of ["-c", "--cached", "-nc", "--not-cached", "-m fast -nc"]) {
    notifications.length = 0;
    assert.equal(
      await handlers.get("session_before_compact")(manual(flag), ctx),
      undefined,
      `${flag} should defer to local compaction`,
    );
    assert.equal(notifications.length, 0, `${flag} should not emit remote failure notification`);
  }
  notifications.length = 0;
  assert.deepEqual(
    await handlers.get("session_before_compact")(manual("-codex -c"), ctx),
    { cancel: true },
    "conflicting -codex and -c cancels compaction",
  );
  assert.match(notifications.at(-1), /cannot be combined/);
  notifications.length = 0;
  await handlers.get("session_before_compact")(manual("-codex"), ctx);
  assert.equal(
    notifications.some((m) => /ignores custom \/compact guidance/.test(m)),
    false,
    "-codex alone does not warn about ignored custom guidance",
  );
});
