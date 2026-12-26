// Run separately: bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/hashline-apply-patch-failure.test.ts
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ai, host, tui, diff, typebox } from "./pi-test-host.ts";

mock.module("@earendil-works/pi-coding-agent", () => host);
mock.module("@earendil-works/pi-ai", () => ai);
mock.module("@earendil-works/pi-tui", () => tui);
mock.module("typebox", () => typebox);
mock.module("diff", () => diff);

const { link, mkdtemp, readFile, realpath, rm, stat, unlink: realUnlink, writeFile } = fs;
const root = await mkdtemp(join(tmpdir(), "hashline-patch-failure-"));
const previousDir = process.env.PI_HASHLINE_DIR;
process.env.PI_HASHLINE_DIR = join(root, "store");

let deniedUnlink: { path: string; error: Error } | undefined;
mock.module("node:fs/promises", () => ({
  ...fs,
  unlink: async (path: Parameters<typeof realUnlink>[0]) => {
    if (deniedUnlink && path === deniedUnlink.path) {
      const { error } = deniedUnlink;
      deniedUnlink = undefined;
      throw error;
    }
    return realUnlink(path);
  },
}));

const fsWrite = await import("../../../npm/node_modules/pi-hashline-edit-pro/src/fs-write.ts");
const realWriteAtomic = fsWrite.writeAtomic;
type Fault = { path: string; run: typeof realWriteAtomic };
let fault: Fault | undefined;
let injected = 0;
// Only the selected write fails, once. Reads, snapshots and undo use real I/O.
mock.module("../../../npm/node_modules/pi-hashline-edit-pro/src/fs-write.ts", () => ({
  ...fsWrite,
  writeAtomic: async (...args: Parameters<typeof realWriteAtomic>) => {
    if (fault?.path === args[0]) {
      const once = fault;
      fault = undefined;
      injected++;
      return once.run(...args);
    }
    return realWriteAtomic(...args);
  },
}));

const hashStore = await import("../../../npm/node_modules/pi-hashline-edit-pro/src/hash-store.ts");
const realDeleteUndo = hashStore.deleteUndo;
const realUpsertUndo = hashStore.upsertUndo;
let failUndoCleanupFor: string | undefined;
let failUndoUpdateFor: string | undefined;
mock.module("../../../npm/node_modules/pi-hashline-edit-pro/src/hash-store.ts", () => ({
  ...hashStore,
  deleteUndo: (...args: Parameters<typeof realDeleteUndo>) => {
    if (args[1] === failUndoCleanupFor) throw new Error("SQLite cleanup failed");
    return realDeleteUndo(...args);
  },
  upsertUndo: (...args: Parameters<typeof realUpsertUndo>) => {
    if (args[1] === failUndoUpdateFor) throw new Error("SQLite update failed");
    return realUpsertUndo(...args);
  },
}));

const { executePatch } = await import("../index.ts");
const { regRead } = await import("../../../npm/node_modules/pi-hashline-edit-pro/src/read.ts");
const { regUndo } = await import("../../../npm/node_modules/pi-hashline-edit-pro/src/replace-undo.ts");
const { initHasher } = await import("../../../npm/node_modules/pi-hashline-edit-pro/src/hashline/hasher.ts");
const { shutdownHashStore } = await import("../../../npm/node_modules/pi-hashline-edit-pro/src/hash-store.ts");
await initHasher();

afterEach(() => {
  deniedUnlink = undefined;
  fault = undefined;
  injected = 0;
  failUndoCleanupFor = undefined;
  failUndoUpdateFor = undefined;
});
afterAll(async () => {
  shutdownHashStore();
  // Finalize Bun SQLite statements before Windows removes the database.
  if (process.platform === "win32") Bun.gc(true);
  mock.restore();
  if (previousDir === undefined) delete process.env.PI_HASHLINE_DIR;
  else process.env.PI_HASHLINE_DIR = previousDir;
  await rm(root, { recursive: true, force: true });
});

function eio() {
  return Object.assign(new Error("EIO: injected write failure"), { code: "EIO" });
}

async function harness() {
  const cwd = await realpath(await mkdtemp(join(root, "case-")));
  const path = join(cwd, "sample.txt");
  const alias = join(cwd, "alias.txt");
  const original = Buffer.from("\ufeffbefore\r\n保留\r\n", "utf8");
  await writeFile(path, original);
  await link(path, alias);
  const identity = await stat(path);
  expect(identity.nlink).toBeGreaterThan(1);

  const tools = new Map<string, ToolDefinition>();
  const pi = { registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool) } as unknown as ExtensionAPI;
  regRead(pi);
  regUndo(pi);
  // No session runtime is needed: dispatch the registered real tools with Pi's outcome envelope.
  const ctx = {
    cwd,
    tools: [...tools.values()],
    sessionManager: { getSessionId: () => cwd },
    executeTool: async (name: string, args: unknown, options?: { signal?: AbortSignal }) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unexpected nested tool: ${name}`);
      const result = await tool.execute(`failure-test/${name}`, args as never, options?.signal, undefined, ctx);
      return { result, isError: result.isError === true };
    },
  } as unknown as ExtensionToolContext;

  return {
    cwd,
    path,
    alias,
    original,
    patch: (before: string, after: string) => executePatch(
      `*** Begin Patch\n*** Update File: sample.txt\n@@\n-${before}\n+${after}\n*** End Patch\n`, ctx,
    ),
    add: (name: string) => executePatch(
      `*** Begin Patch\n*** Add File: ${name}\n+new\n*** End Patch\n`, ctx,
    ),
    move: (name: string) => executePatch(
      `*** Begin Patch\n*** Update File: sample.txt\n*** Move to: ${name}\n*** End Patch\n`, ctx,
    ),
    undo: (undoPath = path) => ctx.executeTool("undo_last_change", { path: undoPath }),
    assertBytes: async (bytes: Buffer) => {
      expect(await readFile(path)).toEqual(bytes);
      expect(await readFile(alias)).toEqual(bytes);
      // Identity checks are portable; do not assert POSIX permission bits.
      for (const name of [path, alias]) {
        const current = await stat(name);
        expect([current.dev, current.ino]).toEqual([identity.dev, identity.ino]);
        expect(current.nlink).toBeGreaterThan(1);
      }
    },
  };
}

async function failureOf(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("Expected executePatch to reject after the injected fault");
}

for (const targetKind of ["new", "existing"]) {
  test(`Move reports its ${targetKind} target when source unlink fails`, async () => {
    const h = await harness();
    const target = join(h.cwd, "moved.txt");
    const oldTarget = Buffer.from("old target\r\n");
    const targetExists = targetKind === "existing";
    if (targetExists) await writeFile(target, oldTarget);
    await h.patch("before", "updated");
    const sourceAtMove = Buffer.from("\ufeffupdated\r\n保留\r\n");

    const unlinkError = Object.assign(
      new Error(`EPERM: operation not permitted, unlink '${h.path}'`),
      { code: "EPERM", syscall: "unlink", path: h.path },
    );
    deniedUnlink = { path: h.path, error: unlinkError };
    const error = await failureOf(h.move("moved.txt"));
    expect(error.cause).toBe(unlinkError);
    expect(error.message).toContain(
      `${unlinkError.message}\nCompleted operations (not rolled back):\nA ${target}\n`,
    );
    expect(error.message.split("\n")).not.toContain(`D ${h.path}`);
    expect(error.message).not.toContain("Write outcome unknown");
    await h.assertBytes(sourceAtMove);
    expect(await readFile(target)).toEqual(sourceAtMove);

    expect((await h.undo()).isError).not.toBe(true);
    await h.assertBytes(h.original);
    expect(await readFile(target)).toEqual(sourceAtMove);
    expect((await h.undo(target)).isError).toBe(!targetExists);
    expect(await readFile(target)).toEqual(targetExists ? oldTarget : sourceAtMove);
  });
}

test("EIO after real hardlink update reports changed despite error and undo restores both links' bytes", async () => {
  const h = await harness();
  fault = {
    path: h.path,
    run: async (...args) => {
      await realWriteAtomic(...args);
      throw eio();
    },
  };
  const error = await failureOf(h.patch("before", "after"));
  expect(injected).toBe(1);
  await h.assertBytes(Buffer.from("\ufeffafter\r\n保留\r\n", "utf8"));
  const undo = await h.undo();
  expect(undo.isError).not.toBe(true);
  await h.assertBytes(h.original);
  expect(error.message).toContain("EIO: injected write failure");
  expect(error.message).toContain(`M ${h.path} (changed despite error)`);
  expect(error.message).not.toContain("No operations completed.");
});

test("EIO before writing preserves the previous successful patch's undo", async () => {
  const h = await harness();
  await h.patch("before", "first");
  const previous = Buffer.from("\ufefffirst\r\n保留\r\n", "utf8");
  await h.assertBytes(previous);
  fault = { path: h.path, run: async () => { throw eio(); } };
  const error = await failureOf(h.patch("first", "second"));
  expect(injected).toBe(1);
  await h.assertBytes(previous);
  const undo = await h.undo();
  expect(undo.isError).not.toBe(true);
  await h.assertBytes(h.original);
  expect(error.message).toContain("EIO: injected write failure");
  expect(error.message).toContain("No operations completed.");
  expect(error.message).not.toContain("changed despite error");
});

test("a failed undo cleanup still reports the published Add", async () => {
  const h = await harness();
  const path = join(h.cwd, "new.txt");
  failUndoCleanupFor = path;
  const error = await failureOf(h.add("new.txt"));
  expect(await readFile(path, "utf8")).toBe("new\n");
  expect(error.message).toContain(`Could not clear stale undo for ${path}`);
  expect(error.message).toContain("SQLite cleanup failed");
  expect(error.message).toContain(`Completed operations (not rolled back):\nA ${path}`);
});

test("failed undo reconciliation reports the write error and the changed bytes", async () => {
  const h = await harness();
  const partial = Buffer.from("\ufeffpartial\r\n", "utf8");
  fault = {
    path: h.path,
    run: async (path) => {
      await writeFile(path, partial);
      failUndoUpdateFor = path;
      throw eio();
    },
  };
  const error = await failureOf(h.patch("before", "after"));
  await h.assertBytes(partial);
  expect(error.message).toContain("EIO: injected write failure");
  expect(error.message).toContain(`Could not reconcile undo for ${h.path}: SQLite update failed`);
  expect(error.message).toContain(`M ${h.path} (changed despite error)`);
});

test("EIO after a valid UTF-8 partial write records actual bytes so undo restores both links", async () => {
  const h = await harness();
  const partial = Buffer.from("\ufeffaf\r\n部", "utf8");
  fault = {
    path: h.path,
    run: async (path) => {
      await writeFile(path, partial);
      throw eio();
    },
  };
  const error = await failureOf(h.patch("before", "after"));
  expect(injected).toBe(1);
  await h.assertBytes(partial);
  const undo = await h.undo();
  expect(undo.isError).not.toBe(true);
  await h.assertBytes(h.original);
  expect(error.message).toContain("EIO: injected write failure");
  expect(error.message).toContain(`M ${h.path} (changed despite error)`);
});

test("an unreadable write result reports uncertainty and retains the prepared undo", async () => {
  const h = await harness();
  const invalidUtf8 = Buffer.from([0xff]);
  fault = {
    path: h.path,
    run: async (path) => {
      await writeFile(path, invalidUtf8);
      throw eio();
    },
  };
  const error = await failureOf(h.patch("before", "after"));
  expect(injected).toBe(1);
  await h.assertBytes(invalidUtf8);
  expect(error.message).toContain("Write outcome unknown");
  expect(error.message).toContain(h.path);
  expect(error.message).not.toContain("No operations completed.");
  // Matching the prepared result makes the retained snapshot usable again.
  await writeFile(h.path, "\ufeffafter\r\n保留\r\n", "utf8");
  expect((await h.undo()).isError).not.toBe(true);
  await h.assertBytes(h.original);
});
