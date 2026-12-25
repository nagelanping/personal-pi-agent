import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { replace, source, targets, unchanged, unsupported, type Target } from "./model.ts";

export type SaveResult = "saved" | "reload" | "conflict" | "unknown" | "invalid" | "same";

interface RuntimeSM {
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getLeafId(): string | null;
  getEntry?(id: string): SessionEntry | undefined;
  getHeader(): unknown;
  getEntries(): SessionEntry[];
  buildContextEntries(): SessionEntry[];
  buildSessionProjection(): ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>;
  appendContextEdit(targetId: string, replacement: { content: Target["content"] } | null): string;
  _appendEntry(entry: Record<string, unknown>): void;
  branch(branchFromId: string): void;
}

interface HookSlot {
  proto: { buildContextEntries(this: RuntimeSM): SessionEntry[] };
  original(this: RuntimeSM): SessionEntry[];
  wrapper(this: RuntimeSM): SessionEntry[];
  owners: Set<symbol>;
  pendingOwners: Set<symbol>;
  managers: WeakSet<RuntimeSM>;
  rearm: boolean;
  inHook: boolean;
  transform: (sm: RuntimeSM, entries: SessionEntry[]) => SessionEntry[];
}

const HOOK_KEY = Symbol.for("pi.message-editor.display-hook.v1");
const REARM_REASONS = new Set(["reload", "resume", "new", "fork"]);
const store = globalThis as unknown as Record<PropertyKey, HookSlot | undefined>;

// Return shallow copies for entries whose latest valid edit belongs to this
// plugin. Foreign edits and raw SessionManager state remain untouched.
function displayEntries(sm: RuntimeSM, entries: SessionEntry[]): SessionEntry[] {
  try {
    const edits = new Map<string, SessionEntry>();
    for (const e of entries) if (e.type === "context_edit") edits.set(e.targetId, e);
    if (![...edits.values()].some((e) => (e as { source?: unknown }).source === source)) return entries;
    const changed = new Map(
      targets({ sessionManager: sm })
        .filter((t) => t.revisionId && !t.readonlyReason)
        .map((t) => [t.targetId, t]),
    );
    if (!changed.size) return entries;
    return entries.map((e): SessionEntry => {
      if (e.type !== "message") return e;
      const target = changed.get(e.id);
      if (!target || e.message.role !== target.role) return e;
      if (e.message.role === "user") {
        return { ...e, message: { ...e.message, content: target.content as UserMessage["content"] } };
      }
      if (e.message.role === "assistant") {
        return { ...e, message: { ...e.message, content: target.content as AssistantMessage["content"] } };
      }
      return e;
    });
  } catch {
    return entries;
  }
}

function syncPrototype(slot: HookSlot) {
  const active = slot.owners.size > 0 || (slot.rearm && slot.pendingOwners.size > 0);
  if (active) {
    if (slot.proto.buildContextEntries !== slot.wrapper) slot.proto.buildContextEntries = slot.wrapper;
  } else if (slot.proto.buildContextEntries === slot.wrapper) {
    slot.proto.buildContextEntries = slot.original;
  }
}

export function bindDisplayHook(
  owner: symbol,
  ctx?: Pick<ExtensionContext, "hasUI" | "mode" | "sessionManager">,
) {
  const slot = store[HOOK_KEY];
  if (!ctx) {
    // Re-arm right before /reload and /resume render passes (which precede session_start).
    if (!slot?.rearm) return;
    slot.transform = displayEntries;
    slot.pendingOwners.add(owner);
    syncPrototype(slot);
    return;
  }
  if (!ctx.hasUI || ctx.mode !== "tui") {
    if (!slot) return;
    slot.pendingOwners.delete(owner);
    if (slot.owners.delete(owner) && slot.owners.size === 0) slot.rearm = false;
    syncPrototype(slot);
    return;
  }
  const sm = ctx.sessionManager as unknown as RuntimeSM;
  const proto = sm ? (Object.getPrototypeOf(sm) as HookSlot["proto"] | null) : null;
  if (!proto || proto === Object.prototype || typeof proto.buildContextEntries !== "function") return;
  if (slot && slot.proto === proto) {
    slot.rearm = false;
    slot.pendingOwners.clear();
    slot.transform = displayEntries;
    slot.owners.add(owner);
    slot.managers.add(sm);
    syncPrototype(slot);
    return;
  }
  if (slot && slot.owners.size === 0 && slot.proto.buildContextEntries === slot.wrapper) {
    slot.proto.buildContextEntries = slot.original;
  }
  const original = proto.buildContextEntries;
  const next: HookSlot = {
    proto,
    original,
    owners: new Set([owner]),
    pendingOwners: new Set(),
    managers: new WeakSet([sm]),
    rearm: false,
    inHook: false,
    transform: displayEntries,
    wrapper(this: RuntimeSM) {
      const raw = next.original.call(this);
      if (next.inHook) return raw;
      const allowed =
        (next.owners.size > 0 && next.managers.has(this)) ||
        (next.rearm && next.pendingOwners.size > 0);
      if (!allowed) return raw;
      next.inHook = true;
      try {
        return next.transform(this, raw);
      } finally {
        next.inHook = false;
      }
    },
  };
  store[HOOK_KEY] = next;
  syncPrototype(next);
}

export function unbindDisplayHook(owner: symbol, reason?: string) {
  const slot = store[HOOK_KEY];
  if (!slot) return;
  slot.pendingOwners.delete(owner);
  if (slot.owners.delete(owner) && slot.owners.size === 0) {
    slot.rearm = Boolean(reason && REARM_REASONS.has(reason));
  }
  syncPrototype(slot);
}

function matchesDisk(sm: RuntimeSM): boolean {
  const file = sm.getSessionFile();
  if (!file) return false;
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  if (lines.pop() !== "") return false;
  const entries = [sm.getHeader(), ...sm.getEntries()];
  return (
    entries.length === lines.length &&
    lines.every((line, i) => isDeepStrictEqual(JSON.parse(line), JSON.parse(JSON.stringify(entries[i]))))
  );
}

function syncedToEdit(sm: RuntimeSM, editId: string): boolean {
  const leafId = sm.getLeafId();
  if (leafId === editId) return true;
  if (!leafId) return false;
  const leaf = sm.getEntry?.(leafId);
  return Boolean(leaf && leaf.type === "label" && leaf.parentId === editId);
}

export function canSave(ctx: ExtensionCommandContext): boolean {
  try {
    const sm = ctx.sessionManager as unknown as RuntimeSM;
    return (
      ctx.hasUI &&
      ctx.mode === "tui" &&
      Boolean(sm?.getSessionFile()) &&
      typeof ctx.navigateTree === "function" &&
      typeof sm.appendContextEdit === "function" &&
      typeof sm._appendEntry === "function" &&
      typeof sm.branch === "function" &&
      typeof sm.getEntries === "function" &&
      typeof sm.getHeader === "function" &&
      Function.prototype.toString.call(sm.appendContextEdit).includes("this._appendEntry(")
    );
  } catch {
    return false;
  }
}

export async function commit(
  ctx: ExtensionCommandContext,
  expected: Target,
  text: string,
): Promise<SaveResult> {
  if (!text.trim() || unsupported.test(text)) return "invalid";
  if (text === expected.text) return "same";

  let sm: RuntimeSM;
  let oldLeafId: string;
  let replacement: { content: Target["content"] };
  try {
    if (!canSave(ctx) || !unchanged(ctx, expected)) return "conflict";
    sm = ctx.sessionManager as unknown as RuntimeSM;
    const leaf = sm.getLeafId();
    if (!leaf || !matchesDisk(sm)) return "conflict";
    oldLeafId = leaf;
    replacement = { content: replace(expected.content, text) };
  } catch {
    return "conflict";
  }

  let editId: string;
  try {
    const orig = sm._appendEntry;
    const hadOwn = Object.prototype.hasOwnProperty.call(sm, "_appendEntry");
    let tagged = false;
    sm._appendEntry = function (this: RuntimeSM, entry: Record<string, unknown>) {
      if (!tagged && entry?.type === "context_edit" && entry.targetId === expected.targetId) {
        tagged = true;
        entry.source = source;
      }
      return orig.call(this, entry);
    };
    try {
      editId = sm.appendContextEdit(expected.targetId, replacement);
      if (!tagged) throw Error("context_edit was not tagged");
    } finally {
      if (hadOwn) sm._appendEntry = orig;
      else delete (sm as Partial<RuntimeSM>)._appendEntry;
    }
  } catch {
    return "unknown";
  }

  // Sync AgentSession finalized context and InteractiveMode chat via native tree navigation.
  try {
    sm.branch(oldLeafId);
    let nav: { cancelled: boolean } | undefined;
    try {
      nav = await ctx.navigateTree(editId);
    } finally {
      if (sm.getLeafId() === oldLeafId) sm.branch(editId);
    }
    return nav?.cancelled || !syncedToEdit(sm, editId) ? "reload" : "saved";
  } catch {
    return "reload";
  }
}
