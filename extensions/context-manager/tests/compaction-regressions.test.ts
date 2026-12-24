import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { SNAP_KEEP_MS } from "../config.ts";
import { pruneSnaps, snapFile } from "../replay.ts";
import { fileSection, stripFileSections } from "../shared.ts";
import { hostModuleURL } from "./pi-test-host.mjs";

test("pruning removes only expired snapshot names", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prune-"));
  try {
    const old = new Date(Date.now() - SNAP_KEEP_MS - 60000);
    const fresh = basename(snapFile("fresh"));
    const unrelated = ["notes.json", "snap-other.json", `${fresh}.bak`];
    for (const name of [...unrelated, basename(snapFile("expired"))]) {
      const path = join(dir, name);
      writeFileSync(path, "{}");
      utimesSync(path, old, old);
    }
    writeFileSync(join(dir, fresh), "{}");
    pruneSnaps(dir);
    expect(readdirSync(dir).sort()).toEqual([...unrelated, fresh].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the exact file suffix added by Pi is removed", async () => {
  const { formatFileOperations } = await import(hostModuleURL("core/compaction/utils.js"));
  const body = "```xml\n<read-files>\na\n</read-files>\n```\n\n<modified-files>\nb\n</modified-files>";
  for (const readFiles of [[], ["a", "c"]]) {
    for (const modifiedFiles of [[], ["b"]]) {
      const files = { readFiles, modifiedFiles };
      const suffix = formatFileOperations(readFiles, modifiedFiles);
      expect(fileSection(files)).toBe(suffix);
      expect(stripFileSections(body + suffix, files)).toBe(body);
    }
  }
  expect(stripFileSections(body, { readFiles: [], modifiedFiles: ["other"] })).toBe(body);
});
