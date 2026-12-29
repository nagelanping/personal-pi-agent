import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { collapseSystemMessages, type Api, type Model, type TranscriptContext } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { isWindowReminder } from "../contributions/context-recovery.ts";
import { resolveLatestNativeCompactionEntry, savedPromptLock } from "./details-store.ts";
import { protectReplayedPrefix } from "./request-guard.ts";
import { normalizeBaseUrl, type ResponsesCompatibleRequestPayload } from "./runtime.ts";
import { canonicalCompactionOutput, isContextualUserText } from "./remote-v2-history.ts";
import {
	compareResponsesInputParity,
	type ResponsesInputContentItem,
	type ResponsesInputItem,
	type ResponsesInputMessageItem,
	serializeMessagesToResponsesInput,
} from "./serializer.ts";
import type { NativeCompactionEntry, NativePromptLock } from "./types.ts";

const AUTO_COMPACT_STOP_MESSAGE =
	"The previous request exceeded the model context window. The conversation was compacted. Continue from the compacted context.";

type FreshAuthoritativePreamble = {
	instructions?: string;
	leadingInput: ResponsesInputMessageItem[];
	trailingInput: ResponsesInputMessageItem[];
};

type SerializedReplaySlice = {
	entries: SessionEntry[];
	messages: AgentMessage[];
	input: ResponsesInputItem[];
};

type NativeReplaySegments = {
	boundaryIndex: number;
	firstKeptEntryIndex: number;
	instructions?: string;
	freshPreamble: ResponsesInputMessageItem[];
	trailingPreamble: ResponsesInputMessageItem[];
	compactionSummary: ResponsesInputItem[];
	preCompactionKeptWindow: SerializedReplaySlice;
	compactedWindow: unknown[];
	postCompactionTail: SerializedReplaySlice;
	originalPiReplayInput: ResponsesInputItem[];
	replayInput: unknown[];
};

type NativeReplayPayloadRewrite = {
	ok: true;
	segments: NativeReplaySegments;
	rewrittenPayload: ResponsesCompatibleRequestPayload;
};

type NativeReplayPayloadRewriteFailureReason =
	| "compaction-boundary-not-found"
	| "first-kept-entry-not-found"
	| "unsupported-instructions"
	| "invalid-compacted-window"
	| "unexpected-compaction-after-boundary"
	| "expected-pi-replay-mismatch";

type NativeReplayPayloadRewriteFailure = {
	ok: false;
	reason: NativeReplayPayloadRewriteFailureReason;
	parity?: {
		actual: string[];
		expected: string[];
		mismatches: string[];
	};
};

type NativeReplayPayloadRewriteResult = NativeReplayPayloadRewrite | NativeReplayPayloadRewriteFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isResponsesInputContentItem(value: unknown): value is ResponsesInputContentItem {
	if (!isRecord(value) || typeof value.type !== "string") {
		return false;
	}

	if (value.type === "input_text") {
		return typeof value.text === "string";
	}

	if (value.type === "input_image") {
		return value.detail === "auto" && typeof value.image_url === "string";
	}

	return false;
}

function isResponsesInputMessageRole(value: unknown): value is ResponsesInputMessageItem["role"] {
	return value === "user" || value === "developer" || value === "system";
}

function isPreambleRole(value: ResponsesInputMessageItem["role"]): value is "developer" | "system" {
	return value === "developer" || value === "system";
}

function isResponsesInputMessageItem(value: unknown): value is ResponsesInputMessageItem {
	if (!isRecord(value) || !isResponsesInputMessageRole(value.role)) {
		return false;
	}

	const { content } = value;
	return typeof content === "string" || (Array.isArray(content) && content.every(isResponsesInputContentItem));
}

function isAutoCompactStopTail(items: readonly unknown[]): boolean {
	return areEquivalentValues(items, [
		{
			role: "user",
			content: [{ type: "input_text", text: AUTO_COMPACT_STOP_MESSAGE }],
		},
	]);
}

function cloneStructuredValue(value: unknown): unknown {
	if (
		value === undefined ||
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value;
	}

	if (Array.isArray(value)) {
		return value.map(cloneStructuredValue);
	}

	if (isRecord(value)) {
		const clone: Record<string, unknown> = {};
		for (const [key, nested] of Object.entries(value)) {
			clone[key] = cloneStructuredValue(nested);
		}
		return clone;
	}

	throw new Error(`Unsupported structured value: ${typeof value}`);
}

function cloneOpaqueCompactedWindow(compactedWindow: readonly unknown[]): unknown[] | undefined {
	const cloned: unknown[] = [];

	for (const item of compactedWindow) {
		if (!isRecord(item)) {
			return undefined;
		}

		try {
			cloned.push(cloneStructuredValue(item));
		} catch {
			return undefined;
		}
	}

	return cloned;
}

function cloneResponsesInputSlice(items: readonly unknown[]): ResponsesInputItem[] | undefined {
	const cloned: ResponsesInputItem[] = [];

	for (const item of items) {
		try {
			cloned.push(cloneStructuredValue(item) as ResponsesInputItem);
		} catch {
			return undefined;
		}
	}

	return cloned;
}

function areEquivalentValues(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) {
		return true;
	}

	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
			return false;
		}

		for (let index = 0; index < left.length; index++) {
			if (!areEquivalentValues(left[index], right[index])) {
				return false;
			}
		}

		return true;
	}

	if (isRecord(left) || isRecord(right)) {
		if (!isRecord(left) || !isRecord(right)) {
			return false;
		}

		const leftKeys = Object.keys(left).sort();
		const rightKeys = Object.keys(right).sort();
		if (!areEquivalentValues(leftKeys, rightKeys)) {
			return false;
		}

		for (const key of leftKeys) {
			if (!areEquivalentValues(left[key], right[key])) {
				return false;
			}
		}

		return true;
	}

	return false;
}

const GENERATED_PI_MESSAGE_ID = /^msg_pi_\d+(?:_\d+)?$/;

function areEquivalentReplayItems(left: readonly unknown[], right: readonly unknown[]): boolean {
	if (left.length !== right.length) return false;
	return left.every((leftItem, index) => {
		const rightItem = right[index];
		// Segment serialization restarts Pi's generated assistant-message index.
		if (
			isRecord(leftItem) &&
			isRecord(rightItem) &&
			leftItem.type === "message" &&
			rightItem.type === "message" &&
			leftItem.role === "assistant" &&
			rightItem.role === "assistant" &&
			typeof leftItem.id === "string" &&
			typeof rightItem.id === "string" &&
			GENERATED_PI_MESSAGE_ID.test(leftItem.id) &&
			GENERATED_PI_MESSAGE_ID.test(rightItem.id)
		) {
			return areEquivalentValues({ ...leftItem, id: "msg_pi_generated" }, { ...rightItem, id: "msg_pi_generated" });
		}
		return areEquivalentValues(leftItem, rightItem);
	});
}

function isNativeCompactionContextMessage(message: AgentMessage): boolean {
	// The system text and the current tool declarations travel outside history.
	if (message.role === "system") return false;
	if (
		message.role === "custom" &&
		(message.customType === "codex-web-search-activity" ||
			message.customType === "image-attach-preview" ||
			message.customType === "pi-developer-messages/developer" ||
			message.customType === "pi-developer-messages/context-user")
	) {
		return false;
	}
	if (
		message.role === "assistant" &&
		message.provider === "openai-codex" &&
		message.stopReason === "error" &&
		(message.errorMessage === "WebSocket error" ||
			message.errorMessage?.startsWith("WebSocket connection error") === true)
	) {
		return false;
	}
	return true;
}

export function filterNativeCompactionContextMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.filter(isNativeCompactionContextMessage);
}

function isPromptEnvelopeItem(item: unknown, beforeHistory = false): item is ResponsesInputMessageItem {
	if (!isRecord(item) || (item.type !== undefined && item.type !== "message")) return false;
	if (!isResponsesInputMessageItem(item)) return false;
	const prompt = isPreambleRole(item.role) || beforeHistory;
	if (typeof item.content === "string") return prompt || isContextualUserText(item.content);
	return (
		item.content.length > 0 &&
		item.content.every((part) => part.type === "input_text" && (prompt || isContextualUserText(part.text)))
	);
}

// A contextual user message may have no tag and may change completely. Only
// treat it as a prompt before an independently identified history boundary.
export function leadingPromptLength(input: readonly unknown[], boundary?: (item: unknown) => boolean): number {
	let length = 0;
	while (length < input.length && !boundary?.(input[length]) && isPromptEnvelopeItem(input[length], !!boundary)) length++;
	return length;
}

// A later before_provider_request hook can replace instructions or prepend a
// freshly generated envelope. Restore only that prefix, never the live tail.
export function protectNativePrompt(
	model: string,
	lock: NativePromptLock,
	window: readonly unknown[],
	tail: readonly unknown[],
): void {
	const checkpoint = (item: unknown) => canonicalCompactionOutput(item) !== undefined;
	const checkpointIndex = window.findIndex(checkpoint);
	const history = [...window, ...structuredClone(tail)];
	protectReplayedPrefix((body) => {
		const start = body.input.findIndex(checkpoint) - checkpointIndex;
		const prefix = body.input.slice(0, start);
		if (
			body.model !== model || body.previous_response_id != null || body.conversation != null ||
			checkpointIndex < 0 || start < 0 || body.input.findLastIndex(checkpoint) !== start + checkpointIndex ||
			!areEquivalentValues(body.input.slice(start, start + history.length), history) ||
			!prefix.every((item) => isPromptEnvelopeItem(item, true))
		) {
			throw new Error("Request blocked: a later payload hook changed the native compaction checkpoint or history.");
		}
		if (body.instructions === lock.instructions && areEquivalentValues(prefix, lock.leadingInput)) return body;
		return {
			...body,
			instructions: lock.instructions,
			input: [...structuredClone(lock.leadingInput), ...body.input.slice(start)],
		};
	});
}

function extractFreshAuthoritativePreamble(
	payload: ResponsesCompatibleRequestPayload,
	lock: NativePromptLock | undefined,
	history: readonly ResponsesInputItem[],
): FreshAuthoritativePreamble | undefined {
	if (payload.instructions !== undefined && typeof payload.instructions !== "string") {
		return undefined;
	}

	// Pi's summary is the first history item. Do not classify real user
	// messages inside the expected history as contextual prompt markers.
	const leadingBoundary = leadingPromptLength(payload.input, lock ? (item) => areEquivalentValues(item, history[0]) : undefined);
	let trailingBoundary = payload.input.length;
	while (trailingBoundary > leadingBoundary + history.length && isPromptEnvelopeItem(payload.input[trailingBoundary - 1])) {
		trailingBoundary -= 1;
	}

	try {
		return {
			...(typeof payload.instructions === "string" ? { instructions: payload.instructions } : {}),
			leadingInput: payload.input
				.slice(0, leadingBoundary)
				.map((item) => cloneStructuredValue(item) as ResponsesInputMessageItem),
			trailingInput: payload.input
				.slice(trailingBoundary)
				.map((item) => cloneStructuredValue(item) as ResponsesInputMessageItem),
		};
	} catch {
		return undefined;
	}
}

function projectedMessagesById(branchEntries: readonly SessionEntry[]): ReadonlyMap<string, AgentMessage[]> {
	return new Map(
		buildSessionProjection([...branchEntries]).entries.map(({ sourceEntry, messages }) => [
			sourceEntry.id,
			filterNativeCompactionContextMessages(messages),
		]),
	);
}

function createCompactionSummaryAgentMessage(entry: NativeCompactionEntry): AgentMessage {
	return {
		role: "compactionSummary",
		summary: entry.summary,
		tokensBefore: entry.tokensBefore,
		timestamp: new Date(entry.timestamp).getTime(),
	} as AgentMessage;
}

export function hasReplaySummary(model: Model<Api>, input: unknown, entry: NativeCompactionEntry): boolean {
	if (!Array.isArray(input)) return false;
	const [summary] = serializeMessagesToResponsesInput(model, [createCompactionSummaryAgentMessage(entry)]);
	return input.some((item) => areEquivalentValues(item, summary));
}

/** Fold Pi's section/tool deltas before they lose provenance as developer
 * messages or additional_tools. Only the actual replay can install a lock. */
export function prepareReplayTranscript(
	transcript: TranscriptContext,
	model: Model<Api>,
	entries: readonly SessionEntry[],
	window?: { id: string; providerCheckpoint?: string },
): TranscriptContext {
	if (!transcript.messages.some((message, index) => index > 0 && message.role === "system")) return transcript;
	let boundary: (message: unknown) => boolean;
	if (window?.providerCheckpoint) {
		boundary = (message) => isWindowReminder(message, window.id);
	} else {
		if (window) return transcript;
		const latest = resolveLatestNativeCompactionEntry(entries, {
			provider: model.provider,
			api: model.api,
			baseUrl: normalizeBaseUrl(model.baseUrl),
		});
		if (!latest.ok) return transcript;
		const [summary] = convertToLlm([createCompactionSummaryAgentMessage(latest.entry)]);
		boundary = (message) => areEquivalentValues(message, summary);
	}
	for (const message of transcript.messages) {
		if (message.role === "system") continue;
		if (boundary(message)) return collapseSystemMessages(transcript);
		if (message.role !== "user" || (Array.isArray(message.content) && message.content.some((part) => part.type !== "text"))) break;
	}
	return transcript;
}

function createReplaySlice(
	entries: readonly SessionEntry[],
	messages: readonly AgentMessage[],
	input: readonly ResponsesInputItem[],
): SerializedReplaySlice {
	return {
		entries: [...entries],
		messages: [...messages],
		input: [...input],
	};
}

function findEntryIndexByIdBeforeBoundary(
	entries: readonly SessionEntry[],
	entryId: string,
	boundaryIndex: number,
): number | undefined {
	const index = entries.findIndex((entry, candidateIndex) => candidateIndex < boundaryIndex && entry.id === entryId);
	return index >= 0 ? index : undefined;
}

function findCompactionBoundaryIndex(entries: readonly SessionEntry[], compactionEntryId: string): number | undefined {
	const boundaryIndex = entries.findIndex((entry) => entry.id === compactionEntryId);
	return boundaryIndex >= 0 ? boundaryIndex : undefined;
}

export function serializeLiveTailToResponsesInput<TApi extends Api>(args: {
	model: Model<TApi>;
	branchEntries: readonly SessionEntry[];
	boundaryIndex: number;
}): ResponsesInputItem[] {
	const messages = projectedMessagesById(args.branchEntries);
	const tail = args.branchEntries.slice(args.boundaryIndex + 1);
	return serializeMessagesToResponsesInput(args.model, tail.flatMap((entry) => messages.get(entry.id) ?? []));
}

function buildNativeReplaySegmentsInternal<TApi extends Api>(args: {
	model: Model<TApi>;
	payload: ResponsesCompatibleRequestPayload;
	branchEntries: readonly SessionEntry[];
	compactionEntry: NativeCompactionEntry;
}): NativeReplayPayloadRewriteResult {
	const boundaryIndex = findCompactionBoundaryIndex(args.branchEntries, args.compactionEntry.id);
	if (boundaryIndex === undefined) {
		return {
			ok: false,
			reason: "compaction-boundary-not-found",
		};
	}

	const firstKeptEntryIndex =
		args.compactionEntry.firstKeptEntryId === args.compactionEntry.id
			? boundaryIndex
			: findEntryIndexByIdBeforeBoundary(args.branchEntries, args.compactionEntry.firstKeptEntryId, boundaryIndex);
	if (firstKeptEntryIndex === undefined) {
		return {
			ok: false,
			reason: "first-kept-entry-not-found",
		};
	}

	const newerCompactionEntry = args.branchEntries.slice(boundaryIndex + 1).some((entry) => entry.type === "compaction");
	if (newerCompactionEntry) {
		return {
			ok: false,
			reason: "unexpected-compaction-after-boundary",
		};
	}

	const compactedWindow = cloneOpaqueCompactedWindow(args.compactionEntry.details!.compactedWindow);
	if (!compactedWindow) {
		return {
			ok: false,
			reason: "invalid-compacted-window",
		};
	}

	const preCompactionEntries = args.branchEntries.slice(firstKeptEntryIndex, boundaryIndex);
	const postCompactionEntries = args.branchEntries.slice(boundaryIndex + 1);
	const projectedMessages = projectedMessagesById(args.branchEntries);
	const preCompactionKeptMessages = preCompactionEntries.flatMap((entry) => projectedMessages.get(entry.id) ?? []);
	const postCompactionTailMessages = postCompactionEntries.flatMap((entry) => projectedMessages.get(entry.id) ?? []);
	const compactionSummaryMessage = createCompactionSummaryAgentMessage(args.compactionEntry);
	const serializedPiHistoryInput = serializeMessagesToResponsesInput(args.model, [
		compactionSummaryMessage,
		...preCompactionKeptMessages,
		...postCompactionTailMessages,
	]);
	const lock = savedPromptLock(args.compactionEntry);
	const freshPreamble = extractFreshAuthoritativePreamble(args.payload, lock, serializedPiHistoryInput);
	if (!freshPreamble) return { ok: false, reason: "unsupported-instructions" };
	const freshPreambleCount = freshPreamble.leadingInput.length;
	const trailingPreambleCount = freshPreamble.trailingInput.length;
	const actualHistoryEnd = args.payload.input.length - trailingPreambleCount;
	const actualHistory = args.payload.input.slice(freshPreambleCount, actualHistoryEnd);
	const expectedHistoryPrefix = actualHistory.slice(0, serializedPiHistoryInput.length);
	const rawTransientHistoryTail = actualHistory.slice(serializedPiHistoryInput.length);
	const transientHistoryTail =
		rawTransientHistoryTail.length === 0 || isAutoCompactStopTail(rawTransientHistoryTail)
			? cloneResponsesInputSlice(rawTransientHistoryTail)
			: undefined;

	if (
		actualHistory.length < serializedPiHistoryInput.length ||
		!areEquivalentReplayItems(expectedHistoryPrefix, serializedPiHistoryInput) ||
		!transientHistoryTail
	) {
		const originalPiReplayInput: ResponsesInputItem[] = [
			...freshPreamble.leadingInput,
			...serializedPiHistoryInput,
			...freshPreamble.trailingInput,
		];
		const parity = compareResponsesInputParity(args.payload.input, originalPiReplayInput);
		return {
			ok: false,
			reason: "expected-pi-replay-mismatch",
			parity: {
				actual: parity.actual,
				expected: parity.expected,
				mismatches: parity.mismatches,
			},
		};
	}

	const originalPiReplayInput: ResponsesInputItem[] = [
		...freshPreamble.leadingInput,
		...serializedPiHistoryInput,
		...transientHistoryTail,
		...freshPreamble.trailingInput,
	];

	const compactionSummaryCount = serializeMessagesToResponsesInput(args.model, [compactionSummaryMessage]).length;
	const preCompactionKeptCount = serializeMessagesToResponsesInput(args.model, preCompactionKeptMessages).length;
	const tailStartIndex = freshPreambleCount + compactionSummaryCount + preCompactionKeptCount;
	const tailEndIndex = args.payload.input.length - trailingPreambleCount;
	const actualCompactionSummary = cloneResponsesInputSlice(
		args.payload.input.slice(freshPreambleCount, freshPreambleCount + compactionSummaryCount),
	);
	const actualPreCompactionKeptWindow = cloneResponsesInputSlice(
		args.payload.input.slice(
			freshPreambleCount + compactionSummaryCount,
			freshPreambleCount + compactionSummaryCount + preCompactionKeptCount,
		),
	);
	const actualPostCompactionTail = cloneResponsesInputSlice(args.payload.input.slice(tailStartIndex, tailEndIndex));
	if (!actualCompactionSummary || !actualPreCompactionKeptWindow || !actualPostCompactionTail) {
		return {
			ok: false,
			reason: "expected-pi-replay-mismatch",
		};
	}

	const preCompactionKeptWindow = createReplaySlice(
		preCompactionEntries,
		preCompactionKeptMessages,
		actualPreCompactionKeptWindow,
	);
	const postCompactionTail = createReplaySlice(
		postCompactionEntries,
		postCompactionTailMessages,
		actualPostCompactionTail,
	);

	const instructions = lock?.instructions ?? freshPreamble.instructions;
	const leadingInput = lock ? structuredClone(lock.leadingInput) : freshPreamble.leadingInput;
	const replayInput = [...leadingInput, ...compactedWindow, ...actualPostCompactionTail, ...freshPreamble.trailingInput];
	return {
		ok: true,
		segments: {
			boundaryIndex,
			firstKeptEntryIndex,
			instructions,
			freshPreamble: freshPreamble.leadingInput,
			trailingPreamble: freshPreamble.trailingInput,
			compactionSummary: actualCompactionSummary,
			preCompactionKeptWindow,
			compactedWindow,
			postCompactionTail,
			originalPiReplayInput,
			replayInput,
		},
		rewrittenPayload: {
			...args.payload,
			...(instructions !== undefined ? { instructions } : {}),
			input: replayInput,
		},
	};
}

export function rewriteResponsesPayloadWithNativeReplay<TApi extends Api>(args: {
	model: Model<TApi>;
	payload: ResponsesCompatibleRequestPayload;
	branchEntries: readonly SessionEntry[];
	compactionEntry: NativeCompactionEntry;
}): NativeReplayPayloadRewriteResult {
	return buildNativeReplaySegmentsInternal(args);
}
