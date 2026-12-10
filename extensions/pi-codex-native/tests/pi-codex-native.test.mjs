import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const PI_ROOT = "/home/Si/.bun/install/global/node_modules/@earendil-works/pi-coding-agent";
const EXT_DIR = fileURLToPath(new URL("..", import.meta.url));
const EXT_ENTRY = join(EXT_DIR, "src", "extension.ts");
const EXT_PKG_JSON = join(EXT_DIR, "package.json");
const EXT_NODE_MODULES = join(EXT_DIR, "node_modules");
const LEGACY_NPM_NODE_MODULES = "/home/Si/.pi/agent/npm/node_modules";

test("pi-codex-native local extension loads cleanly with Pi 1.9 and registers core hooks, tools, and provider", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-codex-native-load-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    globalThis.fetch = () => {
      throw new Error("network forbidden");
    };

    const { loadExtensions } = await import(`${PI_ROOT}/dist/core/extensions/loader.js`);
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

    await callHandlers("session_shutdown", { reason: "quit" }, baseCtx);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("discoverAndLoadExtensions discovers only ./src/extension.ts and excludes pi-libtui/src/extension.ts", async () => {
  const manifest = JSON.parse(readFileSync(EXT_PKG_JSON, "utf8"));
  assert.deepEqual(manifest.pi?.extensions, ["./src/extension.ts"]);
  assert.equal(
    existsSync(join(EXT_NODE_MODULES, "@luan.sh", "pi-libtui", "src", "extension.ts")),
    false,
    "excluded pi-libtui/src/extension.ts must not exist",
  );

  const temp = mkdtempSync(join(tmpdir(), "pi-codex-native-discover-"));
  const emptyCwd = join(temp, "cwd");
  const emptyAgentDir = join(temp, "agent-empty");
  const linkedAgentDir = join(temp, "agent-linked");
  mkdirSync(emptyCwd, { recursive: true });
  mkdirSync(emptyAgentDir, { recursive: true });
  mkdirSync(join(linkedAgentDir, "extensions"), { recursive: true });
  symlinkSync(EXT_DIR, join(linkedAgentDir, "extensions", "pi-codex-native"), "dir");

  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
    const { discoverAndLoadExtensions } = await import(`${PI_ROOT}/dist/core/extensions/loader.js`);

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
    rmSync(temp, { recursive: true, force: true });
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
      realResolved.startsWith(`${realLocalNm}/`),
      `expected "${specifier}" to resolve inside ${realLocalNm}, got ${realResolved}`,
    );
    assert.equal(
      realResolved.startsWith(`${realLegacyNm}/`),
      false,
      `expected "${specifier}" not to escape to ${realLegacyNm}, got ${realResolved}`,
    );
    return realResolved;
  };

  const assertLocalResolution = (req, specifier) => assertInLocalNodeModules(specifier, req.resolve(specifier));

  const { createJiti } = await import(`${PI_ROOT}/dist/core/extensions/jiti-loader.js`);
  const assertLocalEsmResolution = (fromFile, specifier) => {
    const jiti = createJiti(fromFile);
    const resolved = jiti.esmResolve(specifier);
    const resolvedPath = resolved.startsWith("file://") ? fileURLToPath(resolved) : resolved;
    return assertInLocalNodeModules(specifier, resolvedPath);
  };

  const extRequire = createRequire(EXT_PKG_JSON);
  const directRequireSpecs = [
    "partial-json",
    "proxy-from-env",
    "undici",
    "@luan.sh/pi-developer-messages",
    "@luan.sh/pi-libtui",
    "@luan.sh/pi-libtui/tool",
    "@xterm/headless",
    "shiki",
  ];

  const resolvedMap = {};
  for (const spec of directRequireSpecs) {
    resolvedMap[spec] = assertLocalResolution(extRequire, spec);
  }
  resolvedMap["@pierre/diffs"] = assertLocalEsmResolution(EXT_PKG_JSON, "@pierre/diffs");

  const diffsPkg = join(EXT_NODE_MODULES, "@pierre", "diffs", "package.json");
  for (const dep of ["diff", "shiki", "hast-util-to-html", "lru_map", "@pierre/theme", "@pierre/theming"]) {
    assertLocalEsmResolution(diffsPkg, dep);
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

  // Verify host-aliased, xsettings/libactions, and dev-only packages are NOT bundled into local node_modules
  for (const forbidden of [
    "@earendil-works",
    "@mariozechner",
    "typebox",
    "@sinclair",
    "@types",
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
  const temp = mkdtempSync(join(tmpdir(), "pi-codex-native-settings-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    const { loadExtensions } = await import(`${PI_ROOT}/dist/core/extensions/loader.js`);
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
  const temp = mkdtempSync(join(tmpdir(), "pi-codex-native-fast-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    const { loadExtensions } = await import(`${PI_ROOT}/dist/core/extensions/loader.js`);
    const loaded = await loadExtensions([EXT_ENTRY], temp);
    assert.deepEqual(loaded.errors, []);

    const ext = loaded.extensions[0];
    const codexCmd = ext.commands.get("codex");
    assert.ok(codexCmd);

    const fastCompletions = codexCmd.getArgumentCompletions?.("fast ") ?? [];
    assert.deepEqual(
      fastCompletions.map((c) => c.label),
      ["on", "off", "toggle", "status"],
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

    await callHandlers("session_shutdown", { reason: "quit" }, codexCtx);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("native compaction replay failure notifies once and does not throw or spam on subsequent requests", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-codex-native-replay-once-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    const { loadExtensions } = await import(`${PI_ROOT}/dist/core/extensions/loader.js`);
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
        summary: "This conversation was compacted natively on the remote provider.",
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

    const payload = {
      model: "gpt-5.4",
      instructions: "You are Pi.",
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
    };

    // First request: warns once, does not throw
    await callHandlers("before_provider_request", { payload }, codexCtx);
    const replayWarnings1 = notifications.filter((n) => n.msg.includes("Remote compaction replay"));
    assert.equal(replayWarnings1.length, 1);
    assert.equal(replayWarnings1[0].level, "warning");

    // Second & third requests: zero additional warnings, still does not throw
    await callHandlers("before_provider_request", { payload }, codexCtx);
    await callHandlers("before_provider_request", { payload }, codexCtx);
    const replayWarningsAfter = notifications.filter((n) => n.msg.includes("Remote compaction replay"));
    assert.equal(replayWarningsAfter.length, 1);

    // After session_compact, deduplication resets
    await callHandlers("session_compact", {}, codexCtx);
    await callHandlers("before_provider_request", { payload }, codexCtx);
    const replayWarningsReset = notifications.filter((n) => n.msg.includes("Remote compaction replay"));
    assert.equal(replayWarningsReset.length, 2);

    await callHandlers("session_shutdown", { reason: "quit" }, codexCtx);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});
