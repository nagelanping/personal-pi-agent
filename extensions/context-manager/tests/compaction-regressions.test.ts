import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { SNAP_KEEP_MS } from "../config.ts";
import {
  canonMessage,
  capSummaryPayload,
  isAuxiliaryRequest,
  pruneSnaps,
  snapFile,
} from "../replay.ts";
import { fileSection, stripFileSections } from "../shared.ts";
import { hostModuleURL } from "./pi-test-host.mjs";

test("pruning removes only expired snapshot names and stale staging files", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prune-"));
  try {
    const old = new Date(Date.now() - SNAP_KEEP_MS - 60000);
    const staleStagingTime = new Date(Date.now() - 3600_000 - 60000);
    const fresh = basename(snapFile("fresh"));
    const staleStaging = ".snapshot-11111111-2222-3333-4444-555555555555.tmp";
    const freshStaging = ".snapshot-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp";
    const unrelated = ["notes.json", "snap-other.json", `${fresh}.bak`];
    for (const name of [...unrelated, basename(snapFile("expired"))]) {
      const path = join(dir, name);
      writeFileSync(path, "{}");
      utimesSync(path, old, old);
    }
    writeFileSync(join(dir, staleStaging), "{}");
    utimesSync(join(dir, staleStaging), staleStagingTime, staleStagingTime);
    writeFileSync(join(dir, freshStaging), "{}");
    writeFileSync(join(dir, fresh), "{}");
    pruneSnaps(dir);
    expect(readdirSync(dir).sort()).toEqual([...unrelated, fresh, freshStaging].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isAuxiliaryRequest detects Responses API top-level summarization instructions", () => {
  expect(
    isAuxiliaryRequest({
      instructions: "You are a context summarization assistant",
      input: [{ role: "user", content: "hi" }],
      max_output_tokens: 8192,
    }),
  ).toBe(true);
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

test("capSummaryPayload disables thinking when ceiling < 2048 and canonMessage strips assistant cache_control on anthropic", () => {
  const capped = capSummaryPayload(
    { max_tokens: 1500, thinking: { type: "enabled", budget_tokens: 4096 } },
    1500,
  ) as Record<string, unknown>;
  expect(capped.max_tokens).toBe(1500);
  expect("thinking" in capped).toBe(false);

  const a = {
    role: "assistant",
    content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }],
  };
  const b = { role: "assistant", content: [{ type: "text", text: "ok" }] };
  expect(canonMessage(a, "anthropic-messages")).toBe(canonMessage(b, "anthropic-messages"));
});
