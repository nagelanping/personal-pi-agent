import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostModuleURL } from "./pi-test-host.mjs";

test("snapshot and log paths follow installed Pi's agent directory", async () => {
  const { getAgentDir } = await import(hostModuleURL("config.js"));
  const { resolveAgentDir } = await import("../config.ts");
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    for (const raw of [
      "", " ~ ", "~", "~/agent", "~\\agent", " profile ",
      pathToFileURL(join(tmpdir(), "会话 1#")).href,
      "/c/profile", "/mnt/d/pi agent", "/cygdrive/e/pi", "//server/share",
    ]) {
      process.env.PI_CODING_AGENT_DIR = raw;
      assert.equal(resolveAgentDir(), getAgentDir(), raw);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("recall preserves text whitespace and marks omitted images", async () => {
  const { formatRecalledEntry } = await import("../recall.ts");
  const content = [{ type: "text", text: "  indented\n\n" }, { type: "image" }];
  const timestamp = new Date(0).toISOString();
  for (const role of ["user", "toolResult"]) {
    const result = formatRecalledEntry({
      type: "message",
      id: "entry",
      timestamp,
      message: { role, content, toolName: "read" },
    });
    assert.ok(result.endsWith("\n  indented\n\n\n[1 image(s) omitted]"));
  }
  const assistant = formatRecalledEntry({
    type: "message",
    id: "entry",
    timestamp,
    message: { role: "assistant", content: content.slice(0, 1) },
  });
  assert.ok(assistant.endsWith("\n  indented\n\n"));
});

test("context-manager compatibility with installed Pi", async () => {
  const temp = mkdtempSync(
    join(tmpdir(), "pi-ext-review-context-manager-"),
  );
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousRetention = process.env.PI_CACHE_RETENTION;
  const previousFetch = globalThis.fetch;
  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    delete process.env.PI_CACHE_RETENTION;
    globalThis.fetch = () => {
      throw new Error("network forbidden");
    };
    const { discoverAndLoadExtensions, loadExtensions } = await import(
      hostModuleURL("core/extensions/loader.js")
    );
    const { ExtensionRunner } = await import(
      hostModuleURL("core/extensions/runner.js")
    );
    const { DefaultPackageManager } = await import(
      hostModuleURL("core/package-manager.js")
    );
    const { SettingsManager } = await import(
      hostModuleURL("core/settings-manager.js")
    );
    const { buildSessionProjection } = await import(
      hostModuleURL("core/session-manager.js")
    );
    const { prepareCompaction } = await import(
      hostModuleURL("core/compaction/compaction.js")
    );
    const extDir = fileURLToPath(new URL("..", import.meta.url));
    const path = fileURLToPath(new URL("../index.ts", import.meta.url));
    const configPath = fileURLToPath(new URL("../config.ts", import.meta.url));
    const agentDir = fileURLToPath(new URL("../../../", import.meta.url));
    const rewriterPath = join(temp, "rewriter.mjs");
    writeFileSync(
      rewriterPath,
      `
      export default (pi) => {
        pi.registerCommand("cache-optimizer", { handler: async () => {} });
        pi.on("before_provider_request", ({ payload }) =>
          ({ ...payload, prompt_cache_key: "from-payload-rewriter" }));
      };
    `,
    );
    const settingsManager = SettingsManager.fromStorage({
      withLock(scope, read) {
        read(
          scope === "global"
            ? JSON.stringify({ packages: [rewriterPath, path] })
            : "{}",
        );
      },
    });
    const resources = await new DefaultPackageManager({
      cwd: temp,
      agentDir,
      settingsManager,
    }).resolve();
    const normPath = (p) =>
      process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
    const samePath = (a, b) => normPath(a) === normPath(b);
    const expectedOrder = [rewriterPath, path];
    const extensionOrder = (extensionPath) =>
      expectedOrder.findIndex((expected) => samePath(expected, extensionPath));
    const orderedPaths = resources.extensions.filter(
      (e) => e.enabled && extensionOrder(e.path) >= 0,
    );
    assert.deepEqual(
      orderedPaths.map((e) => [extensionOrder(e.path), e.metadata.origin]),
      [
        [0, "package"],
        [1, "package"],
      ],
    );
    const configuredNative =
      readFileSync(configPath, "utf8").match(
        /^\s*(?:export\s+)?const\s+NATIVE_SUMMARY_MODEL\s*=\s*"([^"]*)"/m,
      )?.[1] ?? "";
    const slash = configuredNative.indexOf("/");
    const [nativeProvider, nativeId] =
      slash > 0
        ? [configuredNative.slice(0, slash), configuredNative.slice(slash + 1)]
        : ["mock", "native-default"];
    const discovered = await discoverAndLoadExtensions([extDir], temp, temp);
    assert.deepEqual(discovered.errors, []);
    assert.equal(discovered.extensions.length, 1);
    assert.ok(samePath(path, discovered.extensions[0].resolvedPath));
    const loaded = await loadExtensions(
      orderedPaths.map((e) => e.path),
      temp,
    );
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 2);
    const compactCache = loaded.extensions[1];
    const handlers = compactCache.handlers;
    const call = async (name, event, ctx) => {
      let result;
      for (const handler of handlers.get(name) ?? []) {
        const next = await handler(event, ctx);
        if (name !== "turn_end") result = next;
        else if (next) {
          // Pi chains boundary proposals; an observer returning void preserves prior edits.
          result = { ...result, ...next };
          event = { ...event, ...next };
        }
      }
      return result;
    };
    const usage = {
      input: 100,
      output: 20,
      cacheRead: 900,
      cacheWrite: 0,
      totalTokens: 1020,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0.1,
        totalFromProvider: true,
      },
    };
    const model = {
      provider: "mock",
      id: "chat",
      name: "Mock",
      api: "openai-completions",
      baseUrl: "https://invalid.example",
      reasoning: true,
      input: ["text"],
      contextWindow: 262144,
      maxTokens: 131072,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const nativeModel = {
      ...model,
      provider: nativeProvider,
      id: nativeId,
      thinkingLevelMap: { high: null, medium: "medium" },
    };
    const expectedNativeModel = slash > 0 ? nativeModel : model;
    const entry = (id, parentId, message) => ({
      type: "message",
      id,
      parentId,
      timestamp: new Date(0).toISOString(),
      message,
    });
    const entries = [
      entry("s", null, {
        role: "system",
        content: "mock system",
        timestamp: 0,
      }),
      entry("u", "s", {
        role: "user",
        content: "old request ".repeat(300),
        timestamp: 1,
      }),
      entry("a", "u", {
        role: "assistant",
        content: [{ type: "text", text: "old answer" }],
        usage,
        stopReason: "stop",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: 2,
      }),
      entry("v", "a", {
        role: "user",
        content: "retained request",
        timestamp: 3,
      }),
      {
        type: "context_edit",
        id: "e",
        parentId: "v",
        timestamp: new Date(0).toISOString(),
        targetId: "u",
        replacement: { content: "edited request ".repeat(300) },
      },
    ];
    const preparation = prepareCompaction(entries, {
      enabled: true,
      reserveTokens: 16384,
      keepRecentTokens: 1,
    });
    assert.ok(preparation);
    assert.match(
      JSON.stringify(preparation.messagesToSummarize),
      /edited request/,
    );
    assert.doesNotMatch(
      JSON.stringify(preparation.messagesToSummarize),
      /old request/,
    );
    const notifications = [];
    const calls = [];
    let projectionEntries = entries;
    let failFirst = false;
    let abortedResponse = false;
    let append = false;
    let expectEditedAnchor = false;
    const registry = {
      getAvailable: () => [model, nativeModel],
      getApiKeyAndHeaders: () => {
        throw new Error("must not pre-resolve OAuth credentials");
      },
      streamSimple(m, context, options) {
        assert.equal(options.apiKey, undefined, "no explicit OAuth token");
        assert.equal(options.headers, undefined, "registry resolves headers");
        assert.equal(options.env, undefined, "registry resolves environment");
        calls.push({ m, context, options });
        if (append) {
          if (expectEditedAnchor)
            assert.match(
              JSON.stringify(context.messages.at(-1)),
              /entirely different content/,
              "retention anchor follows the projected context replacement",
            );
          // Use the exact saved provider prefix, then append the generated summary instruction.
          const replayed = options.onPayload({
            messages: [
              ...payload.messages,
              { role: "user", content: "summary instruction" },
            ],
            max_tokens: 1234,
            prompt_cache_key: "unoptimized-key",
            prompt_cache_retention: "24h",
          });
          assert.equal(replayed.max_tokens, 1234);
          assert.equal(replayed.prompt_cache_key, "from-payload-rewriter");
          assert.equal(
            Object.hasOwn(replayed, "prompt_cache_retention"),
            false,
          );
          assert.deepEqual(
            replayed.messages.slice(0, payload.messages.length),
            payload.messages,
          );
        } else {
          assert.equal(options.cacheRetention, "none");
          assert.ok(context.messages.some((x) => x.role === "system"));
        }
        return {
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "## Goal\nmock summary" }],
            usage,
            stopReason: abortedResponse
              ? "error"
              : failFirst && calls.length === 1
                ? "length"
                : "stop",
            errorMessage: "mock failure",
            api: m.api,
            provider: m.provider,
            model: m.id,
            timestamp: 4,
          }),
        };
      },
    };
    const ctx = {
      model,
      thinkingLevel: "high",
      modelRegistry: registry,
      sessionManager: {
        getSessionId: () => "mock-session",
        getSessionFile: () => join(temp, "mock-session.jsonl"),
        getLeafId: () => entries.at(-1).id,
        getBranch: () => entries,
        buildSessionProjection: () => buildSessionProjection(projectionEntries),
      },
      ui: {
        notify: (...args) => notifications.push(args),
        setWidget() {},
        setStatus() {},
      },
    };
    const event = (
      customInstructions = "-nc",
      signal = new AbortController().signal,
      reason = "manual",
    ) => ({
      type: "session_before_compact",
      preparation,
      branchEntries: entries,
      customInstructions,
      signal,
      reason,
      willRetry: reason === "overflow",
    });
    const runner = new ExtensionRunner(
      loaded.extensions,
      loaded.runtime,
      temp,
      ctx.sessionManager,
      registry,
    );
    runner.createContext = () => ctx;
    const extensionErrors = [];
    runner.onError((error) => extensionErrors.push(error));
    const start = () =>
      runner.emit({ type: "session_start", reason: "startup" });
    const extensionCommands = runner.getRegisteredCommands().map((command) => ({
      name: command.invocationName,
      source: "extension",
      sourceInfo: command.sourceInfo,
    }));
    loaded.runtime.getCommands = () => extensionCommands;
    loaded.runtime.getAllTools = () => [];
    await start();
    assert.deepEqual(extensionErrors, [], "subagents is optional");

    const subagentsDir = join(temp, "subagents");
    const subagentContext = join(subagentsDir, "src", "session", "context.ts");
    const subagentPrompts = join(subagentsDir, "src", "session", "prompts.ts");
    mkdirSync(join(subagentsDir, "src", "session"), { recursive: true });
    const subagentCommand = (source) => ({
      name: "subagents:settings",
      source: "extension",
      sourceInfo: { source, path: join(subagentsDir, "src", "index.ts") },
    });
    const manifest = join(subagentsDir, "package.json");
    const writeManifest = (version) =>
      writeFileSync(
        manifest,
        JSON.stringify({ name: "@gotgenes/pi-subagents", version }),
      );
    const installedSource = (file) => readFileSync(
      join(agentDir, "npm/node_modules/@gotgenes/pi-subagents/src/session", file),
      "utf8",
    ).replaceAll("\r\n", "\n");
    const patchedContext = installedSource("context.ts");
    for (const version of ["26.0.2", "27.0.0", "27.0.1"]) {
      writeManifest(version);
      writeFileSync(subagentContext, "unpatched context");
      for (const source of ["npm:@gotgenes/pi-subagents", "cli"]) {
        loaded.runtime.getCommands = () => [
          ...extensionCommands,
          subagentCommand(source),
        ];
        await start();
        assert.match(
          extensionErrors.pop()?.error ?? "",
          new RegExp(
            `${version.replaceAll(".", "\\.")} context patch not detected`,
          ),
        );
      }
      if (version === "27.0.0") {
        writeFileSync(subagentContext, patchedContext);
        writeFileSync(subagentPrompts, "unpatched prompts");
        await start();
        assert.match(extensionErrors.pop()?.error ?? "", /prompts patch not detected/);
        // Only 27.0.0 needs a patched prompts.ts; the installed 27.0.1 uses upstream.
        continue;
      }
      for (const [name, lineEnding] of [
        ["LF", "\n"],
        ["CRLF", "\r\n"],
      ]) {
        writeFileSync(
          subagentContext,
          patchedContext.replaceAll("\n", lineEnding),
        );
        await start();
        assert.deepEqual(
          extensionErrors,
          [],
          `patched ${version} source with ${name} line endings is accepted`,
        );
      }
    }
    writeManifest("99.0.0");
    await start();
    assert.match(
      extensionErrors.pop()?.error ?? "",
      /99\.0\.0 is not supported/,
    );
    writeFileSync(
      manifest,
      JSON.stringify({ name: "other-package", version: "1.0.0" }),
    );
    loaded.runtime.getCommands = () => [
      ...extensionCommands,
      subagentCommand("cli"),
    ];
    await start();
    assert.deepEqual(
      extensionErrors,
      [],
      "non-subagents CLI command is ignored",
    );
    loaded.runtime.getCommands = () => extensionCommands;
    let result = await call("session_before_compact", event(), ctx);
    assert.ok(result?.compaction, JSON.stringify({ result, notifications }));
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].options.maxTokens,
      32768,
      "native summary has its own cap, not 128k",
    );
    assert.equal(calls[0].m, expectedNativeModel);
    assert.deepEqual(
      await calls[0].options.onPayload(
        { max_output_tokens: 131072 },
        nativeModel,
      ),
      { max_output_tokens: 32768 },
      "native wire cap is bounded",
    );
    assert.deepEqual(result.compaction.usage, usage);
    assert.equal(
      result.compaction.firstKeptEntryId,
      preparation.firstKeptEntryId,
    );
    await call(
      "session_compact",
      {
        compactionEntry: result.compaction,
        fromExtension: true,
        reason: "manual",
        willRetry: false,
      },
      ctx,
    );
    calls.length = 0;
    failFirst = true;
    result = await call("session_before_compact", event(), ctx);
    assert.ok(result?.compaction);
    assert.equal(calls.length, 2, "length response retries with trimmed input");
    assert.deepEqual(result.compaction.usage, usage);
    failFirst = false;
    calls.length = 0;
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(
      await call(
        "session_before_compact",
        event("-nc", controller.signal),
        ctx,
      ),
      { cancel: true },
    );
    assert.equal(calls.length, 0);
    calls.length = 0;
    abortedResponse = true;
    assert.deepEqual(await call("session_before_compact", event(), ctx), {
      cancel: true,
    });
    assert.equal(calls.length, 2);
    await call(
      "session_compact_failed",
      {
        reason: "manual",
        aborted: false,
        fromExtension: true,
        willRetry: false,
      },
      ctx,
    );
    abortedResponse = false;
    const initialPayload = {
      messages: [{ role: "user", content: "cached request" }],
      max_tokens: 5000,
    };
    const payload = await runner.emitBeforeProviderRequest(initialPayload);
    assert.deepEqual(payload, {
      ...initialPayload,
      prompt_cache_key: "from-payload-rewriter",
    });
    await call("after_provider_response", { status: 200, headers: {} }, ctx);
    for (const boundary of ["session_tree", "model_select"]) {
      await call("before_provider_request", { payload: initialPayload }, ctx);
      await call(boundary, { model }, ctx);
      await call("after_provider_response", { status: 200, headers: {} }, ctx);
    }
    // A request that ended without a successful HTTP response must stay unconfirmed.
    await call(
      "before_provider_headers",
      { headers: { "x-mock": "unfinished" } },
      ctx,
    );
    await call(
      "before_provider_request",
      {
        payload: {
          messages: [{ role: "user", content: "unfinished request" }],
          max_tokens: 5000,
        },
      },
      ctx,
    );
    // Pi 1.5.1 warming requests must not replace the replayable normal request.
    await call(
      "before_provider_headers",
      { headers: { "x-mock": "warming" } },
      ctx,
    );
    await call(
      "before_provider_request",
      {
        payload: {
          messages: [{ role: "user", content: "warming request" }],
          max_tokens: 1,
        },
      },
      ctx,
    );
    await call("after_provider_response", { status: 200, headers: {} }, ctx);
    calls.length = 0;
    append = true;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.cacheRetention, "short");
    assert.deepEqual(result.compaction.usage, usage);
    assert.equal(
      calls[0].options.transformHeaders,
      undefined,
      "append resolves fresh request headers",
    );
    calls.length = 0;
    result = await call("session_before_compact", event("-c -e high"), ctx);
    assert.ok(
      result?.compaction,
      "append validates effort against the current model, not the native default",
    );
    assert.equal(calls[0].m, model);
    assert.equal(calls[0].options.reasoning, "high");
    calls.length = 0;
    const nativeEffortArgs =
      slash > 0
        ? "-nc -e high"
        : `-nc -m ${nativeProvider}/${nativeId} -e high`;
    assert.deepEqual(
      await call("session_before_compact", event(nativeEffortArgs), ctx),
      { cancel: true },
    );
    assert.equal(
      calls.length,
      0,
      "native validates effort against the native model",
    );
    const savedTokens = preparation.tokensBefore;
    for (const contextWindow of [262144, 524288]) {
      model.contextWindow = contextWindow;
      preparation.tokensBefore = contextWindow - 36864 + 1;
      calls.length = 0;
      result = await call(
        "session_before_compact",
        event("", undefined, "threshold"),
        ctx,
      );
      assert.ok(result?.compaction);
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].options.cacheRetention,
        "short",
        "36864 reserve permits threshold append",
      );
      assert.ok(
        calls[0].options.maxTokens >= 16384 &&
          calls[0].options.maxTokens < 32768,
        "append budget includes the added compaction prompt",
      );
    }
    model.contextWindow = 262144;
    append = false;
    preparation.tokensBefore = model.contextWindow - 16384 + 1;
    calls.length = 0;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "none",
      "-c cannot override insufficient output room",
    );
    preparation.tokensBefore = savedTokens;
    append = true;
    entries.push({
      type: "context_edit",
      id: "e2",
      parentId: "e",
      timestamp: new Date(0).toISOString(),
      targetId: preparation.firstKeptEntryId,
      replacement: { content: "entirely different content" },
    });
    expectEditedAnchor = true;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction, JSON.stringify({ result, notifications }));
    expectEditedAnchor = false;
    entries.pop();
    append = false;
    entries.push({
      type: "context_edit",
      id: "e3",
      parentId: "e",
      timestamp: new Date(0).toISOString(),
      targetId: preparation.firstKeptEntryId,
      replacement: { content: "old answer" },
    });
    calls.length = 0;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "none",
      "ambiguous retained boundary uses native",
    );
    entries.pop();
    projectionEntries = entries.slice(0, 3);
    calls.length = 0;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "none",
      "missing retained entry uses native",
    );
    projectionEntries = entries;
    preparation.tokensBefore = model.contextWindow - 36864 + 1;
    calls.length = 0;
    result = await call(
      "session_before_compact",
      event(`-c ${"x".repeat(80000)}`),
      ctx,
    );
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "none",
      "long focus consumes append headroom",
    );
    preparation.tokensBefore = savedTokens;
    calls.length = 0;
    result = await call(
      "session_before_compact",
      event("", undefined, "overflow"),
      ctx,
    );
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "none",
      "overflow bypasses cached summary",
    );
    calls.length = 0;
    const splitEvent = event("-nc");
    splitEvent.preparation = {
      ...preparation,
      isSplitTurn: true,
      turnPrefixMessages: [
        { role: "user", content: "split prefix", timestamp: 5 },
      ],
    };
    result = await call("session_before_compact", splitEvent, ctx);
    assert.ok(result?.compaction);
    assert.equal(calls.length, 2, "split compaction makes two registry calls");
    assert.equal(result.compaction.usage.cost.total, 0.2);
    assert.equal(result.compaction.usage.cost.totalFromProvider, true);
    const codexCtx = {
      ...ctx,
      model: {
        ...model,
        provider: "openai-codex",
        api: "openai-codex-responses",
      },
    };
    calls.length = 0;
    assert.equal(
      await call("session_before_compact", event(""), codexCtx),
      undefined,
      "default /compact on native Codex defers to pi-codex-native",
    );
    assert.equal(
      await call("session_before_compact", event("-codex"), codexCtx),
      undefined,
      "/compact -codex on native Codex defers to pi-codex-native",
    );
    assert.equal(
      calls.length,
      0,
      "default and -codex remain owned by pi-codex-native",
    );
    const codexConflict = await call(
      "session_before_compact",
      event("-codex -c"),
      codexCtx,
    );
    assert.deepEqual(
      codexConflict,
      { cancel: true },
      "-codex combined with -c is cancelled",
    );
    const codexManualNc = await call(
      "session_before_compact",
      event("-nc"),
      codexCtx,
    );
    assert.ok(
      codexManualNc?.compaction,
      "manual /compact -nc on native Codex runs local compaction",
    );
    assert.equal(calls.length, 1);
    const codexManualC = await call(
      "session_before_compact",
      event("-c"),
      codexCtx,
    );
    assert.ok(
      codexManualC?.compaction,
      "manual /compact -c on native Codex runs local compaction",
    );
    const nonCodexFlag = await call(
      "session_before_compact",
      event("-codex"),
      ctx,
    );
    assert.deepEqual(
      nonCodexFlag,
      { cancel: true },
      "-codex is rejected on non-Codex models",
    );
    // P1-1 regression: opaque Codex server checkpoint without readable summary must NOT
    // be overwritten by /compact -nc or by /compact -c falling back to local native compaction.
    const opaqueCodexEntries = [
      ...entries,
      {
        type: "compaction",
        id: "cmp_opaque",
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date(0).toISOString(),
        firstKeptEntryId: "v",
        summary: "[OpenAI native compaction checkpoint]",
        tokensBefore: 1000,
        details: {
          strategy: "openai-responses-compaction-v2",
          provider: "openai-codex",
          api: "openai-codex-responses",
          model: model.id,
          baseUrl: "https://chatgpt.com/backend-api",
          createdAt: new Date(0).toISOString(),
          compactedWindow: [{ type: "compaction", encrypted_content: "opaque" }],
        },
      },
    ];
    for (const targetCtx of [codexCtx, ctx]) {
      for (const flag of ["-nc", "-c"]) {
        const opaqueEvent = {
          ...event(flag),
          branchEntries: opaqueCodexEntries,
        };
        const blocked = await call(
          "session_before_compact",
          opaqueEvent,
          targetCtx,
        );
        assert.deepEqual(
          blocked,
          { cancel: true },
          `${flag} on ${targetCtx.model.provider} must cancel instead of overwriting opaque Codex server checkpoint`,
        );
      }
    }
    await call("agent_start", {}, ctx);
    await call("agent_settled", {}, ctx);
    await call("session_shutdown", { reason: "quit" }, ctx);
    const snapshotDir = join(temp, "context-manager");
    const [snapshotName] = readdirSync(snapshotDir);
    const snapshotPath = join(snapshotDir, snapshotName);
    const savedSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.deepEqual(savedSnapshot.payload, payload);
    assert.equal(savedSnapshot.headers, undefined);
    if (process.platform !== "win32")
      assert.equal(
        statSync(snapshotPath).mode & 0o077,
        0,
        "snapshot has no group or world permissions",
      );
    await call("session_start", { reason: "resume" }, ctx);
    calls.length = 0;
    append = true;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "short",
      "same-session resume replays persisted payload",
    );
    await call("session_shutdown", { reason: "quit" }, ctx);
    append = false;
    for (const [label, other, request] of [
      ["same ID in another session file", {
        ...ctx, sessionManager: { ...ctx.sessionManager, getSessionFile: () => join(temp, "other.jsonl") },
      }, event("-c")],
      ["same model on another endpoint", {
        ...ctx, model: { ...model, baseUrl: "https://other.invalid" },
      }, event("-c")],
      ["sibling with identical projected text", ctx, {
        ...event("-c"),
        branchEntries: [...entries.slice(0, -1), { ...entries.at(-1), id: "sibling" }],
      }],
    ]) {
      await call("session_start", { reason: "resume" }, other);
      calls.length = 0;
      assert.ok((await call("session_before_compact", request, other))?.compaction);
      assert.equal(calls[0].options.cacheRetention, "none", label);
      await call("session_shutdown", { reason: "quit" }, other);
    }
    const ephemeral = {
      ...ctx,
      sessionManager: { ...ctx.sessionManager, getSessionFile: () => undefined },
    };
    await call("session_start", { reason: "new" }, ephemeral);
    await call("before_provider_request", { payload: initialPayload }, ephemeral);
    await call("after_provider_response", { status: 200 }, ephemeral);
    await call("session_shutdown", { reason: "quit" }, ephemeral);
    assert.deepEqual(readdirSync(snapshotDir), [snapshotName]);
    assert.deepEqual(JSON.parse(readFileSync(snapshotPath, "utf8")), savedSnapshot);
    // Missing-directory Fork uses resume; neither path may inherit the parent's snapshot.
    for (const reason of ["fork", "resume"]) {
      const forkCtx = {
        ...ctx,
        sessionManager: {
          ...ctx.sessionManager,
          getSessionId: () => `child-${reason}`,
        },
      };
      await call(
        "session_start",
        { reason, previousSessionFile: "parent.jsonl" },
        forkCtx,
      );
      calls.length = 0;
      result = await call("session_before_compact", event("-c"), forkCtx);
      assert.ok(result?.compaction);
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].options.cacheRetention,
        "none",
        `${reason} cannot replay parent snapshot`,
      );
      await call("session_shutdown", { reason: "quit" }, forkCtx);
    }
    loaded.runtime.getCommands = () => [...extensionCommands].reverse();
    await start();
    assert.match(
      extensionErrors.pop()?.error ?? "",
      /snapshot replay is disabled/,
    );
    await call("before_provider_request", { payload: initialPayload }, ctx);
    await call("after_provider_response", { status: 200, headers: {} }, ctx);
    await call("agent_settled", {}, ctx);
    assert.deepEqual(
      JSON.parse(readFileSync(snapshotPath, "utf8")),
      savedSnapshot,
    );
    calls.length = 0;
    result = await call("session_before_compact", event("-c"), ctx);
    assert.ok(result?.compaction);
    assert.equal(
      calls[0].options.cacheRetention,
      "none",
      "misordered sessions cannot replay",
    );
    loaded.runtime.getCommands = () => extensionCommands;
    assert.equal(savedSnapshot.version, 3);
    for (const version of [undefined, 1, 2]) {
      writeFileSync(
        snapshotPath,
        JSON.stringify({ ...savedSnapshot, version }),
      );
      await call("session_start", { reason: "resume" }, ctx);
      calls.length = 0;
      result = await call("session_before_compact", event("-c"), ctx);
      assert.ok(result?.compaction);
      assert.equal(
        calls[0].options.cacheRetention,
        "none",
        "legacy snapshot is ignored",
      );
    }

    // ── Incremental context folding & recall integration ──
    const tools = compactCache.tools;
    const commands = compactCache.commands;
    assert.ok(tools.has("context_status"), "context_status tool registered");
    assert.ok(tools.has("fold_context"), "fold_context tool registered");
    assert.ok(tools.has("recall_context"), "recall_context tool registered");
    assert.ok(commands.has("fold"), "/fold command registered");

    const foldBranch = [];
    let seq = 0;
    const pushEntry = (e) => {
      const id = e.id ?? `e${++seq}`;
      const parentId = foldBranch.length
        ? foldBranch[foldBranch.length - 1].id
        : null;
      const full = {
        timestamp: new Date(seq * 1000).toISOString(),
        parentId,
        ...e,
        id,
      };
      foldBranch.push(full);
      return full;
    };
    const pushTurn = (uText, aText, toolCalls = []) => {
      const u = pushEntry({
        type: "message",
        message: { role: "user", content: uText, timestamp: seq },
      });
      for (const tc of toolCalls) {
        const callId = `tc_${++seq}`;
        pushEntry({
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: callId,
                name: tc.name,
                arguments: tc.arguments,
              },
            ],
            usage,
            stopReason: "toolUse",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: seq,
          },
        });
        pushEntry({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: callId,
            toolName: tc.name,
            content: [{ type: "text", text: tc.result }],
            isError: false,
            timestamp: seq,
          },
        });
      }
      const a = pushEntry({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: aText }],
          usage,
          stopReason: "stop",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: seq,
        },
      });
      return { startId: u.id, endId: a.id };
    };

    // Create 6 complete turns: oldest 3 are foldable (latest 3 protected).
    // t1 has file ops and a long tool argument tail with emoji for recall/search/fileOps tests.
    const longArgTail = `${"x".repeat(260)}😀unique-tail`;
    const t1 = pushTurn(
      "investigate bug alpha in detail",
      "found root cause alpha after inspecting logs and code",
      [
        {
          name: "read",
          arguments: { path: "sample.txt" },
          result: "file content ".repeat(120),
        },
        {
          name: "read",
          arguments: { path: "both.ts" },
          result: "original both.ts ".repeat(40),
        },
        {
          name: "edit",
          arguments: { path: "both.ts", text: longArgTail },
          result: "edited both.ts successfully",
        },
        {
          name: "write",
          arguments: {
            path: "created.ts",
            content: "export const ok = true;\n",
          },
          result: "wrote created.ts",
        },
      ],
    );
    const t2 = pushTurn(
      "fix bug alpha",
      "patched alpha and tests pass ".repeat(40),
    );
    const tShort = pushTurn("hi", "hello");
    pushTurn("turn 4", "reply 4");
    pushTurn("turn 5", "reply 5");
    pushTurn("turn 6", "reply 6");

    const foldCtx = {
      ...ctx,
      getContextUsage: () => ({
        tokens: 120000,
        contextWindow: 262144,
        percent: 45.8,
      }),
      sessionManager: {
        getSessionId: () => "fold-session",
        getLeafId: () => foldBranch.at(-1).id,
        getSessionFile: () => undefined,
        getBranch: () => foldBranch,
        buildSessionProjection: () => buildSessionProjection(foldBranch),
      },
    };
    await call("session_start", { reason: "startup" }, foldCtx);

    const statusRes = await tools
      .get("context_status")
      .definition.execute("cs1", {}, undefined, undefined, foldCtx);
    const status = JSON.parse(statusRes.content[0].text);
    assert.equal(status.protectedTurns, 3);
    assert.equal(status.totalCandidates, 3);
    assert.equal(status.offset, 0);
    assert.equal(status.nextOffset, null);
    assert.equal(status.spans.length, 1);
    assert.equal(status.spans[0].startId, t1.startId);
    assert.equal(status.spans[0].endId, tShort.endId);
    assert.equal(status.candidates[0].group, 1);
    assert.equal(status.candidates[0].toolCalls, 4);
    assert.equal(status.candidates[0].startId, t1.startId);
    assert.match(
      status.candidates[0].replyExcerpt,
      /found root cause alpha/,
      "context_status includes replyExcerpt for turn alignment",
    );
    assert.equal(status.candidates[1].endId, t2.endId);

    // P2-4 pagination check
    const pagedStatusRes = await tools
      .get("context_status")
      .definition.execute(
        "cs_page",
        { offset: 1, limit: 1 },
        undefined,
        undefined,
        foldCtx,
      );
    const pagedStatus = JSON.parse(pagedStatusRes.content[0].text);
    assert.equal(pagedStatus.offset, 1);
    assert.equal(pagedStatus.nextOffset, 2);
    assert.equal(pagedStatus.truncated, true);
    assert.equal(pagedStatus.candidates.length, 1);
    assert.equal(pagedStatus.candidates[0].startId, t2.startId);

    // Net-savings gate:
    // 1) Folding a tiny Q&A turn (whether body is short or long) is rejected.
    for (const body of ["tiny note", "detailed note ".repeat(200)]) {
      const noGain = await tools
        .get("fold_context")
        .definition.execute(
          "fc_short",
          {
            startId: tShort.startId,
            endId: tShort.endId,
            name: "tiny-turn",
            core: "short greeting",
            body,
          },
          undefined,
          undefined,
          foldCtx,
        );
      assert.equal(
        noGain.isError,
        true,
        "short turn without net savings must be rejected",
      );
      assert.match(noGain.content[0].text, /would not reduce context/);
    }
    // 2) Marginal boundary case: even if enqueue rough-estimate passes by a thin margin,
    //    turn_end compares exact projected chars (with real assistant+toolResult envelopes)
    //    and refuses to commit whenever actual net savings <= 0.
    {
      const edgeBranch = [];
      let es = 0;
      const ePush = (entry) => {
        const id = entry.id ?? `m${++es}`;
        const parentId = edgeBranch.length
          ? edgeBranch[edgeBranch.length - 1].id
          : null;
        const full = {
          timestamp: new Date(es * 1000).toISOString(),
          parentId,
          ...entry,
          id,
        };
        edgeBranch.push(full);
        return full;
      };
      const eTurn = (uText, aText) => {
        const u = ePush({
          type: "message",
          message: { role: "user", content: uText, timestamp: es },
        });
        const a = ePush({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: aText }],
            usage,
            stopReason: "stop",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: es,
          },
        });
        return { startId: u.id, endId: a.id };
      };
      // Build an old turn just large enough to pass enqueue estimate (~1100 chars),
      // then invoke turn_end with an assistant message that carries extra prose so real
      // projected chars after folding would exceed before chars.
      const edgeTurn = eTurn("u".repeat(950), "ok");
      eTurn("p1", "r1");
      eTurn("p2", "r2");
      eTurn("p3", "r3");
      eTurn("p4", "r4");
      const edgeCtx = {
        ...foldCtx,
        sessionManager: {
          getSessionId: () => "edge-session",
          getBranch: () => edgeBranch,
          buildSessionProjection: () => buildSessionProjection(edgeBranch),
        },
      };
      const edgeRes = await tools
        .get("fold_context")
        .definition.execute(
          "fc_edge",
          {
            startId: edgeTurn.startId,
            endId: edgeTurn.endId,
            name: "example",
            core: "Resolved.",
            body: "notes",
          },
          undefined,
          undefined,
          edgeCtx,
        );
      assert.ok(
        !edgeRes.isError,
        "marginal turn passes enqueue rough estimate so turn_end gate is exercised",
      );
      const edgeAssistant = ePush({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Extra assistant commentary ".repeat(30) },
            {
              type: "toolCall",
              id: "fc_edge",
              name: "fold_context",
              arguments: {
                startId: edgeTurn.startId,
                endId: edgeTurn.endId,
                name: "example",
                core: "Resolved.",
                body: "notes",
              },
            },
          ],
          usage,
          stopReason: "toolUse",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: es,
        },
      });
      const edgeCommit = await call(
        "turn_end",
        {
          type: "turn_end",
          turnIndex: 6,
          message: edgeAssistant.message,
          toolResults: [
            {
              role: "toolResult",
              toolCallId: "fc_edge",
              toolName: "fold_context",
              content: edgeRes.content,
              isError: false,
              timestamp: es,
            },
          ],
          messageEntryId: edgeAssistant.id,
          toolResultEntryIds: [],
          entries: [],
          continue: false,
          outcome: "completed",
        },
        edgeCtx,
      );
      assert.equal(
        edgeCommit,
        undefined,
        "turn_end must not commit when actual projected chars do not shrink",
      );

      // Mixed work turn: an unrelated large toolCall on the same assistant turn must not
      // count as fold overhead and block an otherwise net-saving fold.
      ePush({
        type: "message",
        message: { role: "user", content: "work and fold", timestamp: es },
      });
      const mixedRes = await tools
        .get("fold_context")
        .definition.execute(
          "fc_mixed",
          {
            startId: edgeTurn.startId,
            endId: edgeTurn.endId,
            name: "mixed-turn",
            core: "Resolved.",
          },
          undefined,
          undefined,
          edgeCtx,
        );
      assert.ok(!mixedRes.isError);
      const mixedAssistant = ePush({
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "unrelated_write",
              name: "write",
              arguments: { path: "big.ts", content: "w".repeat(4000) },
            },
            {
              type: "toolCall",
              id: "fc_mixed",
              name: "fold_context",
              arguments: {
                startId: edgeTurn.startId,
                endId: edgeTurn.endId,
                name: "mixed-turn",
                core: "Resolved.",
              },
            },
          ],
          usage,
          stopReason: "toolUse",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: es,
        },
      });
      const mixedCommit = await call(
        "turn_end",
        {
          type: "turn_end",
          turnIndex: 7,
          message: mixedAssistant.message,
          toolResults: [
            {
              role: "toolResult",
              toolCallId: "fc_mixed",
              toolName: "fold_context",
              content: mixedRes.content,
              isError: false,
              timestamp: es,
            },
          ],
          messageEntryId: mixedAssistant.id,
          toolResultEntryIds: [],
          entries: [],
          continue: false,
          outcome: "completed",
        },
        edgeCtx,
      );
      assert.ok(
        mixedCommit?.entries?.length > 0,
        "unrelated toolCall on the same assistant turn does not block net-saving fold",
      );
      // Verify core-only fold (no body) records bodyTargetId and remains eligible for re-folding once aged out.
      for (const draft of mixedCommit.entries) ePush(draft);
      ePush({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "unrelated_write",
          toolName: "write",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: es,
        },
      });
      ePush({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "fc_mixed",
          toolName: "fold_context",
          content: mixedRes.content,
          isError: false,
          timestamp: es,
        },
      });
      ePush({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          usage,
          stopReason: "stop",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: es,
        },
      });
      eTurn("after 1", "r after 1");
      eTurn("after 2", "r after 2");
      eTurn("after 3", "r after 3");
      const agedStatusRes = await tools
        .get("context_status")
        .definition.execute("cs_aged", {}, undefined, undefined, edgeCtx);
      const agedStatus = JSON.parse(agedStatusRes.content[0].text);
      assert.ok(
        agedStatus.candidates.some((c) => c.excerpt === "work and fold"),
        "core-only fold turn with shortened arguments.core remains eligible for re-folding after aging out",
      );
    }

    // Queue fold for t1..t2.
    const foldCallId = "fc_1";
    const foldRes = await tools.get("fold_context").definition.execute(
      foldCallId,
      {
        startId: t1.startId,
        endId: t2.endId,
        name: "bug-alpha.md",
        core: "Investigated and fixed bug alpha; tests pass.",
        body: "Detailed notes: root cause was X in src/alpha.ts; verified with unit tests.",
      },
      undefined,
      undefined,
      foldCtx,
    );
    assert.ok(!foldRes.isError, foldRes.content[0].text);
    assert.match(foldRes.content[0].text, /synopsis\/bug-alpha/);

    // Persist the assistant message calling fold_context and test boundary draft merging:
    // 1) If an earlier turn_end handler deleted this assistant message (replacement: null),
    //    context-manager must NOT resurrect it!
    const foldAssistantEntry = pushEntry({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Folding old alpha investigation." },
          {
            type: "toolCall",
            id: foldCallId,
            name: "fold_context",
            arguments: {
              startId: t1.startId,
              endId: t2.endId,
              name: "bug-alpha.md",
              core: "Investigated and fixed bug alpha; tests pass.",
              body: "Detailed notes: root cause was X in src/alpha.ts; verified with unit tests.",
            },
          },
        ],
        usage,
        stopReason: "toolUse",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: seq,
      },
    });
    const nullDraftCheck = await call(
      "turn_end",
      {
        type: "turn_end",
        turnIndex: 8,
        message: foldAssistantEntry.message,
        toolResults: [
          {
            role: "toolResult",
            toolCallId: foldCallId,
            toolName: "fold_context",
            content: foldRes.content,
            isError: false,
          },
        ],
        messageEntryId: foldAssistantEntry.id,
        toolResultEntryIds: [],
        entries: [
          {
            type: "context_edit",
            targetId: foldAssistantEntry.id,
            replacement: null,
          },
        ],
        continue: false,
        outcome: "completed",
      },
      foldCtx,
    );
    const nullTestBranch = [...foldBranch];
    let tmpSeq = seq + 1000;
    for (const d of nullDraftCheck.entries) {
      nullTestBranch.push({
        timestamp: new Date(0).toISOString(),
        parentId: nullTestBranch.at(-1)?.id ?? null,
        ...d,
        id: `tmp_${++tmpSeq}`,
      });
    }
    const nullProjected = buildSessionProjection(nullTestBranch);
    assert.deepEqual(
      nullProjected.entries.find(
        (e) => e.sourceEntry.id === foldAssistantEntry.id,
      )?.messages,
      [],
      "prior replacement: null on assistant entry is preserved",
    );

    // 2) Re-queue and test multiple prior drafts on the same target: the LAST draft wins,
    //    preserving its edit to unrelated blocks while shortening only fold_context's body.
    const foldRes2 = await tools.get("fold_context").definition.execute(
      foldCallId,
      {
        startId: t1.startId,
        endId: t2.endId,
        name: "bug-alpha.md",
        core: "Investigated and fixed bug alpha; tests pass.",
        body: "Detailed notes: root cause was X in src/alpha.ts; verified with unit tests.",
      },
      undefined,
      undefined,
      foldCtx,
    );
    assert.ok(!foldRes2.isError);
    const turnEndRes = await call(
      "turn_end",
      {
        type: "turn_end",
        turnIndex: 8,
        message: foldAssistantEntry.message,
        toolResults: [
          {
            role: "toolResult",
            toolCallId: foldCallId,
            toolName: "fold_context",
            content: foldRes2.content,
            isError: false,
          },
        ],
        messageEntryId: foldAssistantEntry.id,
        toolResultEntryIds: [],
        entries: [
          {
            type: "context_edit",
            targetId: foldAssistantEntry.id,
            replacement: {
              content: [{ type: "text", text: "stale first draft" }],
            },
          },
          {
            type: "context_edit",
            targetId: foldAssistantEntry.id,
            replacement: {
              content: [
                { type: "text", text: "kept from last draft" },
                foldAssistantEntry.message.content[1],
              ],
            },
          },
        ],
        continue: false,
        outcome: "completed",
      },
      foldCtx,
    );
    assert.ok(
      turnEndRes?.entries?.length > 0,
      "turn_end emits fold boundary drafts",
    );
    for (const draft of turnEndRes.entries) pushEntry(draft);

    // Projection now shows disclosure (with modified files) instead of raw t1..t2, keeps last draft's text, and shortens arguments.core & arguments.body!
    const projectedAfterFold = buildSessionProjection(foldBranch);
    const projJson = JSON.stringify(projectedAfterFold.messages);
    assert.match(projJson, /\[Folded context: synopsis\/bug-alpha/);
    assert.match(projJson, /Modified: both\.ts, created\.ts/);
    assert.doesNotMatch(projJson, /edited both\.ts successfully/);
    assert.match(projJson, /kept from last draft/);
    assert.doesNotMatch(projJson, /stale first draft/);
    assert.match(projJson, /\[inline in synopsis\/bug-alpha\]/);
    assert.match(projJson, /\[saved to synopsis\/bug-alpha\]/);
    assert.doesNotMatch(projJson, /root cause was X in src\/alpha\.ts/);

    // Recall modes: list, read body, full untrimmed tool args search & paginated dump (with emoji).
    const recallTool = tools.get("recall_context").definition;
    const listRes = await recallTool.execute(
      "r1",
      {},
      undefined,
      undefined,
      foldCtx,
    );
    assert.match(listRes.content[0].text, /synopsis\/bug-alpha/);
    const bodyRes = await recallTool.execute(
      "r2",
      { name: "bug-alpha" },
      undefined,
      undefined,
      foldCtx,
    );
    assert.match(bodyRes.content[0].text, /root cause was X in src\/alpha\.ts/);
    assert.match(bodyRes.content[0].text, /Read files:\nsample\.txt/);
    assert.match(
      bodyRes.content[0].text,
      /Modified files:\nboth\.ts\ncreated\.ts/,
    );
    const searchTail = await recallTool.execute(
      "r3",
      { query: "unique-tail" },
      undefined,
      undefined,
      foldCtx,
    );
    assert.match(
      searchTail.content[0].text,
      /😀unique-tail/,
      "full tool arguments are searchable without 240-char truncation",
    );
    const rawDump = await recallTool.execute(
      "r4",
      { name: "bug-alpha", query: "" },
      undefined,
      undefined,
      foldCtx,
    );
    assert.match(rawDump.content[0].text, /😀unique-tail/);
    const searchRes = await recallTool.execute(
      "r5",
      { query: "found root cause alpha" },
      undefined,
      undefined,
      foldCtx,
    );
    assert.match(searchRes.content[0].text, /found root cause alpha/);
    // P2-D regression: exact entryId lookup must return only that entry even if another entry mentions the ID.
    const refBranch = [
      ...foldBranch,
      {
        type: "message",
        id: "ref_mention",
        parentId: foldBranch.at(-1)?.id ?? null,
        timestamp: new Date(0).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "rc_prev",
          toolName: "recall_context",
          content: [{ type: "text", text: `Previously saw [entry=${t1.startId}]` }],
          isError: false,
          timestamp: 0,
        },
      },
    ];
    const refCtx = {
      ...foldCtx,
      sessionManager: {
        ...foldCtx.sessionManager,
        getBranch: () => refBranch,
      },
    };
    const exactIdRes = await recallTool.execute(
      "r_exact_id",
      { query: t1.startId },
      undefined,
      undefined,
      refCtx,
    );
    assert.match(exactIdRes.content[0].text, new RegExp(`\\[entry=${t1.startId} `));
    assert.doesNotMatch(
      exactIdRes.content[0].text,
      /ref_mention/,
      "exact entryId lookup must not include other entries mentioning that ID",
    );
    // Keyword search skips prior recall_context toolResult noise and emits a match-count header for multi-hit results.
    const noiseSearch = await recallTool.execute(
      "r_skip_noise",
      { query: "Previously saw" },
      undefined,
      undefined,
      refCtx,
    );
    assert.match(
      noiseSearch.content[0].text,
      /^\[No matching entries found\.\]/,
      "keyword search skips prior recall_context toolResult outputs",
    );
    const multiHit = await recallTool.execute(
      "r_multi_hit",
      { query: "alpha" },
      undefined,
      undefined,
      foldCtx,
    );
    assert.match(
      multiHit.content[0].text,
      /^\[Matched \d+ entries \(oldest to newest\)\]\n\n/,
      "multi-hit keyword search includes match count header",
    );

    // File ops preservation across full compaction (both native and append) even though
    // read/edit/write only existed inside the folded span!
    const foldPrep = prepareCompaction(foldBranch, {
      enabled: true,
      reserveTokens: 16384,
      keepRecentTokens: 1,
    });
    assert.ok(foldPrep);
    assert.equal(
      foldPrep.fileOps.read.has("sample.txt"),
      false,
      "Pi projection alone misses folded fileOps",
    );
    calls.length = 0;
    append = false;
    const nativeAfterFold = await call(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: foldPrep,
        branchEntries: foldBranch,
        customInstructions: "-nc",
        signal: new AbortController().signal,
        reason: "manual",
        willRetry: false,
      },
      foldCtx,
    );
    assert.ok(nativeAfterFold?.compaction);
    assert.match(
      JSON.stringify(calls[0]?.context?.messages ?? []),
      /Preserve these folded context synopses \(synopsis\/bug-alpha\)/,
      "native compaction passes explicit folded synopsis names as recall pointers",
    );
    assert.deepEqual(nativeAfterFold.compaction.details.readFiles, [
      "sample.txt",
    ]);
    assert.deepEqual(nativeAfterFold.compaction.details.modifiedFiles, [
      "both.ts",
      "created.ts",
    ]);
    assert.match(
      nativeAfterFold.compaction.summary,
      /<read-files>\nsample\.txt\n<\/read-files>/,
    );
    assert.match(
      nativeAfterFold.compaction.summary,
      /<modified-files>\nboth\.ts\ncreated\.ts\n<\/modified-files>/,
    );

    // Also verify append compaction preserves folded fileOps (and legacy compact-cache.fold without `files` falls back cleanly).
    const legacyBranch = foldBranch.map((e) =>
      e.type === "custom" && e.customType === "context-manager.fold"
        ? {
            ...e,
            customType: "compact-cache.fold",
            data: { ...e.data, files: undefined },
          }
        : e,
    );
    const legacyCtx = {
      ...foldCtx,
      sessionManager: {
        ...foldCtx.sessionManager,
        getBranch: () => legacyBranch,
        buildSessionProjection: () => buildSessionProjection(legacyBranch),
      },
    };
    await call(
      "before_provider_headers",
      { headers: { "x-mock": "safe" } },
      legacyCtx,
    );
    await call("before_provider_request", { payload }, legacyCtx);
    await call(
      "after_provider_response",
      { status: 200, headers: {} },
      legacyCtx,
    );
    calls.length = 0;
    append = true;
    const appendAfterFold = await call(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: foldPrep,
        branchEntries: legacyBranch,
        customInstructions: "-c",
        signal: new AbortController().signal,
        reason: "manual",
        willRetry: false,
      },
      legacyCtx,
    );
    append = false;
    assert.ok(appendAfterFold?.compaction);
    assert.deepEqual(appendAfterFold.compaction.details.readFiles, [
      "sample.txt",
    ]);
    assert.deepEqual(appendAfterFold.compaction.details.modifiedFiles, [
      "both.ts",
      "created.ts",
    ]);

    // P2-6 regression: recalling a legacy synopsis without `files` still recovers touched files.
    const legacyRecallRes = await recallTool.execute(
      "r_legacy_files",
      { name: "bug-alpha" },
      undefined,
      undefined,
      legacyCtx,
    );
    assert.match(legacyRecallRes.content[0].text, /Read files:\nsample\.txt/);
    assert.match(
      legacyRecallRes.content[0].text,
      /Modified files:\nboth\.ts\ncreated\.ts/,
    );

    // Duplicate synopsis name is rejected.
    const dupRes = await tools
      .get("fold_context")
      .definition.execute(
        "fc_dup",
        {
          startId: t1.startId,
          endId: t1.endId,
          name: "bug-alpha",
          core: "x",
          body: "y",
        },
        undefined,
        undefined,
        foldCtx,
      );
    assert.equal(dupRes.isError, true);

    // Native Codex now supports context folding & /fold alongside recall_context.
    {
      const codexFoldModel = {
        ...model,
        provider: "openai-codex",
        api: "openai-codex-responses",
        id: "gpt-5.4",
      };
      const codexNotifications = [];
      const codexFoldCtx = {
        ...foldCtx,
        model: codexFoldModel,
        isIdle: () => true,
        ui: {
          notify: (...args) => codexNotifications.push(args),
          setWidget() {},
          setStatus() {},
        },
      };
      const codexStatusRes = await tools
        .get("context_status")
        .definition.execute("cs_codex", {}, undefined, undefined, codexFoldCtx);
      assert.ok(!codexStatusRes.isError);
      const codexStatus = JSON.parse(codexStatusRes.content[0].text);
      assert.equal(codexStatus.foldingSupported, true);
      assert.equal(
        codexStatus.completedFolds,
        1,
        "existing synopses remain visible on native Codex",
      );

      const codexRecallRes = await tools
        .get("recall_context")
        .definition.execute(
          "rc_codex",
          { name: "bug-alpha" },
          undefined,
          undefined,
          codexFoldCtx,
        );
      assert.ok(!codexRecallRes.isError);
      assert.match(codexRecallRes.content[0].text, /root cause was X/);
    }

    await call("session_shutdown", { reason: "quit" }, foldCtx);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousRetention === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = previousRetention;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("T2: branch-local evidence, nested management noise, image and copy resolution", async () => {
  const { registerRecall, paginateText } = await import("../recall.ts");
  const { buildSessionProjection } = await import(
    hostModuleURL("core/session-manager.js")
  );
  let tool;
  registerRecall({
    registerTool: (definition) => {
      tool = definition;
    },
  });
  const branch = [];
  const add = (id, message) =>
    branch.push({
      type: "message",
      id,
      timestamp: new Date(0).toISOString(),
      parentId: branch.at(-1)?.id ?? null,
      message,
    });
  const run = (params, input = ["text", "image"]) =>
    tool.execute("test", params, undefined, undefined, {
      model: { input },
      sessionManager: {
        getBranch: () => branch,
        buildSessionProjection: () => buildSessionProjection(branch),
      },
    });
  const text = async (params) => (await run(params)).content[0].text;
  const image = {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  add("first", { role: "user", content: "old needle" });
  add("mixed", {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "private-only" },
      { type: "text", text: "visible sibling" },
      {
        type: "toolCall",
        name: "recall_context",
        arguments: { query: "noise-only" },
      },
      {
        type: "toolCall",
        name: "parallel",
        arguments: {
          tool_uses: [
            {
              recipient_name: "functions.fold_context",
              parameters: { core: "noise-only" },
            },
            {
              recipient_name: "functions.read",
              parameters: { path: "keep.ts" },
            },
          ],
        },
      },
    ],
  });
  add("pic", {
    role: "toolResult",
    toolName: "read",
    details: { extra: "private-only" },
    content: [{ type: "text", text: "a😀𠀀needle" }, image],
  });
  add("next", {
    role: "assistant",
    content: [{ type: "text", text: "after hit" }],
  });
  add("fix", { role: "user", content: "revision" });
  for (const query of ["private-only", "noise-only"]) {
    assert.match(await text({ query }), /^\[No matching entries found\.\]/);
  }
  assert.match(await text({ query: "visible sibling" }), /keep.ts/);
  assert.doesNotMatch(await text({ query: "keep.ts" }), /noise-only/);
  assert.match(
    await text({
      query: "needle",
      reverse: true,
      maxHits: 1,
      before: 1,
      after: 1,
      revisions: true,
    }),
    /^((?!old needle)[\s\S])*visible sibling[\s\S]*𠀀needle[\s\S]*after hit[\s\S]*revision/,
  );
  assert.doesNotMatch(
    await text({ query: "needle", role: "toolResult", tool: "read" }),
    /old needle/,
  );
  assert.match(
    paginateText("😀".repeat(100000) + "𠀀a", 100000, 2),
    /^😀𠀀\n\n.*cursor=100002/,
  );
  assert.match(
    await text({ sources: [{ entryId: "pic", block: 0, start: 2, end: 3 }] }),
    /\n😀𠀀$/,
  );
  assert.match(
    await text({ sources: [{ entryId: "pic", start: 2, end: 3 }] }),
    /specify block \(zero-based\)/,
  );
  assert.equal(
    await text({ sources: [{ entryId: "first", start: 1, end: 2 }] }),
    await text({ sources: [{ entryId: "first", block: 0, start: 1, end: 2 }] }),
  );
  const full = await text({ sources: ["first", "pic"] });
  let joined = "";
  for (let cursor = 1; cursor <= [...full].length; cursor += 3) {
    const page = await text({ sources: ["first", "pic"], cursor, limit: 3 });
    joined += page.split("\n\n[showing chars")[0];
  }
  assert.equal(joined, full);
  assert.ok((await run({ sources: ["pic"], query: "needle" })).isError);
  assert.match(
    await text({ sources: ["mixed"], view: "timeline" }),
    /revision/,
  );
  assert.match(
    await text({ sources: [{ entryId: "mixed", block: 0 }] }),
    /missing/,
  );
  assert.match(
    await text({ sources: [{ entryId: "pic", block: 9 }], view: "image" }),
    /missing/,
  );
  const params = { sources: [{ entryId: "pic", block: 1 }], view: "image" };
  const original = await run(params);
  assert.deepEqual(original.content[1], image);
  assert.ok(!JSON.stringify(original.details).includes(image.data));
  const [address] = original.details.sources;
  assert.ok(address.fingerprint && address.projectionFingerprint);
  assert.match((await run(params, ["text"])).content[0].text, /unsupported/);
  branch.push({
    type: "context_edit",
    id: "edit",
    targetId: "pic",
    parentId: "fix",
    replacement: "preview",
  });
  assert.match(
    await text({ sources: [address], view: "image" }),
    /projection.*mismatch/,
  );
  const copy = await run(params);
  assert.deepEqual(copy.content[1], image);
  add("copy", { role: "toolResult", toolName: "recall_context", ...copy });
  const again = await run({ sources: ["copy"], view: "image" });
  assert.deepEqual(again.content[1], image);
  assert.deepEqual(again.details.sources, copy.details.sources);
  add("textcopy", {
    role: "toolResult",
    toolName: "recall_context",
    ...(await run({ query: "needle" })),
  });
  assert.doesNotMatch(await text({ query: "needle" }), /textcopy/);
  branch[2].message.content[1] = { ...image, truncated: true };
  assert.match(await text(params), /truncated/);
  branch[2].message.content[1] = { ...image, data: "AAAA" };
  assert.match(
    await text({ sources: ["copy"], view: "image" }),
    /fingerprint.*mismatch/,
  );
  add("opaque", {
    role: "assistant",
    content: [
      { type: "text", text: "survivor" },
      {
        type: "toolCall",
        name: "codemode",
        id: "outer",
        arguments: { code: "tools.recall_context({query:'opaque-copy'})" },
      },
    ],
  });
  add("outerresult", {
    role: "toolResult",
    toolName: "codemode",
    toolCallId: "outer",
    nestedCalls: {
      complete: true,
      calls: [{ name: "recall_context", status: "ok" }],
    },
    content: [{ type: "text", text: "opaque-copy" }],
  });
  assert.match(
    await text({ query: "opaque-copy" }),
    /^\[No matching entries found\.\]/,
  );
  assert.match(await text({ query: "survivor" }), /survivor/);
  branch.splice(2);
  assert.match(await text(params), /missing/);
  assert.doesNotMatch(await text({ query: "needle" }), /𠀀needle/);
});
