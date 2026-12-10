// Pi catches payload-hook exceptions. Carry the refusal to the provider's pre-send check.
const BLOCKED_REPLAY = Symbol.for("pi-codex-native/blocked-compaction-replay");

export function blockCompactionReplay<T extends object>(payload: T, reason: string): T {
	return { ...payload, [BLOCKED_REPLAY]: reason };
}

export function assertCompactionReplayAllowed(payload: unknown): void {
	if (!payload || typeof payload !== "object" || !(BLOCKED_REPLAY in payload)) return;
	throw new Error(String(payload[BLOCKED_REPLAY]));
}
