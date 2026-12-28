import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexCompatibility } from "./compatibility.ts";
import { type CodexNativeSettings, getCodexNativeSettings } from "./settings.ts";

const FAST_MODE_ENTRY_TYPE = "pi-codex-native/fast-mode/v1";
const tiers = { fast: "priority", ultrafast: "ultrafast" } as const;
type Speed = keyof typeof tiers;
type Mode = Speed | "off";
const labels = { fast: "Fast", ultrafast: "Ultra Fast", off: "Standard" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roleMode(ctx: ExtensionContext): Speed | undefined {
	const model = ctx.model;
	if (!model || !("serviceTier" in model)) return undefined;
	if (model.serviceTier === "ultrafast") return "ultrafast";
	return model.serviceTier === "priority" || model.serviceTier === "fast" ? "fast" : undefined;
}

function restoreMode(ctx: ExtensionContext): Mode | undefined {
	let mode: Mode | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== FAST_MODE_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const { mode: saved, enabled } = entry.data;
		if (saved === "fast" || saved === "ultrafast" || saved === "off") mode = saved;
		else if (typeof enabled === "boolean") mode = enabled ? "fast" : "off";
	}
	return mode;
}

export default function registerFastMode(
	pi: ExtensionAPI,
	getSettings: () => CodexNativeSettings = getCodexNativeSettings,
) {
	const selections = new WeakMap<object, Mode | undefined>();
	let currentContext: ExtensionContext | undefined;
	let defaultEnabled = getSettings().fastModeDefault;

	function currentMode(ctx: ExtensionContext): Mode | undefined {
		const key = ctx.sessionManager;
		if (!selections.has(key)) selections.set(key, restoreMode(ctx));
		return codexCompatibility(ctx.model)?.features.fastMode
			? roleMode(ctx) ?? selections.get(key) ?? (defaultEnabled ? "fast" : "off")
			: undefined;
	}

	function refresh(ctx: ExtensionContext): Mode | undefined {
		currentContext = ctx;
		const mode = currentMode(ctx);
		if (ctx.hasUI) ctx.ui.setStatus("codex-native-fast", mode === "off" ? undefined : mode);
		return mode;
	}

	function command(ctx: ExtensionContext, speed: Speed, args: string): void {
		const current = refresh(ctx);
		if (!current) {
			ctx.ui.notify("Fast mode is not supported by the active model", "warning");
			return;
		}
		const arg = args.trim().toLowerCase();
		if (arg === "status" || roleMode(ctx)) {
			ctx.ui.notify(`Codex speed: ${labels[current]}${roleMode(ctx) ? " (active role)" : ""}`, "info");
			return;
		}
		let next: Mode;
		if (!arg || arg === "toggle") next = current === speed ? "off" : speed;
		else if (["on", "true", "1"].includes(arg)) next = speed;
		else if (["off", "false", "0"].includes(arg)) next = "off";
		else if (arg === "fast") next = "fast";
		else if (["ultra", "ultrafast", "ultra fast", "ultra-fast"].includes(arg)) next = "ultrafast";
		else {
			ctx.ui.notify(`Usage: /${speed} [on|off|fast|ultrafast|toggle|status]`, "warning");
			return;
		}
		if (selections.get(ctx.sessionManager) !== next) {
			pi.appendEntry(FAST_MODE_ENTRY_TYPE, { mode: next, enabled: next !== "off" });
			selections.set(ctx.sessionManager, next);
			refresh(ctx);
		}
		ctx.ui.notify(`Codex speed: ${labels[next]} (next request)`, "info");
	}

	function syncFromSession(ctx: ExtensionContext): void {
		defaultEnabled = getSettings().fastModeDefault;
		selections.delete(ctx.sessionManager);
		refresh(ctx);
	}

	pi.on("session_start", (_event, ctx) => syncFromSession(ctx));
	pi.on("session_tree", (_event, ctx) => syncFromSession(ctx));
	pi.on("model_select", (_event, ctx) => { refresh(ctx); });
	pi.on("before_provider_request", (event, ctx) => {
		const mode = refresh(ctx);
		if (!mode || !isRecord(event.payload)) return undefined;
		if (mode !== "off") return { ...event.payload, service_tier: tiers[mode] };
		if (event.payload.service_tier === tiers.fast || event.payload.service_tier === tiers.ultrafast) {
			const { service_tier: _removed, ...rest } = event.payload;
			return rest;
		}
		return undefined;
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.setStatus("codex-native-fast", undefined);
		if (currentContext?.sessionManager === ctx.sessionManager) currentContext = undefined;
		selections.delete(ctx.sessionManager);
	});
	return {
		command,
		describe(ctx: ExtensionContext) {
			const mode = currentMode(ctx);
			return mode ? labels[mode] : undefined;
		},
		settingsChanged(settings: Readonly<CodexNativeSettings>) {
			if (settings.fastModeDefault === defaultEnabled) return;
			defaultEnabled = settings.fastModeDefault;
			if (currentContext) refresh(currentContext);
		},
		dispose() { currentContext = undefined; },
	};
}
