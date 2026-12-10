import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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
    "@luan.sh/pi-libactions",
    "@luan.sh/pi-libactions/sdk",
    "@luan.sh/pi-libtui",
    "@luan.sh/pi-libtui/mouse",
    "@luan.sh/pi-libtui/tool",
    "@luan.sh/pi-xsettings",
    "@luan.sh/pi-xsettings/sdk",
    "@xterm/headless",
    "shiki",
    "proper-lockfile",
    "smol-toml",
  ];

  const resolvedMap = {};
  for (const spec of directRequireSpecs) {
    resolvedMap[spec] = assertLocalResolution(extRequire, spec);
  }
  resolvedMap["@pierre/diffs"] = assertLocalEsmResolution(EXT_PKG_JSON, "@pierre/diffs");

  // Verify nested transitive dependencies resolve inside local node_modules too
  const lockfileReq = createRequire(join(EXT_NODE_MODULES, "proper-lockfile", "package.json"));
  for (const dep of ["graceful-fs", "retry", "signal-exit"]) {
    assertLocalResolution(lockfileReq, dep);
  }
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

  // Verify host-aliased and dev-only packages are NOT bundled into local node_modules
  for (const forbidden of ["@earendil-works", "@mariozechner", "typebox", "@sinclair", "@types", "typescript"]) {
    assert.equal(
      existsSync(resolve(EXT_NODE_MODULES, forbidden)),
      false,
      `forbidden package "${forbidden}" must not be inside local node_modules`,
    );
  }
});
