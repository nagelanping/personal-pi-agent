import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCodexNativeSettings, subscribeCodexNativeSettings } from "../settings.ts";
import { ultraEffort } from "../provider/ultra-mode.ts";

// Pi owns the thinking level and the footer. Publish only Codex's override.
export function registerReasoningFooter(pi: ExtensionAPI): void {
	const key = "codex-native-reasoning";
	let current: ExtensionContext | undefined;
	function refresh(_event: unknown, ctx: ExtensionContext) {
		current = ctx;
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		const model = ctx.model;
		const mode = getCodexNativeSettings(ctx.sessionManager.getSessionId()).reasoningMode;
		let label: string | undefined;
		if (model?.provider === "openai-codex" && model.api === "openai-codex-responses") {
			const effort = mode === "ultra" && ultraEffort(model.id);
			if (effort) label = `ultra (${effort})`;
			if (mode === "persistent") label = mode;
		}
		ctx.ui.setStatus(key, label);
	}
	pi.on("session_start", refresh);
	pi.on("session_tree", refresh);
	pi.on("model_select", refresh);
	const unsubscribe = subscribeCodexNativeSettings(() => { if (current) refresh(undefined, current); });
	pi.on("session_shutdown", (_event, ctx) => {
		unsubscribe();
		current = undefined;
		if (ctx.mode === "tui" && ctx.hasUI) ctx.ui.setStatus(key, undefined);
	});
}
