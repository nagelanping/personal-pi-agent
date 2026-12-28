// Run separately: bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/hashline-apply-patch-integration.test.ts
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { ai, host, tui, diff, typebox, hostModuleURL, extensionPaths } from "./pi-test-host.ts";
const {
  loadExtensionFromFactory,
  loadExtensions,
} = await import(hostModuleURL("@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"));
import type {
  AgentSession,
  ExtensionFactory,
  ResourceLoader,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

// Resolve the same host dependencies that Pi's extension loader supplies; no tool execution is mocked.
mock.module("@earendil-works/pi-coding-agent", () => host);
mock.module("@earendil-works/pi-ai", () => ai);
mock.module("@earendil-works/pi-tui", () => tui);
mock.module("typebox", () => typebox);
mock.module("diff", () => diff);
const root = await mkdtemp(join(tmpdir(), "hashline-patch-integration-"));
const previousDir = process.env.PI_HASHLINE_DIR;
process.env.PI_HASHLINE_DIR = join(root, "store");
const { executePatch } = await import("../index.ts");
const { shutdownHashStore } =
  await import("../../../npm/node_modules/pi-hashline-edit-pro/src/hash-store.ts");
const sessions: AgentSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});
afterAll(async () => {
  shutdownHashStore();
  // Finalize Bun SQLite statements before Windows removes the database.
  if (process.platform === "win32") Bun.gc(true);
  if (previousDir === undefined) delete process.env.PI_HASHLINE_DIR;
  else process.env.PI_HASHLINE_DIR = previousDir;
  await rm(root, { recursive: true, force: true });
});

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function harness(
  configure: ExtensionFactory = () => {},
  paths = extensionPaths,
  tools = ["read", "replace", "apply_patch", "undo_last_change", "integration_latch"],
) {
  const cwd = await realpath(await mkdtemp(join(root, "case-")));
  const events = host.createEventBus();
  const extensions = await loadExtensions(
    paths,
    cwd,
    events,
  );
  expect(extensions.errors).toEqual([]);
  extensions.extensions.push(
    await loadExtensionFromFactory(
      configure,
      cwd,
      events,
      extensions.runtime,
      "integration-hooks",
    ),
  );
  const resourceLoader: ResourceLoader = {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "Offline nested tool integration test.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const modelRuntime = await host.ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: join(cwd, "models.json"),
    modelsStorePath: join(cwd, "model-store.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const sessionManager = host.SessionManager.inMemory(cwd);
  const parentId = "integration-patch";
  sessionManager.appendMessage({
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-integration",
    content: [
      {
        type: "toolCall",
        id: parentId,
        name: "apply_patch",
        arguments: { input: "" },
      },
    ],
    stopReason: "toolUse",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const { session } = await host.createAgentSession({
    cwd,
    agentDir: cwd,
    modelRuntime,
    sessionManager,
    resourceLoader,
    settingsManager: host.SettingsManager.inMemory({
      compaction: { enabled: false },
    }),
    tools,
  });
  sessions.push(session);
  await session.bindExtensions({});
  session.setActiveToolsByName(tools);
  const ctx = session.extensionRunner!.createToolContext(parentId, undefined);
  return {
    cwd,
    session,
    ctx,
    parentId,
    put: (path: string, text: string) => writeFile(join(cwd, path), text),
    get: (path: string) => readFile(join(cwd, path), "utf8"),
    patch: (body: string, signal?: AbortSignal) =>
      executePatch(`*** Begin Patch\n${body}\n*** End Patch\n`, ctx, signal),
  };
}

test("real executeTool outcome contains result; patch anchors remain usable by a nested replace", async () => {
  const calls: ToolCallEvent[] = [];
  const h = await harness((pi) => {
    pi.on("tool_call", (event) => {
      calls.push(event);
    });
  });
  await h.put("sample.txt", "before\nkeep\n");
  const read = await h.ctx.executeTool("read", { path: "sample.txt" });
  expect(read.isError).toBe(false);
  expect(read.toolCall.name).toBe("read");
  expect(read.toolCall.id).toStartWith(`${h.parentId}/`);
  expect(read.result.structuredContent).toMatchObject({ kind: "read" });
  expect(read.result.content.length).toBeGreaterThan(0);
  expect("content" in read).toBe(false);
  const result = await h.patch(
    "*** Update File: sample.txt\n@@\n-before\n+after",
  );
  expect(await h.get("sample.txt")).toBe("after\nkeep\n");
  expect(result.details.completed).toEqual([`M ${join(h.cwd, "sample.txt")}`]);
  const text = result.content.map((part) => part.text).join("\n");
  const anchor = /\+([a-z]{5})│after/.exec(text)?.[1];
  expect(anchor).toBeDefined();
  const next = await h.ctx.executeTool("replace", {
    path: "sample.txt",
    remove_from: anchor,
    remove_to: anchor,
    text: "next",
  });
  expect(next.isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("next\nkeep\n");
  expect(calls.filter((event) => event.toolName === "replace")).toHaveLength(1);
  expect(calls.every((event) => event.parentToolCallId === h.parentId)).toBe(
    true,
  );
});

test("literal U+FFFD survives hashline reads before and after a patch, but invalid UTF-8 blocks writes", async () => {
  const h = await harness();
  const path = "unicode.txt";
  const added = await h.patch(`*** Add File: ${path}\n+literal \uFFFD`);
  expect(added.content[0]!.text).toMatch(/\+[a-z]{5}│literal \uFFFD/);
  await h.patch(`*** Update File: ${path}\n@@\n-literal \uFFFD\n+after`);
  expect((await h.ctx.executeTool("undo_last_change", { path })).isError).toBe(false);
  expect(await h.get(path)).toBe("literal \uFFFD\n");

  const invalid = join(h.cwd, "invalid.txt");
  await writeFile(invalid, Buffer.from([0xff]));
  await expect(h.patch(`*** Delete File: ${path}\n*** Delete File: invalid.txt`)).rejects.toThrow(/Invalid UTF-8 in .*invalid\.txt/);
  expect(await h.get(path)).toBe("literal \uFFFD\n");
  expect(await readFile(invalid)).toEqual(Buffer.from([0xff]));
});

test("a large span diff serves the edited row through the active reader without printing unchanged regions", async () => {
  const h = await harness();
  const lines = Array.from({ length: 2500 }, (_, index) => `row ${index}`);
  await h.put("many.txt", lines.join("\n") + "\n");
  const result = await h.patch("*** Update File: many.txt\n@@\n-row 1430\n+important");
  const text = result.content[0]!.text;
  const anchor = /\+([a-z]{5})│important/.exec(text)?.[1];
  expect(anchor).toBeDefined();
  expect(text).not.toContain("row 1400");
  expect(text).toContain("row 1429");
  expect(text).toContain("row 1431");
  expect((await h.ctx.executeTool("replace", {
    remove_from: anchor, remove_to: anchor, text: "again",
  })).isError).toBe(false);
  expect((await h.get("many.txt")).split("\n")[1430]).toBe("again");
});

test("a read-only SDK allowlist excludes patch and undo after model selection", async () => {
  const child = await harness(undefined, extensionPaths, ["read"]);
  await child.session.extensionRunner!.emit({
    type: "model_select",
    source: "set",
    previousModel: child.session.model,
    model: { ...child.session.model!, provider: "openai", api: "openai-responses", id: "gpt-test" },
  });
  expect(child.session.getActiveToolNames()).toEqual(["read"]);
  expect(child.ctx.tools.map((tool) => tool.name)).toEqual(["read"]);
});

test("undo restores the active reader's anchors when a child revisits identical bytes", async () => {
  const parent = await harness();
  const child = await harness();
  const path = join(parent.cwd, "shared.txt");
  const initial = await parent.patch("*** Add File: shared.txt\n+original");
  const first = /\+([a-z]{5})│original/.exec(initial.content[0]!.text)?.[1];
  expect(first).toBeDefined();
  for (const text of ["intermediate", "original"]) {
    await parent.put("shared.txt", `${text}\n`);
    expect((await child.ctx.executeTool("read", { path })).isError).toBe(false);
  }
  const read = await parent.ctx.executeTool("read", { path });
  const current = /([a-z]{5})│original/.exec(JSON.stringify(read.result.content))?.[1];
  expect(current).toBeDefined();
  expect(current).not.toBe(first);
  await parent.patch("*** Update File: shared.txt\n@@\n-original\n+changed");
  const undo = await parent.ctx.executeTool("undo_last_change", { path });
  expect(undo.isError).toBe(false);
  expect(JSON.stringify(undo.result.content)).toContain(`+${current}│original`);
});

test("a child's net-zero patch does not consume the parent's last undo", async () => {
  const parent = await harness();
  const child = await harness();
  const path = join(parent.cwd, "shared.txt");
  await parent.put("shared.txt", "before\n");
  await parent.patch("*** Update File: shared.txt\n@@\n-before\n+after");
  await child.patch(
    `*** Update File: ${path}\n@@\n-after\n+temporary\n*** Update File: ${path}\n@@\n-temporary\n+after`,
  );
  expect(await parent.get("shared.txt")).toBe("after\n");
  expect((await parent.ctx.executeTool("undo_last_change", { path })).isError).toBe(false);
  expect(await parent.get("shared.txt")).toBe("before\n");
});

test("Pi's plain read is rejected before an Add publishes a new file", async () => {
  const h = await harness(undefined, extensionPaths.slice(1));
  expect(h.ctx.tools.some((tool) => tool.name === "read")).toBe(true);
  const outcome = await h.ctx.executeTool("apply_patch", {
    input: "*** Begin Patch\n*** Add File: new.txt\n+contents\n*** End Patch",
  });
  expect(outcome.isError).toBe(true);
  expect(outcome.result.content).toContainEqual({
    type: "text",
    text: expect.stringContaining("requires the active hashline read tool"),
  });
  await expect(h.get("new.txt")).rejects.toMatchObject({ code: "ENOENT" });
});

test("a registered outer apply_patch call runs nested reads and returns usable anchors", async () => {
  const h = await harness();
  await h.put("sample.txt", "before\nkeep\n");
  const outcome = await h.ctx.executeTool("apply_patch", {
    input: "*** Begin Patch\n*** Update File: sample.txt\n@@\n-before\n+after\n*** End Patch\n",
  });
  expect(outcome.isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("after\nkeep\n");
  const text = outcome.result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const anchor = /\+([a-z]{5})│after/.exec(text)?.[1];
  expect(anchor).toBeDefined();
  const edited = await h.ctx.executeTool("replace", { remove_from: anchor, remove_to: anchor, text: "next" });
  expect(edited.isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("next\nkeep\n");
});


test("invalid patch arguments fail before permission hooks; coerced null fails parsing without writing", async () => {
  const calls: ToolCallEvent[] = [];
  const h = await harness((pi) => {
    pi.on("tool_call", (event) => { calls.push(event); });
  });
  await h.put("sample.txt", "before\n");
  for (const args of [{}, { input: [] }, { input: {} }, { input: "patch", extra: true }]) {
    const outcome = await h.ctx.executeTool("apply_patch", args);
    expect(outcome.isError).toBe(true);
    expect(JSON.stringify(outcome.result.content)).toContain("Validation failed");
  }
  expect(calls).toHaveLength(0);
  const coerced = await h.ctx.executeTool("apply_patch", { input: null });
  expect(coerced.isError).toBe(true);
  expect(JSON.stringify(coerced.result.content)).toContain("Invalid patch");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.input).toEqual({ input: "null" });
  expect(await h.get("sample.txt")).toBe("before\n");
  expect((await h.ctx.executeTool("apply_patch", {
    input: "*** Begin Patch\n*** Update File: sample.txt\n@@\n-before\n+after\n*** End Patch\n",
  })).isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("after\n");
});

test("denying the outer apply_patch call blocks Add, Update, Delete and Move before any write", async () => {
  const calls: ToolCallEvent[] = [];
  const reason = "integration permission denied: apply_patch";
  const h = await harness((pi) => {
    pi.on("tool_call", (event) => {
      calls.push(event);
      if (event.toolName === "apply_patch") return { block: true, reason };
    });
  });
  await h.put("source.txt", "before\n");
  for (const body of [
    "*** Add File: new.txt\n+created",
    "*** Update File: source.txt\n@@\n-before\n+after",
    "*** Delete File: source.txt",
    "*** Update File: source.txt\n*** Move to: new.txt\n@@\n-before\n+after",
  ]) {
    const outcome = await h.ctx.executeTool("apply_patch", {
      input: `*** Begin Patch\n${body}\n*** End Patch\n`,
    });
    expect(outcome.isError).toBe(true);
    expect(JSON.stringify(outcome.result.content)).toContain(reason);
    expect(await h.get("source.txt")).toBe("before\n");
    expect(await Bun.file(join(h.cwd, "new.txt")).exists()).toBe(false);
  }
  expect(calls.filter((event) => event.toolName === "read")).toHaveLength(0);
});

test("denying a nested read aborts preflight before any of the files are written", async () => {
  const reason = "integration permission denied: second.txt";
  const h = await harness((pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName === "read" && basename(String(event.input.path)) === "second.txt")
        return { block: true, reason };
    });
  });
  await h.put("first.txt", "first\n");
  await h.put("second.txt", "second\n");
  await expect(h.patch(
    "*** Add File: new.txt\n+new\n*** Update File: first.txt\n@@\n-first\n+FIRST\n*** Update File: second.txt\n@@\n-second\n+SECOND",
  )).rejects.toThrow(reason);
  await expect(h.get("new.txt")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await h.get("first.txt")).toBe("first\n");
  expect(await h.get("second.txt")).toBe("second\n");
});

test("aborting a queued nested apply_patch prevents its write and leaves the queue usable", async () => {
  const entered = latch();
  const release = latch();
  const queued = latch();
  let patchCalls = 0;
  const h = await harness((pi) => {
    pi.registerTool({
      name: "integration_latch",
      label: "Integration latch",
      description: "Hold the nested tool queue",
      parameters: typebox.Type.Object({}),
      executionMode: "sequential",
      async execute() {
        entered.release();
        await release.promise;
        return {
          content: [{ type: "text", text: "released" }],
          details: undefined,
        };
      },
    });
    pi.on("tool_execution_start", (event) => {
      if (event.toolName === "apply_patch") queued.release();
    });
    pi.on("tool_call", (event) => {
      if (event.toolName === "apply_patch") patchCalls++;
    });
  });
  await h.put("sample.txt", "before\n");
  const read = await h.ctx.executeTool("read", { path: "sample.txt" });
  expect(read.isError).toBe(false);
  const anchor = /([a-z]{5})│before/.exec(
    read.result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n"),
  )?.[1];
  expect(anchor).toBeDefined();
  h.session.agent.toolExecution = "sequential";
  const holding = h.ctx.executeTool("integration_latch", {});
  const controller = new AbortController();
  let cancelled: ReturnType<typeof h.ctx.executeTool> | undefined;
  try {
    await entered.promise;
    cancelled = h.ctx.executeTool(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: sample.txt\n@@\n-before\n+must not write\n*** End Patch\n" },
      { signal: controller.signal },
    );
    await queued.promise;
    // Start events precede queue admission; drain this turn while the latch still holds it.
    await setImmediate();
    controller.abort();
    expect(await h.get("sample.txt")).toBe("before\n");
    expect(patchCalls).toBe(0);
  } finally {
    release.release();
  }
  expect((await holding).isError).toBe(false);
  // Cancellation need not settle until the call ahead releases the queue.
  expect((await cancelled!).isError).toBe(true);
  expect(await h.get("sample.txt")).toBe("before\n");
  const next = await h.ctx.executeTool("replace", {
    path: "sample.txt",
    remove_from: anchor,
    remove_to: anchor,
    text: "after",
  });
  expect(next.isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("after\n");
}, 30_000);
