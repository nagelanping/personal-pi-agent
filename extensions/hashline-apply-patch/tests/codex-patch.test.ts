// Run: bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/codex-patch.test.ts
import { afterAll, expect, mock, test } from "bun:test";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ai, host, tui, diff, typebox, hostModuleURL, extensionPaths } from "./pi-test-host.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

// Symlink creation on Windows requires extra privileges; POSIX modes/umask do not apply.
const unixTest = process.platform === "win32" ? test.skip : test;
const unprivilegedTest = process.getuid?.() === 0 ? test.skip : unixTest;

// Pi's extension loader supplies these dependencies; Bun's test loader does not.
mock.module("@earendil-works/pi-coding-agent", () => host);
mock.module("@earendil-works/pi-ai", () => ai);
mock.module("@earendil-works/pi-tui", () => tui);
mock.module("typebox", () => typebox);
mock.module("diff", () => diff);
const root = await mkdtemp(join(tmpdir(), "hashline-patch-tests-"));
const previousDir = process.env.PI_HASHLINE_DIR;
process.env.PI_HASHLINE_DIR = join(root, "store");
const {
  default: extension,
  executePatch,
  parsePatch,
} = await import("../index.ts");
const { regRead } =
  await import("../../../npm/node_modules/pi-hashline-edit-pro/src/read.ts");
const { regReplace } =
  await import("../../../npm/node_modules/pi-hashline-edit-pro/src/replace.ts");
const { regUndo } =
  await import("../../../npm/node_modules/pi-hashline-edit-pro/src/replace-undo.ts");
const { shutdownHashStore } =
  await import("../../../npm/node_modules/pi-hashline-edit-pro/src/hash-store.ts");

afterAll(async () => {
  shutdownHashStore();
  // Finalize Bun SQLite statements before Windows removes the database.
  if (process.platform === "win32") Bun.gc(true);
  if (previousDir === undefined) delete process.env.PI_HASHLINE_DIR;
  else process.env.PI_HASHLINE_DIR = previousDir;
  await rm(root, { recursive: true, force: true });
});

async function harness() {
  const cwd = await realpath(await mkdtemp(join(root, "case-")));
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<
    string,
    ((event: unknown, ctx: ExtensionContext) => unknown)[]
  >();
  let active = ["read", "replace", "write", "undo_last_change"];
  const pi = {
    registerTool: (tool: ToolDefinition) => {
      tools.set(tool.name, tool);
    },
    on: (
      name: string,
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    getActiveTools: () => active,
    getAllTools: () => [...tools.values()],
    setActiveTools: (names: string[]) => {
      active = names;
    },
  } as unknown as ExtensionAPI;
  regRead(pi);
  regReplace(pi);
  regUndo(pi);
  extension(pi);
  const ctx = {
    cwd,
    model: {
      provider: "openai-codex",
      api: "openai-codex-responses",
      id: "gpt-6.1-sol",
    },
    hasUI: false,
    get tools() {
      return [...tools.values()];
    },
    sessionManager: { getSessionId: () => cwd },
    executeTool: async (
      name: string,
      args: Record<string, unknown>,
      options?: { signal?: AbortSignal },
    ) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Missing tool: ${name}`);
      const result = await tool.execute(
        "nested",
        args,
        options?.signal,
        undefined,
        ctx,
      );
      return {
        toolCall: { type: "toolCall", id: "nested", name, arguments: args },
        result,
        isError: "isError" in result && result.isError === true,
      };
    },
  } as unknown as ExtensionToolContext;
  const event = async (name: string, value: unknown = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(value, ctx);
  };
  const put = async (path: string, content: string) => {
    await writeFile(join(cwd, path), content);
  };
  const get = (path: string) => readFile(join(cwd, path), "utf8");
  const patch = (body: string, signal?: AbortSignal) =>
    executePatch(`*** Begin Patch\n${body}\n*** End Patch\n`, ctx, signal);
  const undo = (path: string) =>
    ctx.executeTool("undo_last_change", { path }, {});
  return { cwd, ctx, tools, pi, event, put, get, patch, undo };
}

test("distinct Unicode names keep independent contents in one patch", async () => {
  const h = await harness();
  await h.patch("*** Add File: ა.txt\n+one\n*** Add File: Ა.txt\n+two");
  expect(await h.get("ა.txt")).toBe("one\n");
  expect(await h.get("Ა.txt")).toBe("two\n");
});

test("automatic activation does not add a mutator to read-only tool selections", async () => {
  const h = await harness();
  h.pi.setActiveTools(["read", "grep"]);
  for (const event of ["session_start", "session_tree", "model_select", "before_agent_start"]) {
    await h.event(event, { model: h.ctx.model });
    expect(h.pi.getActiveTools()).toEqual(["read", "grep"]);
  }
  h.pi.setActiveTools(["read", "apply_patch"]);
  await h.event("before_agent_start");
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  h.pi.setActiveTools(["read", "write"]);
  await h.event("session_tree");
  expect(h.pi.getActiveTools()).toContain("apply_patch");
});

test("Codex activation and model switching", async () => {
  const h = await harness();
  await h.event("session_start");
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  await h.event("model_select", {
    model: { api: "openai-responses", id: "openai/gpt-test" },
  });
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  await h.event("model_select", {
    model: { provider: "deepseek", api: "openai-responses", id: "deepseek-chat" },
  });
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  await h.event("model_select", {
    model: { provider: "deepseek", api: "anthropic-messages", id: "deepseek-chat" },
  });
  expect(h.pi.getActiveTools()).not.toContain("apply_patch");
  await h.event("model_select", {
    model: { api: "openai-responses", id: "openai/gpt-test" },
  });
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  await h.event("model_select", {
    model: { provider: "Local", api: "openai-responses", id: "Qwen-72B-GPTQ" },
  });
  expect(h.pi.getActiveTools()).not.toContain("apply_patch");
  await h.event("model_select", {
    model: { provider: "Local", api: "openai-responses", id: "org/qwen-distill-deepseek-32b" },
  });
  expect(h.pi.getActiveTools()).not.toContain("apply_patch");
  await h.event("model_select", {
    model: { provider: "Local", api: "openai-responses", id: "jesdga/DeepSeek-V4.1-Flash" },
  });
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  await h.event("model_select", {
    model: { provider: "openai-codex", api: "openai-codex-responses", id: "GPT-6.3-Astra" },
  });
  expect(h.pi.getActiveTools()).toContain("apply_patch");
  await h.event("model_select", {
    model: { api: "anthropic-messages", id: "claude-test" },
  });
  expect(h.pi.getActiveTools()).not.toContain("apply_patch");
  await h.event("before_agent_start");
  expect(h.pi.getActiveTools()).toContain("apply_patch");
});

test("Pi Responses exposes a sequential FREEFORM tool and binds raw input", async () => {
  const { tools } = await harness();
  const tool = tools.get("apply_patch")!;
  const { convertResponsesTools } = await import(
    hostModuleURL("@earendil-works/pi-ai/dist/api/openai-responses-shared.js")
  );
  const { createGrammarToolInputProperties } = await import(
    hostModuleURL("@earendil-works/pi-ai/dist/api/constrained-sampling.js")
  );
  expect(tool.executionMode).toBe("sequential");
  expect(convertResponsesTools([tool], { supportsOpenAIGrammarTools: true })[0])
    .toMatchObject({
      type: "custom",
      name: "apply_patch",
      format: {
        type: "grammar",
        syntax: "lark",
        definition: expect.stringContaining("start: begin_patch hunk+ end_patch"),
      },
    });
  expect(createGrammarToolInputProperties([tool], true).get("apply_patch")).toBe("input");
});

test("CRLF patches support native absolute paths and relative Move destinations", async () => {
  const h = await harness();
  await h.put("源 😀.txt", "old\r\n");
  const target = join("子 目录", "new.txt");
  await executePatch([
    "*** Begin Patch",
    `*** Update File: ${join(h.cwd, "源 😀.txt")}`,
    `*** Move to: ${target}`,
    "@@",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\r\n"), h.ctx);
  expect(await h.get(target)).toBe("new\r\n");
  await expect(h.get("源 😀.txt")).rejects.toMatchObject({ code: "ENOENT" });
  await h.undo("源 😀.txt");
  expect(await h.get("源 😀.txt")).toBe("old\r\n");
});

test("multiple hunks leave one undo record for the whole file", async () => {
  const h = await harness();
  const original = "first\nmiddle\nlast\n";
  await h.put("sample.txt", original);
  await h.patch(
    "*** Update File: sample.txt\n@@\n-first\n+FIRST\n@@\n-last\n+LAST",
  );
  expect(await h.get("sample.txt")).toBe("FIRST\nmiddle\nLAST\n");
  await h.undo("sample.txt");
  expect(await h.get("sample.txt")).toBe(original);
});

test("BOM, CRLF, mixed endings and missing final newline survive patch and undo", async () => {
  for (const original of [
    "\uFEFFbefore\r\nkeep\r\n",
    "before\r\nkeep\nlast",
    "before",
  ]) {
    const h = await harness();
    await h.put("sample.txt", original);
    await h.patch("*** Update File: sample.txt\n@@\n-before\n+after");
    expect(await h.get("sample.txt")).toBe(original.replace("before", "after") + (original.endsWith("\n") ? "" : original.includes("\r\n") ? "\r\n" : "\n"));
    await h.undo("sample.txt");
    expect(await h.get("sample.txt")).toBe(original);
  }
});

test("inserted lines do not change mixed endings of patch context", async () => {
  const h = await harness();
  const original = "a\r\nb\nc\r\nlast";
  await h.put("sample.txt", original);
  await h.patch("*** Update File: sample.txt\n@@\n a\n+inserted\n b\n c");
  expect(await h.get("sample.txt")).toBe("a\r\ninserted\r\nb\nc\r\nlast\r\n");
  await h.undo("sample.txt");
  expect(await h.get("sample.txt")).toBe(original);
});

test("insertions, empty files and removal of all content", async () => {
  const cases = [
    ["a\n", "@@\n a\n+tail", "a\ntail\n"],
    ["a\n", "@@\n+head\n a", "head\na\n"],
    ["", "@@\n+first", "first\n"],
    ["a\n", "@@\n-a", ""],
  ];
  for (const [original, body, expected] of cases) {
    const h = await harness();
    await h.put("sample.txt", original ?? "");
    await h.patch(`*** Update File: sample.txt\n${body}`);
    expect(await h.get("sample.txt")).toBe(expected);
    await h.undo("sample.txt");
    expect(await h.get("sample.txt")).toBe(original);
  }
});

test("new files display hashline anchors; delete restores via normal undo", async () => {
  const h = await harness();
  const result = await h.patch("*** Add File: sample.txt\n+created");
  expect(result.content[0]?.text).toMatch(/[a-z]{5}│created/);
  expect(await h.get("sample.txt")).toBe("created\n");
  expect(result.content[0]?.text).toContain("creation has no undo");
  await h.patch("*** Delete File: sample.txt");
  expect(await Bun.file(join(h.cwd, "sample.txt")).exists()).toBe(false);
  await h.undo("sample.txt");
  expect(await h.get("sample.txt")).toBe("created\n");
});

test("first matching context wins; invalid later hunks preflight before any write", async () => {
  const h = await harness();
  await h.put("sample.txt", "same\nsame\n");
  await h.patch("*** Update File: sample.txt\n@@\n-same\n+changed");
  expect(await h.get("sample.txt")).toBe("changed\nsame\n");
  await expect(h.patch("*** Add File: new.txt\n+new\n*** Update File: sample.txt\n@@\n-missing\n+changed")).rejects.toThrow("Failed to find");
  expect(await Bun.file(join(h.cwd, "new.txt")).exists()).toBe(false);
  expect(await h.get("sample.txt")).toBe("changed\nsame\n");
});

test("matching handles overlapping repeated prefixes without preferring earlier loose matches", async () => {
  const h = await harness();
  await h.put("file", " x\n x\n y\nx\nx\nx\ny\n");
  await h.patch("*** Update File: file\n@@\n x\n x\n-y\n+changed");
  expect(await h.get("file")).toBe(" x\n x\n y\nx\nx\nx\nchanged\n");
  await h.patch("*** Update File: file\n@@\n-x\n-x\n-y\n+early");
  expect(await h.get("file")).toBe("early\nx\nx\nx\nchanged\n");
});

test("large edits preserve gaps, mixed endings and stable append order", async () => {
  const { applyChunks } = await import("../patch.ts");
  const pieces = Array.from({ length: 1500 }, (_, i) => `row ${i}\r\nkeep ${i}\n`);
  const edits = pieces.map((_, i) => `@@\n-row ${i}\n+edit ${i}`).join("\n");
  const patch = `*** Begin Patch\n*** Update File: file\n@@\n+a\n${edits}\n@@\n+b\n*** End Patch`;
  expect(applyChunks(pieces.join(""), "file", parsePatch(patch)[0]!.chunks))
    .toBe(pieces.join("").replaceAll("row ", "edit ") + "a\r\nb\r\n");
});

test("mismatch identifies the failing chunk, bounds the pattern and does not expose unserved text", async () => {
  const h = await harness();
  await h.put("sample", "keep\nprivate line\n");
  const huge = "x".repeat(64 * 1024);
  const error = await h.patch(`*** Update File: sample\n@@\n keep\n@@\n-abcde│${huge}\n+ok\n*** End of File`)
    .then(() => undefined, (error: Error) => error);
  expect(error?.message).toContain("chunk 2, from line 2, EOF only");
  expect(error?.message).toContain("omit the hashline prefixes");
  expect(error?.message).not.toContain("private line");
  expect(error!.message.length).toBeLessThan(1024);
  expect(await h.get("sample")).toBe("keep\nprivate line\n");
});

test("single-line edits reuse the first read and detect an inconsistent nested anchor before writing", async () => {
  const h = await harness();
  await h.put("file", "old\n");
  let reads = 0;
  let corrupt = false;
  const run = h.ctx.executeTool.bind(h.ctx);
  h.ctx.executeTool = async (name, args, options) => {
    const outcome = await run(name, args, options);
    if (name === "read") {
      reads++;
      if (corrupt) {
        const rows = (outcome.result.structuredContent as { lines: { anchor: string }[] }).lines;
        rows[0]!.anchor = rows[0]!.anchor === "aaaaa" ? "bbbbb" : "aaaaa";
      }
    }
    return outcome;
  };
  await h.patch("*** Update File: file\n@@\n-old\n+new");
  expect(reads).toBe(2);
  corrupt = true;
  await expect(h.patch("*** Update File: file\n@@\n-new\n+invalid")).rejects.toThrow(/original snapshot/);
  expect(await h.get("file")).toBe("new\n");
  corrupt = false;
  await h.undo("file");
  expect(await h.get("file")).toBe("old\n");
});

test("TUI summaries are relative, expanded rows retain anchors, failures keep recovery information", async () => {
  const h = await harness();
  const result = await h.patch("*** Add File: 子目录/new.txt\n+added\u001b[2J");
  const tool = h.tools.get("apply_patch")!;
  const theme = { fg: (_color: string, text: string) => text } as never;
  const render = (expanded: boolean, isError = false) => tool.renderResult!(
    result, { expanded, isPartial: false }, theme,
    { cwd: h.cwd, isError, keyHint: () => "show diff" } as never,
  ).render(100).join("\n");
  expect(render(false)).toContain(`A ${join("子目录", "new.txt")}`);
  expect(render(false)).not.toContain(h.cwd);
  expect(render(true)).toMatch(/\+[a-z]{5}│added/);
  expect(render(true)).not.toContain("\u001b");
  expect(await h.get("子目录/new.txt")).toBe("added\u001b[2J\n");
  result.content[0]!.text = "Partial failure\nCompleted operations (not rolled back):\nA file";
  expect(render(false, true)).toContain("Completed operations (not rolled back)");
});

test("binary files are rejected before writes", async () => {
  const h = await harness();
  await h.put("binary", "\0binary");
  await expect(h.patch("*** Add File: earlier.txt\n+new\n*** Delete File: binary")).rejects.toThrow("Binary");
  expect(await Bun.file(join(h.cwd, "earlier.txt")).exists()).toBe(false);
  expect(await h.get("binary")).toBe("\0binary");
});

test("aborted patches do not write", async () => {
  const h = await harness();
  await h.put("sample.txt", "before\n");
  await expect(
    h.patch(
      "*** Update File: sample.txt\n@@\n-before\n+after",
      AbortSignal.abort(),
    ),
  ).rejects.toThrow(/abort/i);
  expect(await h.get("sample.txt")).toBe("before\n");
});

test("concurrent external changes are preserved rather than overwritten", async () => {
  const h = await harness();
  await h.put("sample.txt", "before\n");
  const execute = h.ctx.executeTool.bind(h.ctx);
  h.ctx.executeTool = async (name, args, options) => {
    const result = await execute(name, args, options);
    if (name === "read") await h.put("sample.txt", "external edit\n");
    return result;
  };
  await expect(
    h.patch("*** Update File: sample.txt\n@@\n-before\n+after"),
  ).rejects.toThrow("File changed");
  expect(await h.get("sample.txt")).toBe("external edit\n");
});

test("outer apply_patch carries mutation permissions and reaches only active read", async () => {
  const h = await harness();
  const tool = h.tools.get("apply_patch")!;
  expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(tool.reachesTools?.({ input: "" })).toEqual(["read"]);
  const execute = h.ctx.executeTool.bind(h.ctx);
  const calls: string[] = [];
  h.ctx.executeTool = async (name, args, options) => {
    calls.push(name);
    if (name !== "read") throw new Error(`Unexpected nested mutator: ${name}`);
    return execute(name, args, options);
  };
  await h.put("sample.txt", "before\n");
  await tool.execute("outer", { input: "*** Begin Patch\n*** Update File: sample.txt\n@@\n-before\n+after\n*** End Patch" }, undefined, undefined, h.ctx);
  expect(calls.length).toBeGreaterThan(0);
  expect(await h.get("sample.txt")).toBe("after\n");
});

test("real Pi loader: independent extensions share anchors through nested tools", async () => {
  const h = await harness();
  const { loadExtensions } =
    await import(hostModuleURL("@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"));
  const loaded = await loadExtensions(
    extensionPaths,
    h.cwd,
  );
  expect(loaded.errors).toEqual([]);
  h.tools.clear();
  for (const extension of loaded.extensions) {
    for (const [name, tool] of extension.tools)
      h.tools.set(name, tool.definition);
  }
  await h.put("sample.txt", "before\nkeep\n");
  const patch = h.tools.get("apply_patch");
  if (!patch) throw new Error("apply_patch was not loaded");
  const result = await patch.execute(
    "parent",
    {
      input:
        "*** Begin Patch\n*** Update File: sample.txt\n@@\n-before\n+after\n*** End Patch\n",
    },
    undefined,
    undefined,
    h.ctx,
  );
  const text = result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const anchor = /\+([a-z]{5})│after/.exec(text)?.[1];
  expect(anchor).toBeDefined();
  const replace = await h.ctx.executeTool("replace", {
    remove_from: anchor,
    remove_to: anchor,
    text: "via-returned-anchor",
  });
  expect(replace.isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("via-returned-anchor\nkeep\n");
  await h.undo("sample.txt");
  expect(await h.get("sample.txt")).toBe("after\nkeep\n");
  await h.put("deep.txt", "one\ntwo\nthree\nfour\nfive\nsix\nold\nend\n");
  const deep = await patch.execute("deep-parent", {
    input: "*** Begin Patch\n*** Update File: deep.txt\n@@\n-old\n+new\n*** End Patch\n",
  }, undefined, undefined, h.ctx);
  const deepText = deep.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  for (const [label, replacement] of [["new", "changed"], ["end", "END"]]) {
    const anchor = new RegExp(`[+ ]([a-z]{5})│${label}(?:\\n|$)`).exec(deepText)?.[1];
    expect(anchor).toBeDefined();
    expect((await h.ctx.executeTool("replace", { remove_from: anchor, remove_to: anchor, text: replacement })).isError).toBe(false);
  }
  expect(await h.get("deep.txt")).toBe("one\ntwo\nthree\nfour\nfive\nsix\nchanged\nEND\n");
  await h.put("empty.txt", "");
  await patch.execute(
    "delete-parent",
    { input: "*** Begin Patch\n*** Delete File: empty.txt\n*** End Patch\n" },
    undefined,
    undefined,
    h.ctx,
  );
  expect(await Bun.file(join(h.cwd, "empty.txt")).exists()).toBe(false);
  expect((await h.undo("empty.txt")).isError).toBe(false);
  expect(await h.get("empty.txt")).toBe("");
});

unixTest("Delete/Move rejects symlink sources, including through a symlink parent, before any write", async () => {
  for (const move of [false, true])
    for (const nested of [false, true]) {
      const h = await harness();
      await mkdir(join(h.cwd, "real"));
      await h.put("real/target.txt", "private\n");
      await symlink("target.txt", join(h.cwd, "real/alias.txt"));
      await symlink("real", join(h.cwd, "parent"));
      const path = `${nested ? "parent" : "real"}/alias.txt`;
      const operation = move
        ? `*** Update File: ${path}\n*** Move to: moved.txt\n@@\n-private\n+changed`
        : `*** Delete File: ${path}`;
      await expect(
        h.patch(`*** Add File: earlier.txt\n+new\n${operation}`),
      ).rejects.toThrow("symlink source");
      expect(await h.get("real/target.txt")).toBe("private\n");
      expect(
        (await lstat(join(h.cwd, "real/alias.txt"))).isSymbolicLink(),
      ).toBe(true);
      expect(await Bun.file(join(h.cwd, "earlier.txt")).exists()).toBe(false);
      expect(await Bun.file(join(h.cwd, "moved.txt")).exists()).toBe(false);
    }
});

unixTest("Delete/Move allows regular sources reached through symlink parents and retains source undo", async () => {
  for (const move of [false, true]) {
    const h = await harness();
    await mkdir(join(h.cwd, "real"));
    await symlink("real", join(h.cwd, "parent"));
    await h.put("real/source.txt", "before\n");
    await h.patch(
      move
        ? "*** Update File: parent/source.txt\n*** Move to: parent/moved.txt\n@@\n-before\n+after"
        : "*** Delete File: parent/source.txt",
    );
    expect(await Bun.file(join(h.cwd, "real/source.txt")).exists()).toBe(false);
    if (move) expect(await h.get("real/moved.txt")).toBe("after\n");
    expect((await h.undo("real/source.txt")).isError).toBe(false);
    expect(await h.get("parent/source.txt")).toBe("before\n");
  }
});

test("Delete/Move allows hardlinked sources without changing their other links", async () => {
  for (const move of [false, true]) {
    const h = await harness();
    await h.put("source.txt", "private\n");
    await link(join(h.cwd, "source.txt"), join(h.cwd, "other.txt"));
    await h.patch(move
      ? "*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-private\n+changed"
      : "*** Delete File: source.txt");
    expect(await Bun.file(join(h.cwd, "source.txt")).exists()).toBe(false);
    expect(await h.get("other.txt")).toBe("private\n");
    if (move) expect(await h.get("moved.txt")).toBe("changed\n");
    expect((await h.undo("source.txt")).isError).toBe(false);
    expect(await h.get("source.txt")).toBe("private\n");
    expect(await h.get("other.txt")).toBe("private\n");
  }
});

test("hardlinks created during active read do not block Delete/Move or alter linked bytes", async () => {
  for (const move of [false, true]) {
    for (const original of ["before\n", ""]) {
      const h = await harness();
      await h.put("source.txt", original);
      const execute = h.ctx.executeTool.bind(h.ctx);
      let linked = false;
      h.ctx.executeTool = async (name, args, options) => {
        const outcome = await execute(name, args, options);
        if (!linked && name === "read" && args.path === join(h.cwd, "source.txt")) {
          linked = true;
          await link(join(h.cwd, "source.txt"), join(h.cwd, "late.txt"));
        }
        return outcome;
      };
      await h.patch(move ? `*** Update File: source.txt\n*** Move to: moved.txt\n@@\n${original ? "-before\n+after" : "+after"}` : "*** Delete File: source.txt");
      expect(linked).toBe(true);
      expect(await h.get("late.txt")).toBe(original);
      expect(await Bun.file(join(h.cwd, "source.txt")).exists()).toBe(false);
      if (move) expect(await h.get("moved.txt")).toBe("after\n");
      expect((await h.undo("source.txt")).isError).toBe(false);
      expect(await h.get("source.txt")).toBe(original);
      expect(await h.get("late.txt")).toBe(original);
    }
  }
});

for (const mutation of ["symlink", "inode", "mode"]) {
  // Keep the inode-replacement race covered on Windows, without chmod or symlinks.
  const mutationTest = mutation === "inode" ? test : unixTest;
  mutationTest(`Delete/Move rechecks ${mutation} after active read, before committing`, async () => {
    for (const move of [false, true]) {
      const h = await harness();
      await h.put("source.txt", "private\n");
      const execute = h.ctx.executeTool.bind(h.ctx);
      let changed = false;
      h.ctx.executeTool = async (name, args, options) => {
        const outcome = await execute(name, args, options);
        if (
          name === "read" &&
          !changed &&
          (args as { path?: string }).path === join(h.cwd, "source.txt")
        ) {
          changed = true;
          if (mutation === "mode") {
            await link(join(h.cwd, "source.txt"), join(h.cwd, "other.txt"));
            await chmod(join(h.cwd, "source.txt"), 0o400);
          }
          else {
            await rename(join(h.cwd, "source.txt"), join(h.cwd, "other.txt"));
            if (mutation === "symlink")
              await symlink("other.txt", join(h.cwd, "source.txt"));
            else await h.put("source.txt", "private\n");
          }
        }
        return outcome;
      };
      const operation = move
        ? "*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-private\n+changed"
        : "*** Delete File: source.txt";
      await expect(h.patch(operation)).rejects.toThrow(
        /File changed|symlink source|Not a regular file/,
      );
      if (move) await expect(h.get("moved.txt")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await h.get("source.txt")).toBe("private\n");
      expect(await h.get("other.txt")).toBe("private\n");
    }
  });
}

unixTest("retargeting a symlink parent after read aborts deletion of its former canonical target", async () => {
  const h = await harness();
  for (const dir of ["first", "second"]) {
    await mkdir(join(h.cwd, dir));
    await h.put(`${dir}/source.txt`, "private\n");
  }
  await symlink("first", join(h.cwd, "parent"));
  const execute = h.ctx.executeTool.bind(h.ctx);
  h.ctx.executeTool = async (name, args, options) => {
    const outcome = await execute(name, args, options);
    if (name === "read") {
      await unlink(join(h.cwd, "parent"));
      await symlink("second", join(h.cwd, "parent"));
    }
    return outcome;
  };
  await expect(h.patch("*** Delete File: parent/source.txt")).rejects.toThrow(
    "File changed",
  );
  expect(await h.get("first/source.txt")).toBe("private\n");
  expect(await h.get("second/source.txt")).toBe("private\n");
});

unixTest("Move preserves private and executable modes independent of the creation umask", async () => {
  for (const mode of [0o600, 0o755]) {
    const h = await harness();
    await h.put("source.txt", "before\n");
    await chmod(join(h.cwd, "source.txt"), mode);
    const previous = process.umask(0o077);
    try {
      await h.patch(
        "*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-before\n+after",
      );
    } finally {
      process.umask(previous);
    }
    expect((await lstat(join(h.cwd, "moved.txt"))).mode & 0o7777).toBe(mode);
    expect(await h.get("moved.txt")).toBe("after\n");
    expect((await h.undo("source.txt")).isError).toBe(false);
    expect((await lstat(join(h.cwd, "source.txt"))).mode & 0o7777).toBe(mode);
    expect(await h.get("source.txt")).toBe("before\n");
  }
});

test("replacement lines use the first ending; context endings and original undo bytes survive", async () => {
  const cases = [
    ["a\r\nb\nc\r\n", "@@\n a\n-b\n+B\n c", "a\r\nB\r\nc\r\n"],
    ["a\r\nb\nc\rd\n", "@@\n a\n-b\n-c\n+B\n+C\n+extra\n d", "a\r\nB\r\nC\r\nextra\r\nd\n"],
    ["a\r\nb\nc\rd", "@@\n a\n-b\n+B\n c\n-d\n+D", "a\r\nB\r\nc\rD\r\n"],
  ];
  for (const [original, body, expected] of cases) {
    const h = await harness();
    await h.put("sample.txt", original!);
    await h.patch(`*** Update File: sample.txt\n${body}`);
    expect(await h.get("sample.txt")).toBe(expected);
    expect((await h.undo("sample.txt")).isError).toBe(false);
    expect(await h.get("sample.txt")).toBe(original);
  }
});

test("anchor-like payloads, boundary whitespace and literal escapes are not cleaned", async () => {
  for (const text of ["abcde│literal", "  ABCDEF│literal", "\tabCDe│literal", "+ABCDEF│literal", "-AbCdE│literal", "-     │literal", String.raw`\u0041\n\t\uDDDD`]) {
    for (const kind of ["add", "update", "move"]) {
      const h = await harness();
      const original = `\nbefore\n${text}\nlast\n \n`;
      await h.put("source.txt", original);
      await h.patch(kind === "add"
        ? `*** Add File: target.txt\n+\n+${text}\n+ `
        : `*** Update File: source.txt\n${kind === "move" ? "*** Move to: target.txt\n" : ""}@@\n-before\n+${text}\n ${text}\n-last\n+LAST`);
      expect(await h.get(kind === "update" ? "source.txt" : "target.txt")).toBe(kind === "add" ? `\n${text}\n \n` : `\n${text}\n${text}\nLAST\n \n`);
      if (kind !== "add") {
        expect((await h.undo("source.txt")).isError).toBe(false);
        expect(await h.get("source.txt")).toBe(original);
      }
    }
  }
});

test("pure deletion and Move preserve boundary blank lines without downstream range trimming", async () => {
  for (const original of ["\nvaluable\n\n", "\t\nvaluable\n", "valuable\n \n", "\n \n"]) {
    for (const kind of ["update", "delete", "move"]) {
      const h = await harness();
      await h.put("source.txt", original);
      const lines = original.slice(0, -1).split("\n");
      await h.patch(kind === "delete" ? "*** Delete File: source.txt"
        : `*** Update File: source.txt\n${kind === "move" ? "*** Move to: moved.txt\n" : ""}@@\n${lines.map((line) => `${kind === "move" ? " " : "-"}${line}`).join("\n")}`);
      if (kind === "update") expect(await h.get("source.txt")).toBe("");
      else expect(await Bun.file(join(h.cwd, "source.txt")).exists()).toBe(false);
      if (kind === "move") expect(await h.get("moved.txt")).toBe(original);
      expect((await h.undo("source.txt")).isError).toBe(false);
      expect(await h.get("source.txt")).toBe(original);
    }
  }
});

test("partial deletion removes blank boundaries and preserves the remaining exact endings", async () => {
  const cases = [
    ["keep\n\nvalue\n\nend\n", "@@\n-\n-value\n-\n end", "keep\nend\n"],
    ["keep\r\nlast", "@@\n-last", "keep\r\n"],
    ["keep\rlast", "@@\n-last", "keep\r"],
    ["a\rx\n\nb\r", "@@\n-x", "a\r\r\nb\r"],
    ["a\rx\n\n", "@@\n-x", "a\r\r\n"],
  ];
  for (const [original, chunk, expected] of cases) {
    const h = await harness();
    await h.put("sample.txt", original!);
    await h.patch(`*** Update File: sample.txt\n${chunk}`);
    expect(await h.get("sample.txt")).toBe(expected);
    expect((await h.undo("sample.txt")).isError).toBe(false);
    expect(await h.get("sample.txt")).toBe(original);
  }
});

test("local parser accepts empty Add and normal chunks but rejects malformed syntax", () => {
  expect(parsePatch("*** Begin Patch\n*** Add File: @file\n*** End Patch")).toMatchObject([{ kind: "add", path: "@file", contents: "" }]);
  expect(parsePatch("*** Begin Patch\n*** Update File: file\n-old\n+new\n*** End Patch")[0]?.chunks).toHaveLength(1);
  for (const body of ["*** Add File: f\nnot-prefixed", "*** Delete File: f\n+extra", "*** Update File: f\n@@", "*** Update File: f\n@@\n-old\n+new\n*** End of File\n+invalid"]) {
    expect(() => parsePatch(`*** Begin Patch\n${body}\n*** End Patch`)).toThrow("Invalid patch");
  }
});

test("@file is a literal path distinct from file for Add, Update, Move, Delete and undo", async () => {
  const h = await harness();
  await h.put("file", "untouched\n");
  await h.patch("*** Add File: @file\n+literal");
  await h.patch("*** Update File: @file\n@@\n-literal\n+updated");
  expect(await h.get("@file")).toBe("updated\n");
  await h.undo("@file");
  expect(await h.get("@file")).toBe("literal\n");
  await h.patch("*** Update File: @file\n*** Move to: @moved\n@@\n literal");
  expect(await h.get("@moved")).toBe("literal\n");
  await h.undo("@file");
  await h.patch("*** Delete File: @file");
  await h.undo("@file");
  expect(await h.get("@file")).toBe("literal\n");
  expect(await h.get("file")).toBe("untouched\n");
});

unixTest("patch paths preserve spaces at both ends of filenames", async () => {
  const h = await harness();
  const source = " draft notes.txt ";
  const target = " final notes.txt ";
  await h.patch(`*** Add File: ${source}\n+draft`);
  expect(await h.get(source)).toBe("draft\n");
  await h.patch(`*** Update File: ${source}\n@@\n-draft\n+reviewed`);
  expect(await h.get(source)).toBe("reviewed\n");
  await h.patch(`*** Update File: ${source}\n*** Move to: ${target}\n@@\n-reviewed\n+final`);
  expect(await h.get(target)).toBe("final\n");
  await h.patch(`*** Delete File: ${target}`);
  expect(await readdir(h.cwd)).toEqual([]);
});

test("Move without content changes preserves exact bytes and source undo", async () => {
  const h = await harness();
  const original = Buffer.from("\uFEFFfirst\r\nsecond\nlast");
  const source = join(h.cwd, "notes.txt");
  const target = join(h.cwd, "moved.txt");
  await writeFile(source, original);
  await h.patch("*** Update File: notes.txt\n*** Move to: moved.txt");
  expect(await readFile(target)).toEqual(original);
  await expect(lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await h.undo("notes.txt")).isError).toBe(false);
  expect(await readFile(source)).toEqual(original);
});

unixTest("identical contents need no target write permission", async () => {
  const h = await harness();
  const dir = join(h.cwd, "archive");
  await mkdir(dir);
  const target = "archive/notes.txt";
  await h.put(target, "saved\n");
  await h.put("notes.txt", "draft\n");
  await chmod(join(h.cwd, target), 0o444);
  await chmod(dir, 0o555);
  try {
    const before = await lstat(join(h.cwd, target));
    await h.patch(`*** Add File: ${target}\n+saved`);
    await h.patch(`*** Update File: notes.txt\n*** Move to: ${target}\n@@\n-draft\n+saved`);
    const after = await lstat(join(h.cwd, target));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await h.get(target)).toBe("saved\n");
    await expect(lstat(join(h.cwd, "notes.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await chmod(dir, 0o755);
  }
});

test("empty Add creates an empty file with no undo", async () => {
  const h = await harness();
  const result = await h.patch("*** Add File: empty.txt");
  expect(await h.get("empty.txt")).toBe("");
  expect(result.content[0]?.text).toContain("creation has no undo");
  expect((await h.undo("empty.txt")).isError).toBe(true);
});

test("append chunks do not advance the context cursor and multiple appends retain patch order", async () => {
  const h = await harness();
  await h.put("sample.txt", "first\nlast\n");
  await h.patch("*** Update File: sample.txt\n@@\n+tail-one\n@@\n-first\n+FIRST\n@@\n+tail-two\n@@\n-last\n+LAST\n@@\n+tail-three");
  expect(await h.get("sample.txt")).toBe("FIRST\nLAST\ntail-one\ntail-two\ntail-three\n");
  await h.undo("sample.txt");
  expect(await h.get("sample.txt")).toBe("first\nlast\n");
});

test("EOF sentinel matches only the suffix and never searches behind the chunk cursor", async () => {
  for (const [original, expected] of [["same\nmiddle\nsame\n", "same\nmiddle\nchanged\n"], ["same\n", "changed\n"]]) {
    const h = await harness();
    await h.put("sample.txt", original!);
    await h.patch("*** Update File: sample.txt\n@@\n-same\n+changed\n*** End of File");
    expect(await h.get("sample.txt")).toBe(expected);
  }
  for (const [original, body] of [
    ["same\ntail\n", "@@\n-same\n+changed\n*** End of File"],
    ["same\n", "@@ same\n-same\n+changed\n*** End of File"],
  ]) {
    const h = await harness();
    await h.put("sample.txt", original!);
    await expect(h.patch(`*** Update File: sample.txt\n${body}`)).rejects.toThrow("Failed to find expected lines");
    expect(await h.get("sample.txt")).toBe(original);
  }
  const h = await harness();
  await h.put("sample.txt", "keep\nlast");
  await h.patch("*** Update File: sample.txt\n@@\n-last\n-\n+LAST\n+\n*** End of File");
  expect(await h.get("sample.txt")).toBe("keep\nLAST\n");
  await h.undo("sample.txt");
  expect(await h.get("sample.txt")).toBe("keep\nlast");
});

test("a required blank line must match an actual line", async () => {
  for (const eof of ["", "\n*** End of File"]) {
    const h = await harness();
    await h.put("sample.txt", "keep\n");
    const replaceBlank = `*** Update File: sample.txt\n@@\n-\n+replacement${eof}`;
    await expect(h.patch(replaceBlank)).rejects.toThrow("Failed to find expected lines");
    expect(await h.get("sample.txt")).toBe("keep\n");
    await h.put("sample.txt", "keep\n\n");
    await h.patch(replaceBlank);
    expect(await h.get("sample.txt")).toBe("keep\nreplacement\n");
  }
});

test("whitespace and Unicode fallback retains actual context text and endings", async () => {
  for (const [actual, context] of [["\tindented  ", "indented"], ["“smart”\u00a0—\u2009‘quote’", '"smart" - \'quote\'']]) {
    const h = await harness();
    const original = `header\r\n${actual}\nbefore\r\nend`;
    await h.put("sample.txt", original);
    await h.patch(`*** Update File: sample.txt\n@@ header\n ${context}\n-before\n+after\n end`);
    expect(await h.get("sample.txt")).toBe(`header\r\n${actual}\nafter\r\nend\r\n`);
    await h.undo("sample.txt");
    expect(await h.get("sample.txt")).toBe(original);
  }
  const h = await harness();
  await h.put("sample.txt", " x \nx\n");
  await h.patch("*** Update File: sample.txt\n@@\n-x\n+exact");
  expect(await h.get("sample.txt")).toBe(" x \nexact\n");
});

test("repeated paths execute sequentially and each initially existing file has one whole-patch undo", async () => {
  const h = await harness();
  await h.put("existing.txt", "original\r\n");
  await h.patch("*** Update File: existing.txt\n@@\n-original\n+intermediate\n*** Update File: existing.txt\n@@\n-intermediate\n+final\n*** Add File: new.txt\n+new\n*** Update File: new.txt\n@@\n-new\n+updated");
  expect(await h.get("existing.txt")).toBe("final\r\n");
  expect(await h.get("new.txt")).toBe("updated\n");
  expect((await h.undo("existing.txt")).isError).toBe(false);
  expect(await h.get("existing.txt")).toBe("original\r\n");
  expect((await h.undo("existing.txt")).isError).toBe(true);
  expect((await h.undo("new.txt")).isError).toBe(true);
  await h.patch("*** Delete File: existing.txt\n*** Add File: existing.txt\n+reborn");
  expect(await h.get("existing.txt")).toBe("reborn\n");
  expect((await h.undo("existing.txt")).isError).toBe(false);
  expect(await h.get("existing.txt")).toBe("original\r\n");
});

test("Add and Move overwrite destinations and undo restores both original paths", async () => {
  const h = await harness();
  await h.put("target.txt", "target\r\n");
  await h.patch("*** Add File: target.txt\n+replacement");
  expect(await h.get("target.txt")).toBe("replacement\n");
  expect((await h.undo("target.txt")).isError).toBe(false);
  expect(await h.get("target.txt")).toBe("target\r\n");
  await h.put("source.txt", "source");
  await h.patch("*** Update File: source.txt\n*** Move to: target.txt\n@@\n-source\n+moved");
  expect(await h.get("target.txt")).toBe("moved\n");
  expect(await Bun.file(join(h.cwd, "source.txt")).exists()).toBe(false);
  expect((await h.undo("target.txt")).isError).toBe(false);
  expect(await h.get("target.txt")).toBe("target\r\n");
  expect((await h.undo("source.txt")).isError).toBe(false);
  expect(await h.get("source.txt")).toBe("source");
});

test("new and overwritten BOM contents preserve bytes; BOM changes undo exactly", async () => {
  for (const original of [undefined, "plain\r\n", "\uFEFFold\r\n"]) {
    for (const replacement of ["\uFEFFnew", "new"]) {
      const h = await harness();
      if (original !== undefined) await h.put("sample.txt", original);
      await h.patch(`*** Add File: sample.txt\n+${replacement}`);
      expect(await readFile(join(h.cwd, "sample.txt"))).toEqual(Buffer.from(`${replacement}\n`));
      const outcome = await h.undo("sample.txt");
      expect(outcome.isError).toBe(original === undefined);
      if (original !== undefined) expect(await readFile(join(h.cwd, "sample.txt"))).toEqual(Buffer.from(original));
    }
  }
});

unixTest("readonly Move source succeeds and preserves permissions", async () => {
  const h = await harness();
  await h.put("source.txt", "source\n");
  await chmod(join(h.cwd, "source.txt"), 0o444);
  await h.patch("*** Update File: source.txt\n*** Move to: moved.txt\n@@\n-source\n+moved");
  expect(await h.get("moved.txt")).toBe("moved\n");
  expect((await lstat(join(h.cwd, "moved.txt"))).mode & 0o777).toBe(0o444);
  expect((await h.undo("source.txt")).isError).toBe(false);
  expect(await h.get("source.txt")).toBe("source\n");
});

unprivilegedTest("readonly destination rejects before publishing any target", async () => {
  const h = await harness();
  await h.put("source.txt", "source\n");
  await h.put("blocked.txt", "blocked\n");
  await chmod(join(h.cwd, "blocked.txt"), 0o444);
  await expect(h.patch("*** Update File: source.txt\n*** Move to: fresh.txt\n@@\n-source\n+fresh\n*** Add File: blocked.txt\n+overwrite")).rejects.toThrow(/EACCES|permission/i);
  expect(await Bun.file(join(h.cwd, "fresh.txt")).exists()).toBe(false);
  expect(await h.get("source.txt")).toBe("source\n");
  expect(await h.get("blocked.txt")).toBe("blocked\n");
  await expect(h.patch("*** Update File: source.txt\n*** Move to: blocked.txt\n@@\n-source\n+overwrite")).rejects.toThrow(/EACCES|permission/i);
  expect(await h.get("source.txt")).toBe("source\n");
  expect(await h.get("blocked.txt")).toBe("blocked\n");
});

test("60KB lines can be updated, deleted and moved with exact original byte undo", async () => {
  const long = "界".repeat(20 * 1024);
  for (const kind of ["update", "remove", "delete", "move"]) {
    const h = await harness();
    const original = `\uFEFF${long}\r\nkeep\nlast`;
    await h.put("source.txt", original);
    await h.patch(kind === "delete" ? "*** Delete File: source.txt"
      : `*** Update File: source.txt\n${kind === "move" ? "*** Move to: moved.txt\n" : ""}@@\n-${kind === "move" ? "keep" : long}${kind === "remove" ? "" : "\n+changed"}`);
    if (kind !== "delete") expect(await h.get(kind === "move" ? "moved.txt" : "source.txt")).toBe(kind === "move"
      ? `\uFEFF${long}\r\nchanged\r\nlast\r\n` : kind === "remove" ? "\uFEFFkeep\nlast\r\n" : "\uFEFFchanged\r\nkeep\nlast\r\n");
    if (kind === "delete" || kind === "move") expect(await Bun.file(join(h.cwd, "source.txt")).exists()).toBe(false);
    expect((await h.undo("source.txt")).isError).toBe(false);
    expect(await readFile(join(h.cwd, "source.txt"))).toEqual(Buffer.from(original));
  }
});

test("Add parent/child conflicts reject during preflight in either order", async () => {
  for (const operations of ["*** Add File: parent\n+file\n*** Add File: parent/child\n+child", "*** Add File: parent/child\n+child\n*** Add File: parent\n+file"]) {
    const h = await harness();
    await expect(h.patch(`*** Add File: earlier.txt\n+earlier\n${operations}`)).rejects.toThrow(/parent|directory/);
    expect(await Bun.file(join(h.cwd, "earlier.txt")).exists()).toBe(false);
    await expect(lstat(join(h.cwd, "parent"))).rejects.toMatchObject({ code: "ENOENT" });
  }
});

test("no-change patches preserve the previous SQLite undo across store reopen", async () => {
  const h = await harness();
  await h.put("sample.txt", "before\n");
  await h.patch("*** Update File: sample.txt\n@@\n-before\n+after");
  await h.patch("*** Update File: sample.txt\n@@\n after");
  shutdownHashStore();
  // Finalize Bun SQLite statements before Windows removes the database.
  if (process.platform === "win32") Bun.gc(true);
  expect((await h.undo("sample.txt")).isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("before\n");
});

test("cancelling while queued for the file lock never writes or replaces previous undo", async () => {
  const h = await harness();
  await h.put("sample.txt", "before\n");
  await h.patch("*** Update File: sample.txt\n@@\n-before\n+prepared");
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const held = host.withFileMutationQueue(join(h.cwd, "sample.txt"), async () => {
    entered();
    await new Promise<void>((resolve) => { release = resolve; });
  });
  await ready;
  const controller = new AbortController();
  const pending = h.patch("*** Update File: sample.txt\n@@\n-prepared\n+should-not-write", controller.signal);
  const outcome = pending.then(() => undefined, (error: unknown) => error);
  try {
    await Bun.sleep(25);
    expect(await h.get("sample.txt")).toBe("prepared\n");
    controller.abort();
  } finally {
    release();
    await held;
  }
  expect(String(await outcome)).toMatch(/abort/i);
  expect(await h.get("sample.txt")).toBe("prepared\n");
  expect((await h.undo("sample.txt")).isError).toBe(false);
  expect(await h.get("sample.txt")).toBe("before\n");
});


test("Move between hardlink aliases rejects before any operation commits", async () => {
  const h = await harness();
  await h.put("source.txt", "before\n");
  await link(join(h.cwd, "source.txt"), join(h.cwd, "alias.txt"));
  await expect(h.patch("*** Add File: earlier.txt\n+earlier\n*** Update File: source.txt\n*** Move to: alias.txt\n@@\n-before\n+after")).rejects.toThrow(/same file/);
  expect(await Bun.file(join(h.cwd, "earlier.txt")).exists()).toBe(false);
  expect(await h.get("source.txt")).toBe("before\n");
  expect(await h.get("alias.txt")).toBe("before\n");
  expect((await lstat(join(h.cwd, "source.txt"))).ino).toBe((await lstat(join(h.cwd, "alias.txt"))).ino);
});

test("writing multiple hardlink aliases rejects before any operation commits", async () => {
  const h = await harness();
  await h.put("first.txt", "old\n");
  await link(join(h.cwd, "first.txt"), join(h.cwd, "second.txt"));
  await expect(h.patch(
    "*** Update File: first.txt\n@@\n-old\n+new\n*** Update File: second.txt\n@@\n-old\n+final",
  )).rejects.toThrow("hardlink aliases");
  expect(await h.get("first.txt")).toBe("old\n");
  expect(await h.get("second.txt")).toBe("old\n");
});

unprivilegedTest("a Move-created read-only target rejects a later write during preflight", async () => {
  const h = await harness();
  await h.put("source.txt", "old\n");
  await chmod(join(h.cwd, "source.txt"), 0o444);
  try {
    await expect(h.patch(
      "*** Update File: source.txt\n*** Move to: target.txt\n@@\n-old\n+new\n*** Update File: target.txt\n@@\n-new\n+final",
    )).rejects.toThrow("will be read-only");
    expect(await h.get("source.txt")).toBe("old\n");
    expect(await Bun.file(join(h.cwd, "target.txt")).exists()).toBe(false);
  } finally {
    await chmod(join(h.cwd, "source.txt"), 0o644);
  }
});

unixTest("recreating a private path keeps its original permissions through undo", async () => {
  for (const operation of ["*** Add File: private.txt\n+replacement", "*** Update File: public.txt\n*** Move to: private.txt\n@@\n-public\n+replacement"]) {
    const h = await harness();
    await h.put("private.txt", "secret\n");
    await chmod(join(h.cwd, "private.txt"), 0o600);
    await h.put("public.txt", "public\n");
    await chmod(join(h.cwd, "public.txt"), 0o644);
    await h.patch(`*** Delete File: private.txt\n${operation}`);
    expect(await h.get("private.txt")).toBe("replacement\n");
    expect((await lstat(join(h.cwd, "private.txt"))).mode & 0o777).toBe(0o600);
    expect((await h.undo("private.txt")).isError).toBe(false);
    expect(await h.get("private.txt")).toBe("secret\n");
    expect((await lstat(join(h.cwd, "private.txt"))).mode & 0o777).toBe(0o600);
  }
});

test("cancellation during the final new-file check never publishes the temporary file", async () => {
  const h = await harness();
  const controller = new AbortController();
  const check = controller.signal.throwIfAborted.bind(controller.signal);
  let sawTemporary = false;
  controller.signal.throwIfAborted = () => {
    check();
    // Abort between the two identity-check guards, not at a global call count.
    if (readdirSync(h.cwd).some((name) => name.startsWith(".pi-apply-patch-"))) {
      sawTemporary = true;
      controller.abort();
    }
  };
  await expect(h.patch("*** Add File: cancelled.txt\n+never published", controller.signal)).rejects.toThrow(/abort/i);
  expect(sawTemporary).toBe(true);
  expect(await readdir(h.cwd)).toEqual([]);
});

test("directory syntax never silently targets a regular file", async () => {
  const h = await harness();
  await h.put("victim", "original\n");
  for (const body of [
    "*** Delete File: victim/",
    "*** Add File: victim/.\n+replacement",
    "*** Update File: victim\n*** Move to: destination/",
    ...(process.platform === "win32" ? ["*** Delete File: victim\\"] : []),
  ]) {
    await expect(h.patch(`*** Add File: earlier\n+x\n${body}`)).rejects.toThrow(/directory syntax/);
    expect(await h.get("victim")).toBe("original\n");
    expect(await readdir(h.cwd)).toEqual(["victim"]);
  }
});

unixTest("a trailing backslash is literal on POSIX", async () => {
  const h = await harness();
  await h.patch("*** Add File: literal\\\n+😀");
  expect(await h.get("literal\\")).toBe("😀\n");
});

test("unpaired surrogates in paths or text fail before UTF-8 replacement", async () => {
  const h = await harness();
  for (const body of ["*** Add File: bad\ud800\n+x", "*** Add File: bad\n+\udfff"]) {
    await expect(h.patch(`*** Add File: earlier\n+x\n${body}`)).rejects.toThrow(/surrogate/);
    expect(await readdir(h.cwd)).toEqual([]);
  }
});

test("deleted originals cannot become directories that block undo", async () => {
  const h = await harness();
  await h.put("parent", "old\n");
  await expect(h.patch("*** Add File: earlier\n+x\n*** Delete File: parent\n*** Add File: parent/child\n+y")).rejects.toThrow("Patch parent is a file");
  expect(await readdir(h.cwd)).toEqual(["parent"]);
  expect(await h.get("parent")).toBe("old\n");
});

unixTest("POSIX parent traversal never collapses a regular file into a directory", async () => {
  const h = await harness();
  await h.put("file", "old\n");
  await expect(h.patch("*** Add File: earlier\n+x\n*** Delete File: file/../file")).rejects.toThrow("Invalid patch directory traversal");
  expect(await readdir(h.cwd)).toEqual(["file"]);
  expect(await h.get("file")).toBe("old\n");
});

test("a missing blank deletion preserves matched context and explicit insertions", async () => {
  const h = await harness();
  for (const [before, chunk, after] of [
    ["a\n  \ntail\n", "-a\n+b\n \n-", "b\n  \ntail\n"],
    ["a\ntail\n", "-a\n-\n+b\n+", "b\n\ntail\n"],
  ] as const) {
    await h.put("file", before);
    await h.patch(`*** Update File: file\n@@\n${chunk}`);
    expect(await h.get("file")).toBe(after);
    await h.undo("file");
    expect(await h.get("file")).toBe(before);
  }
});

test("optional missing blank context before an insertion does not invent a line", async () => {
  const h = await harness();
  await h.put("file", "first\r\nlast");
  await h.patch("*** Update File: file\n@@\n last\n \n+tail\n*** End of File");
  expect(await h.get("file")).toBe("first\r\nlast\r\ntail\r\n");
  await h.undo("file");
  expect(await h.get("file")).toBe("first\r\nlast");
});

unixTest("recreating an original does not bypass symlink removal preflight", async () => {
  const h = await harness();
  await h.put("file", "old\n");
  await symlink("file", join(h.cwd, "alias"));
  await expect(h.patch("*** Delete File: file\n*** Add File: file\n+new\n*** Delete File: alias")).rejects.toThrow("symlink source");
  expect(await h.get("file")).toBe("old\n");
});

unixTest("a planned deletion cannot leave a later Add writing through a dangling symlink", async () => {
  const h = await harness();
  await h.put("file", "old\n");
  await symlink("file", join(h.cwd, "alias"));
  await expect(h.patch("*** Delete File: file\n*** Add File: alias\n+new"))
    .rejects.toThrow("dangling symlink");
  expect(await h.get("file")).toBe("old\n");
  expect(await h.get("alias")).toBe("old\n");
});
