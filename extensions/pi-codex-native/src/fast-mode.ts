import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexCompatibility } from "./compatibility.ts";
import {
	type CodexNativeSettings,
	DEFAULT_CODEX_NATIVE_SETTINGS,
	getCodexNativeSettings,
} from "./settings.ts";

const FAST_SERVICE_TIER = "priority";
const FAST_MODE_ENTRY_TYPE = "pi-codex-native/fast-mode/v1";

type State = { enabled: boolean };
type ModelServiceTier = "standard" | "priority";
type ModelWithServiceTier = NonNullable<ExtensionContext["model"]> & { serviceTier?: ModelServiceTier };
// type-boundary: Pi exposes provider payloads without a type; isRecord narrows the payload before mutation.
type UntrustedProviderValue = unknown;
type Payload = Record<string, UntrustedProviderValue>;

function isRecord(value: UntrustedProviderValue): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eligible(ctx: ExtensionContext): boolean {
	return codexCompatibility(ctx.model)?.features.fastMode === true;
}

function fastModeEnabled(ctx: ExtensionContext, state: State): boolean {
	const serviceTier = (ctx.model as ModelWithServiceTier | undefined)?.serviceTier;
	return state.enabled || serviceTier === "priority";
}

function updateStatus(ctx: ExtensionContext, enabled: boolean): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus("codex-native-fast", enabled && eligible(ctx) ? "fast" : undefined);
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info"): void {
	if (!ctx.hasUI) return;
	ctx.ui.notify(message, level);
}

function restoreFastModeFromBranch(ctx: ExtensionContext): boolean | undefined {
	let restored: boolean | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== FAST_MODE_ENTRY_TYPE) continue;
		if (entry.data && typeof entry.data === "object" && "enabled" in entry.data && typeof entry.data.enabled === "boolean") {
			restored = entry.data.enabled;
		}
	}
	return restored;
}

export default function registerFastMode(
	pi: ExtensionAPI,
	getSettings: () => CodexNativeSettings = getCodexNativeSettings,
): {
	toggle(ctx: ExtensionContext): void;
	setEnabled(ctx: ExtensionContext, enabled: boolean): void;
	getStatus(ctx: ExtensionContext): { eligible: boolean; enabled: boolean; forcedByRole: boolean };
	settingsChanged(settings: Readonly<CodexNativeSettings>): void;
	dispose(): void;
} {
	const states = new WeakMap<object, State>();
	let currentContext: ExtensionContext | undefined;
	let defaultEnabled = DEFAULT_CODEX_NATIVE_SETTINGS.fastModeDefault;

	function stateFor(ctx: ExtensionContext): State {
		const key = ctx.sessionManager as object;
		let state = states.get(key);
		if (!state) {
			state = { enabled: restoreFastModeFromBranch(ctx) ?? defaultEnabled };
			states.set(key, state);
		}
		return state;
	}

	function setEnabled(ctx: ExtensionContext, nextEnabled: boolean): void {
		currentContext = ctx;
		if (!eligible(ctx)) {
			notify(ctx, "Fast mode is not supported by the active model", "warning");
			return;
		}
		const state = stateFor(ctx);
		state.enabled = nextEnabled;
		pi.appendEntry(FAST_MODE_ENTRY_TYPE, { enabled: nextEnabled });
		const effective = fastModeEnabled(ctx, state);
		updateStatus(ctx, effective);
		notify(
			ctx,
			state.enabled
				? "Fast mode enabled (active on next request)"
				: effective
					? "Fast mode remains enabled by the active role"
					: "Fast mode disabled (active on next request)",
			"info",
		);
	}

	function toggle(ctx: ExtensionContext): void {
		const state = stateFor(ctx);
		setEnabled(ctx, !state.enabled);
	}

	function getStatus(ctx: ExtensionContext): { eligible: boolean; enabled: boolean; forcedByRole: boolean } {
		const state = stateFor(ctx);
		const forcedByRole = (ctx.model as ModelWithServiceTier | undefined)?.serviceTier === "priority";
		return {
			eligible: eligible(ctx),
			enabled: state.enabled || forcedByRole,
			forcedByRole,
		};
	}

	function syncFromSession(ctx: ExtensionContext): void {
		currentContext = ctx;
		defaultEnabled = getSettings().fastModeDefault;
		const restored = restoreFastModeFromBranch(ctx);
		const state = { enabled: restored ?? defaultEnabled };
		states.set(ctx.sessionManager as object, state);
		updateStatus(ctx, fastModeEnabled(ctx, state));
	}

	pi.on("session_start", (_event, ctx) => {
		syncFromSession(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		syncFromSession(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		currentContext = ctx;
		const state = stateFor(ctx);
		updateStatus(ctx, fastModeEnabled(ctx, state));
	});
	pi.on("before_provider_request", (event, ctx) => {
		currentContext = ctx;
		const state = stateFor(ctx);
		const enabled = fastModeEnabled(ctx, state);
		updateStatus(ctx, enabled);
		if (!eligible(ctx) || !isRecord(event.payload)) return undefined;
		if (enabled) {
			return { ...event.payload, service_tier: FAST_SERVICE_TIER };
		}
		if (event.payload.service_tier === FAST_SERVICE_TIER) {
			const { service_tier: _removed, ...rest } = event.payload;
			return rest;
		}
		return undefined;
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (currentContext?.sessionManager === ctx.sessionManager) currentContext = undefined;
		states.delete(ctx.sessionManager as object);
	});
	return {
		toggle,
		setEnabled,
		getStatus,
		settingsChanged(settings) {
			const changed = settings.fastModeDefault !== defaultEnabled;
			defaultEnabled = settings.fastModeDefault;
			if (!changed || !currentContext) return;
			const state = stateFor(currentContext);
			state.enabled = defaultEnabled;
			updateStatus(currentContext, fastModeEnabled(currentContext, state));
		},
		dispose() {},
	};
}
