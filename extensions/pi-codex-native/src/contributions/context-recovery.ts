import type { SessionEntry } from "@earendil-works/pi-coding-agent";

interface WindowSnapshot {
	id: string;
	boundaryEntryId: string;
	checkpoint: string;
	providerCheckpoint?: string;
}
interface WindowRegistry {
	protocol: "pi-context/window/v1";
	version: 1;
	entries(sessionId: string): readonly SessionEntry[] | undefined;
	snapshot(sessionId: string): WindowSnapshot | undefined;
}
// type-boundary: optional context-window capability from an independently installed extension; validate the version and callable surface.
type CapabilityValue = unknown;
function registry(): WindowRegistry | undefined {
	const value = (globalThis as Record<symbol, CapabilityValue>)[Symbol.for("pi-context/window/v1")];
	if (!value || typeof value !== "object") return;
	const candidate = value as Partial<WindowRegistry>;
	if (
		candidate.protocol === "pi-context/window/v1" &&
		candidate.version === 1 &&
		typeof candidate.entries === "function" &&
		typeof candidate.snapshot === "function"
	)
		return candidate as WindowRegistry;
}
export function contextRecoveryActive(sessionId: string): boolean {
	return registry()?.entries(sessionId) !== undefined;
}
export function recoveryWindow(sessionId: string | undefined): WindowSnapshot | undefined {
	return sessionId ? registry()?.snapshot(sessionId) : undefined;
}

// Accept both Pi text blocks and serialized Responses input. Quoted markers in
// tool output or a request to summarize another window are not a recovery turn.
export function isWindowReminder(item: unknown, id: string): boolean {
	if (!item || typeof item !== "object" || !("role" in item) || item.role !== "user" || !("content" in item)) return false;
	const { content } = item;
	const part = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
	const text = part?.type === "text" || part?.type === "input_text" ? part.text : content;
	if (typeof text !== "string") return false;
	const reminder = text.trim();
	const marker = `Current window: ${id}`;
	return reminder === marker || (
		reminder.startsWith("<context_window>") && reminder.endsWith("</context_window>") &&
		reminder.slice("<context_window>".length, -"</context_window>".length).split(/\r?\n/).some((line) => line.trim() === marker)
	);
}

export function verifyRecoveryRequest(sessionId: string | undefined, input: readonly CapabilityValue[]): void {
	const window = recoveryWindow(sessionId);
	if (!window) return;
	if (!input.some((item) => isWindowReminder(item, window.id)))
		throw new Error("Context window recovery failed; refusing to send stale conversation history");
}
