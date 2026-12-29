import { AsyncLocalStorage } from "node:async_hooks";
import type { ResponsesBody } from "../provider/types.ts";

// Pi catches payload-hook exceptions. Carry the refusal to the provider's pre-send check.
const BLOCKED_REPLAY = Symbol.for("pi-codex-native/blocked-compaction-replay");

// A later hook may replace or structuredClone the entire body. Keep the
// validated replay scoped to this one hook chain, not to a shared session ID.
type ReplayGuard = { blocked?: string; finalize?: (body: ResponsesBody) => ResponsesBody };
const request = new AsyncLocalStorage<ReplayGuard>();

export async function guardCompactionReplay(prepare: () => Promise<ResponsesBody>): Promise<ResponsesBody> {
	const guard: ReplayGuard = {};
	try {
		const body = await request.run(guard, prepare);
		if (guard.blocked) throw new Error(guard.blocked);
		assertCompactionReplayAllowed(body);
		return guard.finalize ? guard.finalize(body) : body;
	} finally {
		// Timers created by a hook can outlive the request. Release the captured history.
		delete guard.finalize;
	}
}

export function protectReplayedPrefix(finalize: NonNullable<ReplayGuard["finalize"]>): void {
	const guard = request.getStore();
	if (guard) guard.finalize = finalize;
}

export function blockCompactionReplay<T extends object>(payload: T, reason: string): T {
	const guard = request.getStore();
	if (guard) guard.blocked = reason;
	return { ...payload, [BLOCKED_REPLAY]: reason };
}

export function assertCompactionReplayAllowed(payload: unknown): void {
	if (!payload || typeof payload !== "object" || !(BLOCKED_REPLAY in payload)) return;
	throw new Error(String(payload[BLOCKED_REPLAY]));
}
