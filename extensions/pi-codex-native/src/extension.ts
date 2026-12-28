import { registerQuotaManagement } from "./quota/extension.ts";
import { registerAutoReasoning } from "./tools/change-reasoning/definition.ts";
import { registerConversationTools } from "./tools/conversation.ts";
import { registerModelToolPolicy } from "./contributions/model-tool-policy.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerNativeCompaction from "./compaction/index.ts";
import { applyCodexCompatibility } from "./compatibility.ts";
import registerContextWindow from "./context-window.ts";
import { subscribeCodexNativeSettings } from "./settings.ts";
import { registerCodexSettingsCommand } from "./settings-command.ts";
import { type CodexDiagnosticsController, createCodexDiagnosticsController } from "./diagnostics/controller.ts";
import registerFastMode from "./fast-mode.ts";
import { registerCodexPromptPayloadAdapter } from "./prompt-payload-adapter.ts";
import { registerOpenAICodexProvider } from "./provider/provider.ts";
import type { CodexProviderRuntime } from "./provider/runtime.ts";
import { registerTextVerbosity } from "./provider/text-verbosity.ts";
import { createWebRunTool, supportsWebRun } from "./tools/web-run/definition.ts";
import { modelToolAvailability } from "./tools/model-availability.ts";
import { registerWebCitations } from "./ui/web-citations.ts";
import { registerReasoningFooter } from "./ui/reasoning-footer.ts";
import { registerAudio } from "./audio.ts";
import { Type } from "typebox";

function reportDiagnosticsFailure(ctx: ExtensionContext, action: string, error: unknown): void {
	if (!ctx.hasUI) return;
	try {
		ctx.ui.notify(
			`Codex cache diagnostics could not ${action}: ${error instanceof Error ? error.message : String(error)}`,
			"warning",
		);
	} catch {
		// Optional diagnostics must not affect provider lifecycle.
	}
}

export function registerCodexNativeLifecycle(
	pi: Pick<ExtensionAPI, "on">,
	runtime: Pick<CodexProviderRuntime, "startSession" | "selectModel" | "shutdownSession">,
	diagnostics: CodexDiagnosticsController,
): { settingsChanged(refreshTools?: (ctx: ExtensionContext) => void): Promise<void> } {
	let currentContext: ExtensionContext | undefined;
	const configureDiagnostics = async (ctx: ExtensionContext, action: string): Promise<void> => {
		try {
			await diagnostics.configure(ctx);
		} catch (error) {
			reportDiagnosticsFailure(ctx, action, error);
		}
	};
	pi.on("cache_warming_decision", (_event, ctx) => {
		// Codex cannot honor Pi's one-token warming cap; do not advance its live response chain.
		if (ctx.model?.provider === "openai-codex") return { action: "stop" };
		return undefined;
	});
	pi.on("session_start", async (_event, ctx) => {
		currentContext = ctx;
		runtime.startSession(ctx);
		await configureDiagnostics(ctx, "start");
	});
	pi.on("model_select", async (_event, ctx) => {
		currentContext = ctx;
		runtime.selectModel(ctx);
		await configureDiagnostics(ctx, "reconfigure");
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		currentContext = undefined;
		try {
			await diagnostics.shutdown();
		} catch (error) {
			reportDiagnosticsFailure(ctx, "stop", error);
		} finally {
			runtime.shutdownSession(ctx);
		}
	});
	return {
		async settingsChanged(refreshTools) {
			if (!currentContext) return;
			refreshTools?.(currentContext);
			await configureDiagnostics(currentContext, "reconfigure");
		},
	};
}

export default function codexNativeExtension(pi: ExtensionAPI): void {
	const listen = registerAudio(pi);
	pi.registerTool({
		name: "read_audio",
		label: "Listen to audio",
		description: "Listen directly to a local WAV, MP3, M4A, WebM or Ogg recording. Sends the recording to the model. Prefer native listening for audio questions; use available ASR for transcription when appropriate. Only send recordings the user wants analyzed; respect local-only requests.",
		parameters: Type.Object({ path: Type.String() }),
		async execute(_id, { path }, signal, _update, ctx) {
			const text = await listen(ctx, path, signal);
			return { content: [{ type: "text", text }], details: undefined };
		},
	});
	registerWebCitations(pi);
	const unregisterPromptPayloadAdapter = registerCodexPromptPayloadAdapter();
	const unregisterModelToolPolicy = registerModelToolPolicy(pi);
	const quota = registerQuotaManagement(pi);
	const webRunTool = createWebRunTool();

	const runtime = registerOpenAICodexProvider(pi);
	let applyingModelCompatibility = false;
	const applyModelCompatibility = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		if (applyingModelCompatibility || !ctx.model) return;
		const model = applyCodexCompatibility(ctx.model);
		if (!model || model === ctx.model) return;
		applyingModelCompatibility = true;
		try {
			await pi.setModel(model);
		} finally {
			applyingModelCompatibility = false;
		}
	};
	pi.on("session_start", applyModelCompatibility);
	pi.on("model_select", applyModelCompatibility);
	const diagnostics = createCodexDiagnosticsController(runtime);
	pi.registerTool(webRunTool);
	const refreshWebRun = modelToolAvailability(pi, webRunTool.name);
	pi.on("session_start", (_, ctx) => refreshWebRun(supportsWebRun(ctx.model)));
	pi.on("model_select", (_, ctx) => refreshWebRun(supportsWebRun(ctx.model)));
	const contextWindow = registerContextWindow(pi);
	registerNativeCompaction(pi, {
		resetTransportAfterCompaction: (sessionId) => runtime.resetTransportAfterCompaction(sessionId),
		startCompactionPrewarm: (input) => runtime.startCompactionPrewarm(input),
	});
	const fastMode = registerFastMode(pi);
	registerTextVerbosity(pi);
	const lifecycle = registerCodexNativeLifecycle(pi, runtime, diagnostics);
	registerCodexSettingsCommand(pi, {
		fastMode: fastMode.command,
		speed: fastMode.describe,
		allowance: quota.summary,
		cycleContextWindow: (ctx) => contextWindow.cycle(ctx),
		setContextWindowPreset: (ctx, preset) => contextWindow.setPreset(ctx, preset),
		openQuota: (ctx) => quota.open(ctx),
	});
	// Restore branch-specific settings before computing the active tools.
	const refreshReasoning = registerAutoReasoning(pi);
	const refreshConversation = registerConversationTools(pi);
	registerReasoningFooter(pi);
	const unsubscribeSettings = subscribeCodexNativeSettings(async (settings) => {
		fastMode.settingsChanged(settings);
		await contextWindow.settingsChanged(settings);
		await lifecycle.settingsChanged(ctx => {
			refreshReasoning(ctx);
			refreshConversation(ctx);
		});
	});
	pi.on("session_shutdown", () => {
		unregisterPromptPayloadAdapter();
		unregisterModelToolPolicy();
		fastMode.dispose();
		contextWindow.dispose();
		quota.dispose();
		unsubscribeSettings();
	});
}
