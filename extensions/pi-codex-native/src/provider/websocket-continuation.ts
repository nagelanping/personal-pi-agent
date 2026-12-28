import type {
	CachedWebSocketContinuationState,
	CachedWebSocketRequestBodyResult,
	ResponsesBody,
	WebSocketContinuationDecision,
} from "./types.ts";

export function requestBodyForWebSocketContinuationComparison(body: ResponsesBody): ResponsesBody {
	const {
		input: _input,
		previous_response_id: _previousResponseId,
		// Per-turn client metadata does not change conversation continuity.
		client_metadata: _clientMetadata,
		...rest
	} = body;
	return rest as ResponsesBody;
}

export function responseInputsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
	const left = a ?? [];
	const right = b ?? [];
	return left.length === right.length && left.every((item, index) => responsesValuesEqual(item, right[index]));
}

function canonicalResponseValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalResponseValue);
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	const canonical: Record<string, unknown> = {};
	for (const key of Object.keys(record).sort()) {
		if (key === "internal_chat_message_metadata_passthrough") continue;
		if (
			key === "logprobs" &&
			record["type"] === "output_text" &&
			Array.isArray(record[key]) &&
			record[key].length === 0
		)
			continue;
		if (
			key === "status" &&
			record[key] === "completed" &&
			(record["type"] === "function_call" || record["type"] === "custom_tool_call")
		)
			continue;
		canonical[key] = canonicalResponseValue(record[key]);
	}
	return canonical;
}

function responsesValuesEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(canonicalResponseValue(a)) === JSON.stringify(canonicalResponseValue(b));
}

function requestBodiesMatchExceptInput(a: ResponsesBody, b: ResponsesBody): boolean {
	return responsesValuesEqual(
		requestBodyForWebSocketContinuationComparison(a),
		requestBodyForWebSocketContinuationComparison(b),
	);
}

// Pi reserializes function arguments and may regenerate item IDs. The call ID,
// tool and input must still match before we reuse the server's copy.
function replayValue(item: unknown): unknown {
	if (!item || typeof item !== "object" || !("type" in item)) return item;
	if (item.type !== "function_call" && item.type !== "custom_tool_call") return item;
	const { id: _id, ...call } = item as Record<string, unknown>;
	if (item.type === "function_call" && typeof call["arguments"] === "string") {
		try {
			call["arguments"] = JSON.stringify(JSON.parse(call["arguments"]));
		} catch {
			// Compare malformed input verbatim.
		}
	}
	return call;
}

function toolId(item: unknown, output: boolean): string | undefined {
	if (!item || typeof item !== "object" || !("type" in item) || !("call_id" in item)) return;
	const expected = output
		? item.type === "function_call_output" || item.type === "custom_tool_call_output"
		: item.type === "function_call" || item.type === "custom_tool_call";
	return expected && typeof item.call_id === "string" ? item.call_id : undefined;
}

function getCachedWebSocketInputDelta(
	body: ResponsesBody,
	continuation: CachedWebSocketContinuationState,
): { delta?: unknown[] | undefined; decision: WebSocketContinuationDecision } {
	if (!requestBodiesMatchExceptInput(body, continuation.lastRequestBody)) {
		return { decision: "body_mismatch" };
	}

	const currentInput = body.input ?? [];
	const history = continuation.lastRequestBody.input ?? [];
	const baselineLength = history.length + continuation.lastResponseItems.length;
	if (currentInput.length < baselineLength) {
		return { decision: "input_shorter_than_baseline" };
	}

	// Matching tool IDs can tolerate response replay differences, not edits to the request.
	if (!responseInputsEqual(currentInput.slice(0, history.length), history)) {
		return { decision: "input_prefix_mismatch" };
	}
	const replay = currentInput.slice(history.length, baselineLength);
	// Keep the entire suffix, including system/tool updates before the first output.
	const delta = currentInput.slice(baselineLength);
	if (!responseInputsEqual(replay, continuation.lastResponseItems)) {
		const pending = new Set<string>();
		for (const item of continuation.lastResponseItems) {
			const id = toolId(item, false);
			if (id) pending.add(id);
		}
		if (!pending.size) return { decision: "input_prefix_mismatch" };
		for (const item of delta) {
			const id = toolId(item, true);
			if (id) pending.delete(id);
		}
		if (pending.size || !responseInputsEqual(replay.map(replayValue), continuation.lastResponseItems.map(replayValue))) {
			return { decision: "input_prefix_mismatch" };
		}
	}
	return { delta, decision: "delta" };
}

export function buildCachedWebSocketRequestBody(
	continuation: CachedWebSocketContinuationState | undefined,
	body: ResponsesBody,
): CachedWebSocketRequestBodyResult {
	if (!continuation) {
		return { body, decision: "no_continuation" };
	}

	const { delta, decision } = getCachedWebSocketInputDelta(body, continuation);
	if (!delta) {
		return { body, decision };
	}
	if (!continuation.lastResponseId) {
		return { body, decision: "missing_previous_response_id" };
	}

	return {
		body: {
			...body,
			previous_response_id: continuation.lastResponseId,
			input: delta,
		},
		decision: "delta",
	};
}
