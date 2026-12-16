import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { TuiForegroundColor } from "@luan.sh/pi-libtui";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ContextWindowPreset } from "./protocol/context-window.ts";

export const CODEX_NATIVE_SETTINGS_FILENAME = "pi-codex-native.json";
export const SESSION_SETTINGS_ENTRY_TYPE = "pi-codex-native/session-settings/v1";

export const CODEX_CONTEXT_WINDOWS: Readonly<Record<ContextWindowPreset, number>> = {
	smart: 180_000,
	balanced: 272_000,
	enhanced: 400_000,
	large: 600_000,
	max: 1_000_000,
};

export const CODEX_CONTEXT_COLORS = {
	smart: { hue: "green", shade: 3 },
	balanced: { hue: "cyan", shade: 3 },
	enhanced: { hue: "blue", shade: 4 },
	large: { hue: "magenta", shade: 4 },
	max: { hue: "red", shade: 5 },
} as const satisfies Readonly<Record<ContextWindowPreset, TuiForegroundColor>>;

export function codexContextWindowLabel(preset: ContextWindowPreset): string {
	return `${preset[0]!.toUpperCase()}${preset.slice(1)} (${CODEX_CONTEXT_WINDOWS[preset] / 1_000}k)`;
}

export interface SettingOption<Value extends string = string> {
	readonly value: Value;
	readonly label: string;
	readonly description: string;
	readonly color?: TuiForegroundColor;
}

interface SettingDefinitionBase {
	readonly scope?: "global" | "session";
	readonly category: "behavior" | "tools";
	readonly label: string;
	readonly description: string;
}

export interface BooleanSettingDefinition extends SettingDefinitionBase {
	readonly type: "boolean";
	readonly default: boolean;
}

export interface StringSettingDefinition extends SettingDefinitionBase {
	readonly type: "string";
	readonly default: string;
	readonly presets?: readonly string[];
	readonly validate?: (value: string) => string | undefined;
}

export interface EnumSettingDefinition<Value extends string = string> extends SettingDefinitionBase {
	readonly type: "enum";
	readonly default: Value;
	readonly options: readonly SettingOption<Value>[];
}

export type CodexNativeSettingDefinition =
	| BooleanSettingDefinition
	| StringSettingDefinition
	| EnumSettingDefinition<string>;

function validateNonNegativeIntString(value: string): string | undefined {
	if (!/^\d+$/.test(value.trim())) return "Must be a non-negative integer (seconds).";
	return undefined;
}

export const CODEX_NATIVE_SETTING_DEFINITIONS = {
	contextWindowPreset: {
		label: "Context window",
		description: "Default context window for GPT-5.6 and GPT-6 Astra Codex models.",
		category: "behavior",
		type: "enum",
		default: "balanced",
		options: [
			{
				value: "smart",
				label: "Smart (180k)",
				description: "Best for short coding tasks in the model's smart zone.",
				color: CODEX_CONTEXT_COLORS.smart,
			},
			{
				value: "balanced",
				label: "Balanced (272k)",
				description: "Codex-preferred default window.",
				color: CODEX_CONTEXT_COLORS.balanced,
			},
			{
				value: "enhanced",
				label: "Enhanced (400k)",
				description: "Large tasks that may finish without compaction.",
				color: CODEX_CONTEXT_COLORS.enhanced,
			},
			{
				value: "large",
				label: "Large (600k)",
				description: "Large projects and long-running orchestration.",
				color: CODEX_CONTEXT_COLORS.large,
			},
			{
				value: "max",
				label: "Max (1M)",
				description: "Maximum context; quality may degrade at this size.",
				color: CODEX_CONTEXT_COLORS.max,
			},
		],
	},
	contextAutoUpgrade: {
		label: "Upgrade context",
		description: "Choose when Codex may upgrade through larger context-window tiers.",
		category: "behavior",
		type: "enum",
		default: "never",
		options: [
			{ value: "never", label: "Never", description: "Auto-compact as soon as the selected tier's threshold is met." },
			{
				value: "mid-turn",
				label: "Mid-turn",
				description: "Upgrade during an active tool turn, then allow compaction when the run ends.",
			},
			{ value: "always", label: "Always", description: "Upgrade through Max, ignoring thresholds on lower tiers." },
		],
	},
	textVerbosity: {
		label: "Text verbosity",
		description: "Set the detail level for Codex text responses.",
		category: "behavior",
		type: "enum",
		default: "low",
		options: [
			{ value: "low", label: "Low", description: "Prefer concise responses." },
			{ value: "medium", label: "Medium", description: "Use a balanced level of detail." },
			{ value: "high", label: "High", description: "Prefer detailed responses." },
		],
	},
	fastModeDefault: {
		label: "Fast mode default",
		description: "Start Codex sessions with Fast mode enabled.",
		category: "behavior",
		type: "boolean",
		default: false,
	},
	reasoningMode: {
		scope: "session",
		label: "Reasoning mode (session)",
		description: "Use Pi's thinking level, Ultra delegation on supported models, or Persistent reasoning.",
		category: "behavior",
		type: "enum",
		default: "pi",
		options: [
			{ value: "pi", label: "Use Pi thinking level", description: "Keep the session's normal reasoning effort." },
			{
				value: "ultra",
				label: "Ultra",
				description: "Use the model's multi-agent effort and proactively delegate with subagent when available.",
			},
			{
				value: "persistent",
				label: "Persistent",
				description: "Codex Persistent reasoning; async tools remain independent.",
			},
		],
	},
	autoReasoning: {
		label: "Auto reasoning (Astra)",
		description:
			"Let Astra adjust effort by work phase, never below your starting level; restore it when the run ends.",
		category: "tools",
		type: "boolean",
		default: true,
	},
	portableCompaction: {
		label: "Portable compaction summary",
		description:
			"Generate a readable Pi summary beside each encrypted Codex checkpoint for provider switching. Adds a summarization request.",
		category: "behavior",
		type: "boolean",
		default: false,
	},
	fallbackCompaction: {
		label: "Fallback compaction",
		description: "Use Pi compaction if native remote compaction fails.",
		category: "behavior",
		type: "boolean",
		default: true,
	},
	lunaReserve: {
		label: "Luna Reserve",
		description:
			"After quota exhaustion, switch only when the backend authorizes Reserve. Wait for your next input; restore the original model when ordinary quota returns.",
		category: "behavior",
		type: "boolean",
		default: true,
	},
	cacheDiagnostics: {
		label: "Cache diagnostics",
		description:
			"Show Codex cache status in the footer or also write private diagnostic logs. Default off to avoid duplicating custom footer chips.",
		category: "behavior",
		type: "enum",
		default: "off",
		options: [
			{ value: "off", label: "Off", description: "Disable cache diagnostics." },
			{ value: "status", label: "Status", description: "Show cache status in the Pi footer." },
			{ value: "status-and-log", label: "Status and log", description: "Show status and write private logs." },
		],
	},
	currentTimeReminder: {
		label: "Current time reminders",
		description: "Supply the current UTC time to Codex. Auto enables reminders with Persistent reasoning.",
		category: "behavior",
		type: "enum",
		default: "auto",
		options: [
			{ value: "auto", label: "Auto", description: "Use Codex Persistent defaults." },
			{ value: "on", label: "On", description: "Include time independently of reasoning mode." },
			{ value: "off", label: "Off", description: "Disable reminders, including in Persistent mode." },
		],
	},
	currentTimeReminderIntervalSeconds: {
		label: "Time reminder interval (seconds)",
		description:
			"Non-negative integer seconds between reminders. Zero supplies a reminder before every eligible inference.",
		category: "behavior",
		type: "string",
		default: "1",
		presets: ["0", "1", "5", "15", "30", "60"],
		validate: validateNonNegativeIntString,
	},
	currentTimeReminderDelivery: {
		label: "Time reminder delivery",
		description: "Choose which inference boundaries can receive a reminder; a new context always receives one.",
		category: "behavior",
		type: "enum",
		default: "any_inference",
		options: [
			{ value: "any_inference", label: "Any inference", description: "Deliver whenever the interval is due." },
			{
				value: "after_user_or_tool_output",
				label: "After user or tool output",
				description: "Require new user input or tool output.",
			},
		],
	},
	currentTimeReminderSleep: {
		label: "Sleep with time reminders",
		description: "Auto enables sleep with Persistent defaults. On and Off explicitly override it.",
		category: "behavior",
		type: "enum",
		default: "auto",
		options: [
			{ value: "auto", label: "Auto", description: "Use Codex defaults." },
			{ value: "on", label: "On", description: "Expose sleep with reminders." },
			{ value: "off", label: "Off", description: "Do not expose sleep through reminders." },
		],
	},
	sleepTool: {
		label: "Sleep tool",
		description: "Enable the interruptible sleep feature independently of Persistent.",
		category: "tools",
		type: "boolean",
		default: true,
	},
	sleepToolMode: {
		label: "Sleep tool availability",
		description: "Use model and reminder settings, or expose sleep on every model.",
		category: "tools",
		type: "enum",
		default: "model_driven",
		options: [
			{ value: "model_driven", label: "Model driven", description: "Use the model catalog and reminder settings." },
			{ value: "always_on", label: "Always on", description: "Expose sleep whenever its feature is enabled." },
		],
	},
	sendMessageToUserAsync: {
		label: "Async messages",
		description: "Enable async user messages even when the model catalog does not advertise them. Root agents only.",
		category: "tools",
		type: "boolean",
		default: true,
	},
} as const satisfies Record<string, CodexNativeSettingDefinition>;

type DefinitionMap = typeof CODEX_NATIVE_SETTING_DEFINITIONS;

type ValueOfDefinition<Def> = Def extends { type: "boolean" }
	? boolean
	: Def extends { type: "string" }
		? string
		: Def extends { type: "enum"; options: readonly (infer Opt)[] }
			? Opt extends { value: infer Value extends string }
				? Value
				: never
			: never;

export type CodexNativeSettings = {
	-readonly [Key in keyof DefinitionMap]: ValueOfDefinition<DefinitionMap[Key]>;
};

export type CodexNativeSettingKey = keyof CodexNativeSettings;
export type CacheDiagnosticsMode = CodexNativeSettings["cacheDiagnostics"];

export const CODEX_NATIVE_SETTING_KEYS = Object.keys(
	CODEX_NATIVE_SETTING_DEFINITIONS,
) as readonly CodexNativeSettingKey[];

export const DEFAULT_CODEX_NATIVE_SETTINGS: Readonly<CodexNativeSettings> = Object.freeze(
	Object.fromEntries(
		CODEX_NATIVE_SETTING_KEYS.map((key) => [key, CODEX_NATIVE_SETTING_DEFINITIONS[key].default]),
	) as CodexNativeSettings,
);

type SettingsListener = (settings: Readonly<CodexNativeSettings>) => void | Promise<void>;

interface CachedGlobalSettings {
	path: string;
	mtimeMs: number;
	size: number;
	exists: boolean;
	values: CodexNativeSettings;
}

const listeners = new Set<SettingsListener>();
const sessionOverrides = new Map<string, Partial<CodexNativeSettings>>();
let cachedGlobal: CachedGlobalSettings | undefined;

export function getCodexNativeSettingsPath(agentDir?: string): string {
	return join(agentDir ?? getAgentDir(), CODEX_NATIVE_SETTINGS_FILENAME);
}

export function isCodexNativeSettingKey(value: string): value is CodexNativeSettingKey {
	return Object.prototype.hasOwnProperty.call(CODEX_NATIVE_SETTING_DEFINITIONS, value);
}

function resolveValue<K extends CodexNativeSettingKey>(key: K, raw: unknown): CodexNativeSettings[K] {
	const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
	if (def.type === "boolean") {
		return (typeof raw === "boolean" ? raw : def.default) as CodexNativeSettings[K];
	}
	if (def.type === "string") {
		if (typeof raw === "string") {
			const trimmed = raw.trim();
			if (!("validate" in def) || !def.validate(trimmed)) {
				return trimmed as CodexNativeSettings[K];
			}
		}
		return def.default as CodexNativeSettings[K];
	}
	if (typeof raw === "string" && def.options.some((opt) => opt.value === raw)) {
		return raw as CodexNativeSettings[K];
	}
	return def.default as CodexNativeSettings[K];
}

function resolveRecord(raw: unknown): CodexNativeSettings {
	const record =
		typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const resolved = {} as Record<string, unknown>;
	for (const key of CODEX_NATIVE_SETTING_KEYS) {
		resolved[key] = resolveValue(key, record[key]);
	}
	return resolved as CodexNativeSettings;
}

export function parseCodexNativeSettingInput<K extends CodexNativeSettingKey>(
	key: K,
	input: unknown,
): { ok: true; value: CodexNativeSettings[K] } | { ok: false; error: string } {
	const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
	if (def.type === "boolean") {
		if (typeof input === "boolean") return { ok: true, value: input as CodexNativeSettings[K] };
		if (typeof input === "string") {
			const normalized = input.trim().toLowerCase();
			if (normalized === "true" || normalized === "on" || normalized === "1" || normalized === "yes") {
				return { ok: true, value: true as CodexNativeSettings[K] };
			}
			if (normalized === "false" || normalized === "off" || normalized === "0" || normalized === "no") {
				return { ok: true, value: false as CodexNativeSettings[K] };
			}
		}
		return { ok: false, error: `Expected boolean (true/false or on/off) for "${key}".` };
	}
	if (def.type === "string") {
		const str = typeof input === "number" ? String(input) : typeof input === "string" ? input.trim() : undefined;
		if (str === undefined) return { ok: false, error: `Expected string value for "${key}".` };
		const err = "validate" in def ? def.validate(str) : undefined;
		if (err) return { ok: false, error: `Invalid value for "${key}": ${err}` };
		return { ok: true, value: str as CodexNativeSettings[K] };
	}
	if (typeof input === "string") {
		const trimmed = input.trim();
		const match = def.options.find((opt) => opt.value === trimmed);
		if (match) return { ok: true, value: match.value as CodexNativeSettings[K] };
	}
	const allowed = def.options.map((opt) => opt.value).join(", ");
	return { ok: false, error: `Invalid value for "${key}". Allowed: ${allowed}.` };
}

function readGlobalSettingsFromDisk(filePath: string): CachedGlobalSettings {
	let stats: { mtimeMs: number; size: number } | undefined;
	try {
		const st = statSync(filePath);
		stats = { mtimeMs: st.mtimeMs, size: st.size };
	} catch {
		return {
			path: filePath,
			mtimeMs: 0,
			size: 0,
			exists: false,
			values: { ...DEFAULT_CODEX_NATIVE_SETTINGS },
		};
	}

	if (
		cachedGlobal &&
		cachedGlobal.path === filePath &&
		cachedGlobal.exists &&
		cachedGlobal.mtimeMs === stats.mtimeMs &&
		cachedGlobal.size === stats.size
	) {
		return cachedGlobal;
	}

	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
		return {
			path: filePath,
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			exists: true,
			values: resolveRecord(parsed),
		};
	} catch {
		return {
			path: filePath,
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			exists: true,
			values: { ...DEFAULT_CODEX_NATIVE_SETTINGS },
		};
	}
}

function loadGlobalSettings(agentDir?: string): CodexNativeSettings {
	const filePath = getCodexNativeSettingsPath(agentDir);
	cachedGlobal = readGlobalSettingsFromDisk(filePath);
	return cachedGlobal.values;
}

const WINDOWS_REPLACE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST"]);

function replaceSync(staging: string, target: string): void {
	try {
		renameSync(staging, target);
	} catch (error) {
		if (
			process.platform !== "win32" ||
			!(error instanceof Error) ||
			!("code" in error) ||
			typeof error.code !== "string" ||
			!WINDOWS_REPLACE_CODES.has(error.code)
		)
			throw error;
		// Retry a transient Windows sharing conflict without deleting the last good copy.
		renameSync(staging, target);
	}
}

function writeGlobalSettings(values: CodexNativeSettings, agentDir?: string): void {
	const filePath = getCodexNativeSettingsPath(agentDir);
	const payload: Record<string, unknown> = {};
	for (const key of CODEX_NATIVE_SETTING_KEYS) {
		const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
		if ("scope" in def && def.scope === "session") continue;
		payload[key] = values[key];
	}
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		replaceSync(tmpPath, filePath);
	} catch (error) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// The temporary file may not exist or renaming may have consumed it.
		}
		throw error;
	}
	// Timestamp granularity (notably FAT/exFAT) can make the replaced file look unchanged.
	cachedGlobal = undefined;
	cachedGlobal = readGlobalSettingsFromDisk(filePath);
}

async function notifyListeners(settings: Readonly<CodexNativeSettings>): Promise<void> {
	const snapshot: Readonly<CodexNativeSettings> = { ...settings };
	for (const listener of [...listeners]) {
		await listener(snapshot);
	}
}

export function getCodexNativeSettings(sessionId?: string, agentDir?: string): CodexNativeSettings {
	const base = loadGlobalSettings(agentDir);
	const scoped = sessionId ? sessionOverrides.get(sessionId) : undefined;
	if (!scoped) return { ...base };
	return resolveRecord({ ...base, ...scoped });
}

export async function setCodexNativeSetting<K extends CodexNativeSettingKey>(
	key: K,
	rawValue: unknown,
	options: { sessionId?: string; agentDir?: string } = {},
): Promise<{ ok: true; value: CodexNativeSettings[K]; scope: "global" | "session" } | { ok: false; error: string }> {
	const parsed = parseCodexNativeSettingInput(key, rawValue);
	if (!parsed.ok) return parsed;
	const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
	const scope: "global" | "session" = "scope" in def && def.scope === "session" ? "session" : "global";

	if (scope === "session") {
		if (!options.sessionId) {
			return { ok: false, error: `Setting "${key}" is session-scoped and requires an active session.` };
		}
		const current = sessionOverrides.get(options.sessionId) ?? {};
		sessionOverrides.set(options.sessionId, { ...current, [key]: parsed.value });
		await notifyListeners(getCodexNativeSettings(options.sessionId, options.agentDir));
		return { ok: true, value: parsed.value, scope };
	}

	const next = { ...loadGlobalSettings(options.agentDir), [key]: parsed.value };
	writeGlobalSettings(next, options.agentDir);
	await notifyListeners(getCodexNativeSettings(options.sessionId, options.agentDir));
	return { ok: true, value: parsed.value, scope };
}

export async function resetCodexNativeSettings(
	key?: CodexNativeSettingKey,
	options: { sessionId?: string; agentDir?: string } = {},
): Promise<CodexNativeSettings> {
	if (key) {
		const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
		if ("scope" in def && def.scope === "session") {
			if (options.sessionId) {
				const scoped = sessionOverrides.get(options.sessionId);
				if (scoped) {
					delete scoped[key];
					if (Object.keys(scoped).length === 0) sessionOverrides.delete(options.sessionId);
				}
			}
		} else {
			const next = { ...loadGlobalSettings(options.agentDir), [key]: def.default };
			writeGlobalSettings(next, options.agentDir);
		}
	} else {
		if (options.sessionId) sessionOverrides.delete(options.sessionId);
		writeGlobalSettings({ ...DEFAULT_CODEX_NATIVE_SETTINGS }, options.agentDir);
	}
	const updated = getCodexNativeSettings(options.sessionId, options.agentDir);
	await notifyListeners(updated);
	return updated;
}

export function restoreSessionSettings(sessionId: string, raw: unknown): void {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
	const record = raw as Record<string, unknown>;
	const restored: Partial<CodexNativeSettings> = {};
	for (const key of CODEX_NATIVE_SETTING_KEYS) {
		const def = CODEX_NATIVE_SETTING_DEFINITIONS[key];
		if (!("scope" in def) || def.scope !== "session") continue;
		if (!(key in record)) continue;
		(restored as Record<string, unknown>)[key] = resolveValue(key, record[key]);
	}
	if (Object.keys(restored).length > 0) {
		sessionOverrides.set(sessionId, { ...sessionOverrides.get(sessionId), ...restored });
	}
}

export function clearSessionSettings(sessionId: string): void {
	sessionOverrides.delete(sessionId);
}

export function invalidateCodexNativeSettingsCache(): void {
	cachedGlobal = undefined;
}

export function subscribeCodexNativeSettings(listener: SettingsListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
