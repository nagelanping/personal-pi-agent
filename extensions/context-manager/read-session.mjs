// Explicit, read-only handoff. Not a Pi extension: nothing runs when starting a child.
import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const root = process.env.PI_ROOT || join(
  process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), ".bun"), "install/global/node_modules"),
  "@earendil-works/pi-coding-agent",
);
const { buildSessionProjection, CURRENT_SESSION_VERSION } = await import(pathToFileURL(join(root, "dist/index.js")).href);

export async function readMessage(file, leaf, id) {
  // Stop at the handed-off leaf, even if the parent has since written a different branch.
  const entries = new Map();
  let header = false;
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw Error("Invalid or incomplete session entry");
    }
    if (!header) {
      if (entry.type !== "session" || entry.version !== CURRENT_SESSION_VERSION) throw Error("Unsupported session header");
      header = true;
      continue;
    }
    if (!entry.id || entries.has(entry.id) || (entry.parentId !== null && !entries.has(entry.parentId))) {
      throw Error("Invalid session ancestry");
    }
    // Retain the ancestry but not unrelated tool output, attachments or provider details.
    const { id: entryId, parentId, type } = entry;
    if (type === "compaction") {
      entries.set(entryId, { id: entryId, parentId, type, firstKeptEntryId: entry.firstKeptEntryId });
    } else if (entryId === id || (type === "context_edit" && entry.targetId === id)) {
      entries.set(entryId, entry);
    } else {
      entries.set(entryId, { id: entryId, parentId, type: "custom" });
    }
    if (entry.id === leaf) break;
  }
  // Pi falls back to the last entry on an unknown leaf. Never guess a parent's branch.
  if (!entries.has(leaf)) throw Error("Requested leaf is not on disk");
  const projection = buildSessionProjection([...entries.values()], leaf, entries);
  const entry = projection.entries.find(item => item.sourceEntry.id === id);
  const message = entry?.messages.find(m => m.role === "user" || m.role === "assistant");
  const text = typeof message?.content === "string" ? message.content :
    message?.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  if (!text) throw Error("No visible user or assistant text for requested entry");
  const excerpt = text.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, "");
  return { id, role: message.role, text: excerpt, truncated: text.length > excerpt.length };
}

if (import.meta.main) {
  const [file, leaf, id, ...extra] = process.argv.slice(2);
  if (!file?.endsWith(".jsonl") || !leaf || !id || extra.length) {
    throw Error("Usage: node read-session.mjs <parent.jsonl> <leafId> <entryId>");
  }
  console.log(JSON.stringify(await readMessage(file, leaf, id)));
}
