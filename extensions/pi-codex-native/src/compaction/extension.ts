import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { registerContextCheckpoint } from "../protocol/context-checkpoint.ts";
import { replayWindowCheckpoint } from "./window-checkpoint.ts";
import { portableSummary } from "./portable-summary.ts";
import { type Api, type Context, clampThinkingLevel, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type BeforeProviderRequestEvent,
	buildSessionContext,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { contextRecoveryActive, recoveryWindow } from "../contributions/context-recovery.ts";
import { type CodexNativeSettings, getCodexNativeSettings } from "../settings.ts";
import { PERSISTENT_EFFORT } from "../provider/conversation-policy.ts";
import { type PromptEnvelope, resolveCurrentPromptEnvelope } from "../prompt-envelope.ts";
import { serializeDeveloperMessage } from "../prompt-payload-adapter.ts";
import { resolveLatestNativeCompactionEntry } from "./details-store.ts";
import {
	filterNativeCompactionContextMessages,
	rewriteResponsesPayloadWithNativeReplay,
	serializeLiveTailToResponsesInput,
} from "./payload-rewrite.ts";
import { executeRemoteCompactionV2 } from "./remote-v2-client.ts";
import { canonicalCompactionOutput } from "./remote-v2-history.ts";
import { blockCompactionReplay } from "./request-guard.ts";
import {
	type NativeCompactionRuntime,
	type NativeCompactionRuntimeHooks,
	resolveNativeCompactionEnvironment,
} from "./runtime.ts";
import {
	type NativeCompactionRequestBody,
	type NativeCompactionRequestOptions,
	type ResponsesInputItem,
	serializeMessagesToCompactRequest,
} from "./serializer.ts";
import {
	createNativeCompactionDetails,
	createNativeCompactionShimResult,
	NATIVE_COMPACTION_SHIM_SUMMARY,
} from "./types.ts";

const reportedReplayFailures = new Map<string, Set<string>>();

function firstReplayFailure(ctx: ExtensionContext, failureKey: string): boolean {
	const sessionId = ctx.sessionManager.getSessionId();
	let seen = reportedReplayFailures.get(sessionId);
	if (seen?.has(failureKey)) return false;
	if (!seen) {
		seen = new Set<string>();
		reportedReplayFailures.set(sessionId, seen);
	}
	seen.add(failureKey);
	return true;
}

function blockLostCheckpoint(ctx: ExtensionContext, payload: Record<string, unknown>, key: string, reason: string) {
	if (!firstReplayFailure(ctx, key)) return undefined;
	return blockCompactionReplay(
		payload,
		`Request blocked: ${reason} 本次请求已停止。可以继续发送，无需回滚。` +
			"若压缩点仍不可用，模型将看不到已压缩的历史，接近全新对话。压缩后的消息和子代理结果会保留，请补充必要背景。",
	);
}

function clearReportedReplayFailures(sessionId: string): void {
	reportedReplayFailures.delete(sessionId);
}

function parseManualCodexCompactFlags(customInstructions: string | undefined): {
	codex: boolean;
	localOverride: boolean;
	strippedInstructions: string;
} {
	const raw = customInstructions ?? "";
	let rest = raw.trim();
	let codex = false;
	let localOverride = false;
	let consumedAny = false;
	for (;;) {
		let m: RegExpExecArray | null;
		if ((m = /^(?:-codex|--codex)(?:\s+|$)/.exec(rest))) {
			codex = true;
			consumedAny = true;
		} else if ((m = /^(?:-nc|--not-cached|-c|--cached)(?:\s+|$)/.exec(rest))) {
			localOverride = true;
			consumedAny = true;
		} else if ((m = /^(?:-m|--model|-e|--effort)\s+(?:"[^"]*"|'[^']*'|[^\s"']+)(?:\s+|$)/.exec(rest))) {
			consumedAny = true;
		} else {
			break;
		}
		rest = rest.slice(m[0].length);
	}
	return {
		codex,
		localOverride,
		strippedInstructions: consumedAny ? rest : raw,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function notify(ctx: ExtensionContext, message: string, level: "warning" | "error" = "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
}

function cloneWindow(window: readonly unknown[]): ResponsesInputItem[] | undefined {
	if (!window.every(isRecord)) return undefined;
	return window.map((item) => structuredClone(item) as ResponsesInputItem);
}

function requiresNativeReplay(latest: ReturnType<typeof resolveLatestNativeCompactionEntry>): boolean {
	const entry = latest.ok ? latest.entry : latest.latestCompaction;
	if (!entry) return false;
	const summary = entry.summary.trim();
	return summary === NATIVE_COMPACTION_SHIM_SUMMARY || (latest.ok && !summary);
}

function handleNativeFailure(
	ctx: ExtensionContext,
	message: string,
	fallbackCompaction: boolean,
	latest: ReturnType<typeof resolveLatestNativeCompactionEntry>,
): { cancel: true } | undefined {
	if (!fallbackCompaction) {
		notify(ctx, `${message} Pi fallback compaction is disabled.`);
		return { cancel: true };
	}
	// Pi's built-in summarizer does not run before_provider_request.
	if (requiresNativeReplay(latest)) {
		notify(ctx, `${message} Pi compaction was cancelled because the prior checkpoint has no readable summary.`);
		return { cancel: true };
	}
	notify(ctx, `${message} Pi compaction will run.`);
	return undefined;
}

function responseText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((item) => (isRecord(item) && item.type === "input_text" && typeof item.text === "string" ? item.text : ""))
		.join("\n");
}

function withoutStalePromptEnvelope(input: readonly ResponsesInputItem[]): ResponsesInputItem[] {
	return input.filter((item) => {
		if (!isRecord(item)) return true;
		const record = item as Record<string, unknown>;
		const text = responseText(record.content);
		if (record.role === "developer" && text.startsWith('<pi_system_prompt_developer_message id="')) return false;
		return record.role !== "user" || !text.startsWith("# AGENTS.md instructions for ");
	});
}

function reasoningOptions(pi: ExtensionAPI, model: Model<Api>): NativeCompactionRequestOptions["reasoning"] {
	const requested = pi.getThinkingLevel?.();
	if (!requested || requested === "off" || !model.reasoning) return undefined;
	const clamped = clampThinkingLevel(model, requested as ModelThinkingLevel);
	const effort = model.thinkingLevelMap?.[clamped] ?? clamped;
	return effort === null ? undefined : { effort, summary: "auto" };
}

function activeTools(pi: ExtensionAPI) {
	const active = new Set(pi.getActiveTools?.() ?? []);
	return (pi.getAllTools?.() ?? []).filter((tool) => active.has(tool.name));
}

function compactionRequestOptions(pi: ExtensionAPI, model: Model<Api>, settings: CodexNativeSettings): NativeCompactionRequestOptions {
	// Compaction skips the ordinary prompt injection, but uses the same effective effort.
	if (settings.reasoningMode === "persistent") return { reasoning: { effort: PERSISTENT_EFFORT, summary: "auto" } };
	const reasoning = reasoningOptions(pi, model);
	return {
		...(reasoning ? { reasoning } : {}),
	};
}

function compactionInput(
	ctx: ExtensionContext,
	runtime: NativeCompactionRuntime,
	latest: ReturnType<typeof resolveLatestNativeCompactionEntry>,
	envelope: PromptEnvelope | undefined,
	windowMessages?: AgentMessage[],
): { request: NativeCompactionRequestBody; compactedKeptWindow: boolean } | undefined {
	const instructions = envelope?.systemPrompt ?? ctx.getSystemPrompt();
	const promptEnvelope: ResponsesInputItem[] = envelope
		? [
				...envelope.developerMessages.map((message) => ({
					role: "developer",
					content: serializeDeveloperMessage(message),
				})),
				...envelope.contextualUserMessages.map((message) => ({
					role: "user",
					content: [{ type: "input_text", text: message.content }],
				})),
			]
		: [];
	if (windowMessages && !latest.ok) {
		const request = serializeMessagesToCompactRequest({
			model: runtime.currentModel,
			messages: windowMessages,
			instructions,
		});
		return {
			request: {
				...request,
				input: replayWindowCheckpoint(
					recoveryWindow(ctx.sessionManager.getSessionId())?.providerCheckpoint,
					runtime.currentModel,
					[...promptEnvelope, ...request.input],
				),
			},
			compactedKeptWindow: true,
		};
	}
	if (latest.ok) {
		const compactedWindow = cloneWindow(latest.entry.details?.compactedWindow ?? []);
		if (!compactedWindow) return undefined;
		return {
			request: {
				model: runtime.model,
				instructions,
				input: [
					...promptEnvelope,
					...withoutStalePromptEnvelope(compactedWindow),
					...serializeLiveTailToResponsesInput({
						model: runtime.currentModel,
						branchEntries: ctx.sessionManager.getBranch(),
						boundaryIndex: latest.index,
					}),
				],
			},
			compactedKeptWindow: false,
		};
	}

	if (latest.reason === "latest-native-compaction-mismatch") return undefined;
	const session = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
	const request = serializeMessagesToCompactRequest({
		model: runtime.currentModel,
		messages: filterNativeCompactionContextMessages(session.messages),
		instructions,
	});
	return {
		request: { ...request, input: [...promptEnvelope, ...request.input] },
		compactedKeptWindow: true,
	};
}

async function handleBeforeCompact(
	event: Pick<SessionBeforeCompactEvent, "signal" | "customInstructions"> &
		Partial<Pick<SessionBeforeCompactEvent, "preparation">>,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	hooks?: NativeCompactionRuntimeHooks,
	getSettings: (sessionId: string) => CodexNativeSettings = getCodexNativeSettings,
	windowMessages?: AgentMessage[],
) {
	if (ctx.model?.provider !== "openai-codex" || ctx.model.api !== "openai-codex-responses") return undefined;
	if (event.signal.aborted) return { cancel: true };
	if (!windowMessages && contextRecoveryActive(ctx.sessionManager.getSessionId())) return undefined;
	const settings = getSettings(ctx.sessionManager.getSessionId());
	const fallbackCompaction = !windowMessages && settings.fallbackCompaction;
	const portableCompaction = !windowMessages && settings.portableCompaction;
	const branch = windowMessages && recoveryWindow(ctx.sessionManager.getSessionId()) ? [] : ctx.sessionManager.getBranch();
	const prior = resolveLatestNativeCompactionEntry(branch);
	const resolution = await resolveNativeCompactionEnvironment(ctx, hooks);
	if (!resolution.ok) {
		return handleNativeFailure(ctx, `Remote compaction is unavailable (${resolution.reason}).`, fallbackCompaction, prior);
	}
	const runtime = resolution.runtime;
	const latest = resolveLatestNativeCompactionEntry(
		branch,
		{
			provider: runtime.provider,
			api: runtime.api,
			baseUrl: runtime.baseUrl,
		},
	);
	if (!latest.ok && (latest.reason === "latest-native-compaction-mismatch" || requiresNativeReplay(latest))) {
		return handleNativeFailure(
			ctx,
			"Remote compaction cannot reuse the latest checkpoint.",
			fallbackCompaction,
			prior,
		);
	}
	let envelope: PromptEnvelope | undefined;
	try {
		const currentEnvelope = resolveCurrentPromptEnvelope(ctx.sessionManager.getSessionId(), {
			provider: ctx.model?.provider,
			activeTools: pi.getActiveTools(),
			cwd: ctx.cwd,
		});
		if (currentEnvelope.serviceAvailable && !currentEnvelope.envelope) {
			return handleNativeFailure(
				ctx,
				"The current prompt envelope is not available yet.",
				fallbackCompaction,
				latest,
			);
		}
		envelope = currentEnvelope.envelope;
	} catch (error) {
		notify(
			ctx,
			`Current prompt envelope could not be built (${error instanceof Error ? error.message : String(error)}); compaction was cancelled.`,
		);
		return { cancel: true };
	}
	const built = compactionInput(ctx, runtime, latest, envelope, windowMessages);
	if (!built || built.request.input.length === 0) {
		notify(ctx, "Remote compaction had no replayable conversation input; compaction was cancelled.");
		return { cancel: true };
	}
	if (event.customInstructions?.trim()) {
		notify(ctx, "Remote compaction uses the active system prompt and ignores custom /compact guidance.", "warning");
	}
	// A standalone summary cannot fill a gap left by an earlier opaque-only checkpoint.
	const portable =
		portableCompaction && event.preparation && !requiresNativeReplay(latest)
			? await portableSummary({ ...event, preparation: event.preparation }, ctx)
			: undefined;
	const tools = activeTools(pi);
	const context: Context = {
		systemPrompt: built.request.instructions,
		messages: [],
		...(tools.length ? { tools: tools as Context["tools"] } : {}),
	};
	let result: Awaited<ReturnType<typeof executeRemoteCompactionV2>>;
	try {
		result = await executeRemoteCompactionV2({
			runtime,
			modelRegistry: ctx.modelRegistry,
			context,
			promptInput: built.request.input,
			requestOptions: compactionRequestOptions(pi, runtime.currentModel, settings),
			tokensBefore: event.preparation?.tokensBefore ?? ctx.getContextUsage()?.tokens ?? 0,
			sessionId: ctx.sessionManager.getSessionId(),
			signal: event.signal,
		});
	} catch (error) {
		if (event.signal.aborted) return { cancel: true };
		const message = error instanceof Error ? error.message : String(error);
		return handleNativeFailure(
			ctx,
			`Remote compaction failed (${message}).`,
			fallbackCompaction,
			latest,
		);
	}
	if (!result.ok) {
		if (result.reason === "aborted") return { cancel: true };
		return handleNativeFailure(
			ctx,
			`Remote compaction failed (${result.reason}).`,
			fallbackCompaction,
			latest,
		);
	}
	try {
		const details = createNativeCompactionDetails({
			provider: runtime.provider,
			api: runtime.api,
			model: runtime.model,
			baseUrl: runtime.baseUrl,
			compactedWindow: result.replayBody.input.filter(
				(item) => !isRecord(item) || item.type !== "configuration_update",
			),
			compactResponseId: result.responseId,
			createdAt: result.createdAt,
			usage: result.usage,
			requestMeta: {
				tokensBefore: event.preparation?.tokensBefore ?? ctx.getContextUsage()?.tokens ?? 0,
				previousSummaryPresent: Boolean(event.preparation?.previousSummary),
				compactedKeptWindow: built.compactedKeptWindow,
			},
		});
		return {
			compaction: {
				...createNativeCompactionShimResult({
					summary: portable?.summary ?? NATIVE_COMPACTION_SHIM_SUMMARY,
					firstKeptEntryId: event.preparation?.firstKeptEntryId ?? ctx.sessionManager.getLeafId() ?? "",
					tokensBefore: event.preparation?.tokensBefore ?? ctx.getContextUsage()?.tokens ?? 0,
					details,
				}),
				...(portable?.usage ? { usage: portable.usage } : {}),
			},
		};
	} catch {
		return handleNativeFailure(
			ctx,
			"Remote compaction returned an invalid replay window.",
			fallbackCompaction,
			latest,
		);
	}
}

async function handleBeforeProviderRequest(
	event: BeforeProviderRequestEvent,
	ctx: ExtensionContext,
	hooks?: NativeCompactionRuntimeHooks,
) {
	if (ctx.model?.provider !== "openai-codex" || ctx.model.api !== "openai-codex-responses") return undefined;
	const payload = event.payload;
	if (!isRecord(payload)) return undefined;
	const window = recoveryWindow(ctx.sessionManager.getSessionId());
	if (window) {
		if (!window.providerCheckpoint || !Array.isArray(payload.input)) return;
		// Isolated summarization requests must not inherit the main session's encrypted history.
		if (!JSON.stringify(payload.input).includes(`Current window: ${window.id}`)) return;
		try {
			if (payload.model !== ctx.model.id) throw new Error("The request model does not match the selected model");
			return {
				...payload,
				input: replayWindowCheckpoint(window.providerCheckpoint, ctx.model, payload.input),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return blockLostCheckpoint(ctx, payload, `window:${window.id}`, `recovery window checkpoint could not be replayed (${message}).`);
		}
	}
	const branch = ctx.sessionManager.getBranch();
	const latest = resolveLatestNativeCompactionEntry(branch);
	const failed = (reason: string) => {
		const message = `Remote compaction checkpoint could not be replayed (${reason}).`;
		const entry = latest.ok ? latest.entry : latest.latestCompaction;
		if (entry && requiresNativeReplay(latest)) {
			return blockLostCheckpoint(ctx, payload, `checkpoint:${entry.id}`, message);
		}
		if (latest.ok && firstReplayFailure(ctx, `summary:${latest.entry.id}:${reason}`)) {
			notify(ctx, `${message} Using the readable summary.`, "warning");
		}
		return undefined;
	};
	if (!latest.ok) return failed(latest.reason);
	try {
		const resolution = await resolveNativeCompactionEnvironment(ctx, hooks, payload);
		if (!resolution.ok) return failed(resolution.reason);
		const runtime = resolution.runtime;
		const matching = resolveLatestNativeCompactionEntry(branch, {
			provider: runtime.provider,
			api: runtime.api,
			baseUrl: runtime.baseUrl,
		});
		if (!matching.ok) return failed(matching.reason);
		if (!runtime.payload) return failed("missing request payload");
		if (matching.entry.details?.compactedWindow.filter(canonicalCompactionOutput).length !== 1) {
			return failed("invalid checkpoint");
		}
		const rewrite = rewriteResponsesPayloadWithNativeReplay({
			model: runtime.currentModel,
			payload: runtime.payload,
			branchEntries: branch,
			compactionEntry: matching.entry,
		});
		if (rewrite.ok) return rewrite.rewrittenPayload;
		const detail = rewrite.parity?.mismatches.slice(0, 3).join("; ");
		return failed(detail ? `${rewrite.reason}: ${detail}` : rewrite.reason);
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
}

export default function registerNativeCompaction(
	pi: ExtensionAPI,
	hooks?: NativeCompactionRuntimeHooks,
	getSettings: (sessionId: string) => CodexNativeSettings = getCodexNativeSettings,
): void {
	const sessions = new Set<string>();
	const bind = (ctx: ExtensionContext) => {
		sessions.clear();
		sessions.add(ctx.sessionManager.getSessionId());
	};
	pi.on("session_start", (_event, ctx) => bind(ctx));
	pi.on("before_agent_start", (_event, ctx) => bind(ctx));
	const disposeCheckpoint = registerContextCheckpoint(async (ctx, messages, signal) => {
		if (!sessions.has(ctx.sessionManager.getSessionId())) return;
		if (ctx.model?.provider !== "openai-codex" || ctx.model.api !== "openai-codex-responses") return;
		const result = await handleBeforeCompact({ signal }, ctx, pi, hooks, getSettings, messages);
		if (!result?.compaction) throw new Error("Native context checkpoint failed; the outgoing window is intact");
		return JSON.stringify(result.compaction.details);
	});
	pi.on("session_before_compact", async (event, ctx) => {
		if (ctx.model?.provider === "openai-codex" && ctx.model.api === "openai-codex-responses" && event.reason === "manual") {
			const flags = parseManualCodexCompactFlags(event.customInstructions);
			if (flags.codex && flags.localOverride) {
				notify(ctx, "/compact: -codex cannot be combined with -c/--cached or -nc/--not-cached.");
				return { cancel: true };
			}
			if (!flags.codex && flags.localOverride) {
				return undefined;
			}
			if (flags.codex) {
				event = { ...event, customInstructions: flags.strippedInstructions };
			}
		}
		if (ctx.model?.provider === "openai-codex")
			pi.events.emit("pi-codex-native/compaction/v1", {
				version: 1,
				sessionId: ctx.sessionManager.getSessionId(),
				phase: "start",
			});
		try {
			const result = await handleBeforeCompact(event, ctx, pi, hooks, getSettings);
			if (result?.cancel)
				pi.events.emit("pi-codex-native/compaction/v1", {
					version: 1,
					sessionId: ctx.sessionManager.getSessionId(),
					phase: "cancel",
				});
			return result;
		} catch (error) {
			pi.events.emit("pi-codex-native/compaction/v1", {
				version: 1,
				sessionId: ctx.sessionManager.getSessionId(),
				phase: "cancel",
			});
			const message = error instanceof Error ? error.message : String(error);
			notify(ctx, `Remote compaction failed unexpectedly: ${message}`);
			return { cancel: true };
		}
	});
	pi.on("before_provider_request", (event, ctx) => handleBeforeProviderRequest(event, ctx, hooks));
	pi.on("session_compact", (_event, ctx) => {
		clearReportedReplayFailures(ctx.sessionManager.getSessionId());
	});
	pi.on("session_tree", (_event, ctx) => {
		clearReportedReplayFailures(ctx.sessionManager.getSessionId());
	});
	pi.on("session_shutdown", (_event, ctx) => {
		disposeCheckpoint();
		clearReportedReplayFailures(ctx.sessionManager.getSessionId());
	});
}
