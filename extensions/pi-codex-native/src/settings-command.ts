import {
	getSettingsListTheme,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Input, SettingsList, matchesKey, truncateToWidth, type SettingItem } from "@earendil-works/pi-tui";
import { CONTEXT_WINDOW_PRESETS, type ContextWindowPreset } from "./protocol/context-window.ts";
import {
	CODEX_NATIVE_SETTING_DEFINITIONS,
	CODEX_NATIVE_SETTING_KEYS,
	SESSION_SETTINGS_ENTRY_TYPE,
	clearSessionSettings,
	getCodexNativeSettings,
	getCodexNativeSettingsPath,
	isCodexNativeSettingKey,
	resetCodexNativeSettings,
	restoreSessionSettings,
	setCodexNativeSetting,
	type CodexNativeSettingKey,
	type CodexNativeSettings,
} from "./settings.ts";

export interface CodexCommandActions {
	toggleFastMode(ctx: ExtensionContext): void;
	setFastMode(ctx: ExtensionContext, enabled: boolean): void;
	getFastModeStatus(ctx: ExtensionContext): { eligible: boolean; enabled: boolean; forcedByRole: boolean };
	cycleContextWindow(ctx: ExtensionContext): Promise<void>;
	setContextWindowPreset(ctx: ExtensionContext, preset: ContextWindowPreset): Promise<void>;
	openQuota(ctx: ExtensionContext): Promise<void>;
}

const SUBCOMMANDS = ["get", "reset", "fast", "context", "usage", "help"] as const;
const FAST_MODES = ["on", "off", "toggle", "status"] as const;

function restoreSessionSettingsFromBranch(ctx: ExtensionContext): void {
	const sessionId = ctx.sessionManager.getSessionId();
	clearSessionSettings(sessionId);
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== SESSION_SETTINGS_ENTRY_TYPE) continue;
		restoreSessionSettings(sessionId, entry.data);
	}
}

function persistSessionSetting(pi: ExtensionAPI, key: CodexNativeSettingKey, value: unknown): void {
	pi.appendEntry(SESSION_SETTINGS_ENTRY_TYPE, { [key]: value });
}

function formatSettingDisplayValue(key: CodexNativeSettingKey, value: CodexNativeSettings[CodexNativeSettingKey]): string {
	const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
	if (def.type === "boolean") return value ? "on" : "off";
	return String(value);
}

function buildSettingItems(
	settings: CodexNativeSettings,
	onStringEdit: (key: CodexNativeSettingKey, value: string) => void,
): SettingItem[] {
	return CODEX_NATIVE_SETTING_KEYS.map((key) => {
		const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
		const currentValue = formatSettingDisplayValue(key, settings[key]);
		if (def.type === "boolean") {
			return {
				id: key,
				label: def.label,
				description: def.description,
				currentValue,
				values: ["off", "on"],
			};
		}
		if (def.type === "enum") {
			return {
				id: key,
				label: def.label,
				description: def.description,
				currentValue,
				values: def.options.map((opt) => opt.value),
			};
		}
		// String setting: support cycling presets via submenu input or direct presets
		const presets = "presets" in def ? [...def.presets] : undefined;
		return {
			id: key,
			label: def.label,
			description: def.description,
			currentValue,
			...(presets ? { values: presets } : {}),
			submenu: (current, done) => {
				const input = new Input();
				input.setValue(current);
				let errorMessage: string | undefined;
				return {
					render(width: number): string[] {
						const w = Math.max(20, Math.floor(width));
						const lines = [
							truncateToWidth(`  ${def.label}`, w),
							truncateToWidth(`  ${def.description}`, w),
							"",
							...input.render(w),
						];
						if (errorMessage) {
							lines.push("", truncateToWidth(`  Error: ${errorMessage}`, w));
						}
						lines.push("", truncateToWidth("  Enter to save · Esc to cancel", w));
						return lines;
					},
					invalidate() {
						input.invalidate();
					},
					handleInput(data: string) {
						if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
							done(undefined);
							return;
						}
						if (matchesKey(data, "enter")) {
							const candidate = input.getValue().trim();
							const validationError = "validate" in def ? def.validate(candidate) : undefined;
							if (validationError) {
								errorMessage = validationError;
								return;
							}
							onStringEdit(key, candidate);
							done(candidate);
							return;
						}
						errorMessage = undefined;
						input.handleInput(data);
					},
				};
			},
		};
	});
}

async function openSettingsPanel(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const sessionId = ctx.sessionManager.getSessionId();
	const applyChange = (id: string, rawValue: string): void => {
		if (!isCodexNativeSettingKey(id)) return;
		void setCodexNativeSetting(id, rawValue, { sessionId }).then((result) => {
			if (!result.ok) {
				ctx.ui.notify(result.error, "warning");
				return;
			}
			if (result.scope === "session") {
				persistSessionSetting(pi, id, result.value);
			}
		});
	};

	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		const settings = getCodexNativeSettings(sessionId);
		const items = buildSettingItems(settings, applyChange);
		const list = new SettingsList(
			items,
			Math.min(12, items.length),
			getSettingsListTheme(),
			(id, newValue) => {
				applyChange(id, newValue);
			},
			() => done(),
			{ enableSearch: true },
		);

		return {
			render(width: number): string[] {
				const w = Math.max(20, Math.floor(width));
				const title = theme.fg("accent", "Codex Native Settings");
				const pathHint = theme.fg("dim", `  (${getCodexNativeSettingsPath()})`);
				const header = truncateToWidth(` ${title}${pathHint}`, w);
				const rule = theme.fg("dim", "─".repeat(w));
				return [header, rule, ...list.render(w)];
			},
			invalidate() {
				list.invalidate();
			},
			handleInput(data: string) {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

function formatSettingsSummary(sessionId: string): string {
	const settings = getCodexNativeSettings(sessionId);
	const lines = [
		`Codex Native settings (${getCodexNativeSettingsPath()}):`,
		...CODEX_NATIVE_SETTING_KEYS.map((key) => {
			const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
			const scopeTag = "scope" in def && def.scope === "session" ? " [session]" : "";
			return `  ${key}${scopeTag} = ${formatSettingDisplayValue(key, settings[key])}`;
		}),
	];
	return lines.join("\n");
}

function formatHelp(): string {
	return [
		"Codex Native commands:",
		"  /codex                       Open interactive settings panel",
		"  /codex <key> <value>         Set a setting (persisted to pi-codex-native.json)",
		"  /codex get [key]             Show current setting(s)",
		"  /codex reset [key]           Reset one or all settings to defaults",
		"  /codex fast [on|off|status]  Toggle, set, or inspect Fast mode immediately",
		"  /codex context [preset]      Cycle or set context window (smart|balanced|enhanced|large|max)",
		"  /codex usage                 Open Codex usage and reset credits",
	].join("\n");
}

export function registerCodexSettingsCommand(pi: ExtensionAPI, actions: CodexCommandActions): void {
	pi.on("session_start", (_event, ctx) => {
		restoreSessionSettingsFromBranch(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		restoreSessionSettingsFromBranch(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		clearSessionSettings(ctx.sessionManager.getSessionId());
	});

	pi.registerCommand("codex", {
		description: "Configure pi-codex-native settings, fast mode, context window, and usage",
		getArgumentCompletions(argumentPrefix: string) {
			const trimmed = argumentPrefix.trimStart();
			const parts = trimmed.split(/\s+/);
			const trailingSpace = /\s$/.test(argumentPrefix);

			if (parts.length <= 1 && !trailingSpace) {
				const prefix = parts[0] ?? "";
				const candidates = [...SUBCOMMANDS, ...CODEX_NATIVE_SETTING_KEYS];
				return candidates
					.filter((item) => item.startsWith(prefix))
					.map((item) => ({
						value: item,
						label: item,
						description: isCodexNativeSettingKey(item)
							? CODEX_NATIVE_SETTING_DEFINITIONS[item].label
							: undefined,
					}));
			}

			const first = parts[0] ?? "";
			const valuePrefix = trailingSpace ? "" : (parts[1] ?? "");

			if (first === "fast") {
				return FAST_MODES.filter((m) => m.startsWith(valuePrefix)).map((m) => ({
					value: `fast ${m}`,
					label: m,
				}));
			}

			if (first === "context") {
				return CONTEXT_WINDOW_PRESETS.filter((p) => p.startsWith(valuePrefix)).map((p) => ({
					value: `context ${p}`,
					label: p,
				}));
			}

			if (first === "get" || first === "reset") {
				return CODEX_NATIVE_SETTING_KEYS.filter((k) => k.startsWith(valuePrefix)).map((k) => ({
					value: `${first} ${k}`,
					label: k,
				}));
			}

			if (isCodexNativeSettingKey(first)) {
				const def = CODEX_NATIVE_SETTING_DEFINITIONS[first];
				const values =
					def.type === "boolean"
						? ["true", "false"]
						: def.type === "enum"
							? def.options.map((o) => o.value)
							: "presets" in def
								? [...def.presets]
								: [];
				return values
					.filter((v) => v.startsWith(valuePrefix))
					.map((v) => ({
						value: `${first} ${v}`,
						label: v,
					}));
			}

			return null;
		},
		async handler(args: string, ctx: ExtensionCommandContext) {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sessionId = ctx.sessionManager.getSessionId();

			if (tokens.length === 0) {
				if (ctx.hasUI) {
					await openSettingsPanel(pi, ctx);
				} else {
					ctx.ui.notify(formatSettingsSummary(sessionId), "info");
				}
				return;
			}

			const [head, ...rest] = tokens;
			if (head === "help" || head === "-h" || head === "--help") {
				ctx.ui.notify(formatHelp(), "info");
				return;
			}

			if (head === "fast") {
				const arg = rest[0]?.toLowerCase();
				if (!arg || arg === "toggle") {
					actions.toggleFastMode(ctx);
					return;
				}
				if (arg === "on" || arg === "true" || arg === "1") {
					actions.setFastMode(ctx, true);
					return;
				}
				if (arg === "off" || arg === "false" || arg === "0") {
					actions.setFastMode(ctx, false);
					return;
				}
				if (arg === "status") {
					const status = actions.getFastModeStatus(ctx);
					const label = !status.eligible
						? "Fast mode: unsupported by active model"
						: status.enabled
							? status.forcedByRole
								? "Fast mode: on (active role)"
								: "Fast mode: on"
							: "Fast mode: off";
					ctx.ui.notify(label, "info");
					return;
				}
				ctx.ui.notify(`Invalid /codex fast option "${rest[0]}". Allowed: on, off, toggle, status.`, "warning");
				return;
			}

			if (head === "usage") {
				await actions.openQuota(ctx);
				return;
			}

			if (head === "context") {
				const target = rest[0];
				if (!target) {
					await actions.cycleContextWindow(ctx);
					return;
				}
				if (!(CONTEXT_WINDOW_PRESETS as readonly string[]).includes(target)) {
					ctx.ui.notify(
						`Invalid context window preset "${target}". Allowed: ${CONTEXT_WINDOW_PRESETS.join(", ")}.`,
						"warning",
					);
					return;
				}
				await actions.setContextWindowPreset(ctx, target as ContextWindowPreset);
				return;
			}

			if (head === "get") {
				const target = rest[0];
				if (!target) {
					ctx.ui.notify(formatSettingsSummary(sessionId), "info");
					return;
				}
				if (!isCodexNativeSettingKey(target)) {
					ctx.ui.notify(`Unknown setting "${target}".`, "warning");
					return;
				}
				const current = getCodexNativeSettings(sessionId)[target];
				ctx.ui.notify(`${target} = ${formatSettingDisplayValue(target, current)}`, "info");
				return;
			}

			if (head === "reset") {
				const target = rest[0];
				if (target && !isCodexNativeSettingKey(target)) {
					ctx.ui.notify(`Unknown setting "${target}".`, "warning");
					return;
				}
				await resetCodexNativeSettings(target as CodexNativeSettingKey | undefined, { sessionId });
				if (!target || target === "reasoningMode") {
					persistSessionSetting(pi, "reasoningMode", getCodexNativeSettings(sessionId).reasoningMode);
				}
				ctx.ui.notify(
					target ? `Reset "${target}" to default.` : "Reset all Codex Native settings to defaults.",
					"info",
				);
				return;
			}

			if (isCodexNativeSettingKey(head)) {
				const rawValue = rest.join(" ");
				if (!rawValue) {
					const current = getCodexNativeSettings(sessionId)[head];
					ctx.ui.notify(`${head} = ${formatSettingDisplayValue(head, current)}`, "info");
					return;
				}
				const result = await setCodexNativeSetting(head, rawValue, { sessionId });
				if (!result.ok) {
					ctx.ui.notify(result.error, "warning");
					return;
				}
				if (result.scope === "session") {
					persistSessionSetting(pi, head, result.value);
				}
				const scopeLabel = result.scope === "session" ? " (this session)" : " (saved)";
				ctx.ui.notify(
					`Set ${head} = ${formatSettingDisplayValue(head, result.value)}${scopeLabel}`,
					"info",
				);
				return;
			}

			ctx.ui.notify(`Unknown /codex subcommand or setting "${head}". Try "/codex help".`, "warning");
		},
	});
}
