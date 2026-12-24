import type * as NodeZlib from "node:zlib";
import type { StreamEventShape } from "./types.ts";

const REQUEST_COMPRESSION_ZSTD_LEVEL = 3;

type ProcessWithBuiltinModule = typeof process & {
	getBuiltinModule?: (id: "node:zlib") => typeof NodeZlib;
};

export function compressRequestBodyZstd(bodyJson: string): Uint8Array | null {
	const zlib = (process as ProcessWithBuiltinModule).getBuiltinModule?.("node:zlib");
	if (!zlib || typeof zlib.zstdCompressSync !== "function") return null;
	try {
		const compressed = zlib.zstdCompressSync(bodyJson, {
			params: { [zlib.constants.ZSTD_c_compressionLevel]: REQUEST_COMPRESSION_ZSTD_LEVEL },
		});
		return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
	} catch {
		return null;
	}
}

export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Request was aborted"));
			return;
		}

		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", onAbort);
			reject(new Error("Request was aborted"));
		};
		const timeout = setTimeout(() => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
	});
}

export function normalizeTimeoutMs(value: number | undefined, optionName: string): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`Invalid ${optionName}: ${String(value)}`);
	}
	return Math.floor(value);
}

export async function awaitWithAbort<T>(signal: AbortSignal | undefined, run: () => T | PromiseLike<T>): Promise<T> {
	if (!signal) return run();
	signal.throwIfAborted();
	let onAbort: (() => void) | undefined;
	try {
		return await new Promise<T>((resolve, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			Promise.resolve()
				.then(() => {
					signal.throwIfAborted();
					return run();
				})
				.then(resolve, reject);
		});
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

export function combineAbortSignals(signals: Array<AbortSignal | undefined>): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const controller = new AbortController();
	const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
	for (const signal of signals) {
		if (!signal) continue;
		if (signal.aborted) {
			controller.abort(signal.reason);
			break;
		}
		const listener = () => controller.abort(signal.reason);
		signal.addEventListener("abort", listener);
		listeners.push({ signal, listener });
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener);
		},
	};
}

export function createSSEHeaderTimeout(timeoutMs: number): {
	signal: AbortSignal;
	clear: () => void;
	error: () => Error | undefined;
} {
	const controller = new AbortController();
	let error: Error | undefined;
	const timeout = setTimeout(() => {
		error = new Error(`Codex SSE response headers timed out after ${timeoutMs}ms`);
		controller.abort(error);
	}, timeoutMs);
	return {
		signal: controller.signal,
		clear: () => clearTimeout(timeout),
		error: () => error,
	};
}

export function parseStreamEvent(data: string): StreamEventShape | undefined {
	try {
		const event: unknown = JSON.parse(data);
		if (event !== null && typeof event === "object" && !Array.isArray(event)) return event as StreamEventShape;
	} catch {
		// Ignore malformed frames; the stream still needs a valid terminal event.
	}
	return undefined;
}

export async function* readResponseBody(
	response: Response,
	signal?: AbortSignal,
	idleTimeoutMs?: number,
): AsyncIterable<ReadableStreamReadResult<Uint8Array>> {
	if (!response.body) return;

	const reader = response.body.getReader();
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			signal?.throwIfAborted();
			let idleTimer: ReturnType<typeof setTimeout> | undefined;
			const read = reader.read();
			const result =
				idleTimeoutMs === undefined || idleTimeoutMs <= 0
					? await read
					: await Promise.race([
							read,
							new Promise<never>((_resolve, reject) => {
								idleTimer = setTimeout(
									() => reject(new Error(`Codex SSE stream idle timeout after ${idleTimeoutMs}ms`)),
									idleTimeoutMs,
								);
							}),
						]).finally(() => {
							if (idleTimer) clearTimeout(idleTimer);
						});
			signal?.throwIfAborted();
			yield result;
			if (result.done) break;
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		// An underlying source may take time to finish cancellation.
		onAbort();
		reader.releaseLock();
	}
}

export async function* parseSSE(
	response: Response,
	signal?: AbortSignal,
	idleTimeoutMs?: number,
): AsyncIterable<StreamEventShape> {
	const decoder = new TextDecoder();
	let buffer = "";
	let previousEndedWithCR = false;
	for await (const { done, value } of readResponseBody(response, signal, idleTimeoutMs)) {
		let text = done ? decoder.decode() : decoder.decode(value, { stream: true });
		if (!text) continue;
		// CR ends a line immediately. A following LF may arrive in the next chunk.
		if (previousEndedWithCR && text.startsWith("\n")) text = text.slice(1);
		previousEndedWithCR = text.endsWith("\r");
		buffer += text.replace(/\r\n?/g, "\n");
		let idx = buffer.indexOf("\n\n");
		while (idx !== -1) {
			signal?.throwIfAborted();
			const chunk = buffer.slice(0, idx);
			buffer = buffer.slice(idx + 2);
			const dataLines = chunk
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trim());
			if (dataLines.length > 0) {
				const data = dataLines.join("\n").trim();
				if (data === "[DONE]") return;
				if (data) {
					const event = parseStreamEvent(data);
					if (event) yield event;
				}
			}
			idx = buffer.indexOf("\n\n");
		}
	}
}
