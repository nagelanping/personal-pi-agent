import type { CodexNativeSettings } from "../settings.ts";

// Codex serializes Persistent as "disabled", not Pi's "off" or a literal "persistent".
export const PERSISTENT_EFFORT = "disabled";

// codex-rs/models-manager/models.json @ 966b4b19. Do not infer capabilities
// from an arbitrary future model's major version or a provider prefix.
const asyncQuestions = new Set(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"]);
const effortUpdates = new Set([...asyncQuestions, "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra"]);
const clocks = new Set([...effortUpdates, "gpt-6-sol", "gpt-6-luna"]);

export function supportsEffortUpdates(model: string, compat?: unknown): boolean {
	if (compat && typeof compat === "object" && "supportsMidConvoEffort" in compat &&
		typeof compat.supportsMidConvoEffort === "boolean") return compat.supportsMidConvoEffort;
	return effortUpdates.has(model.split("/").at(-1)!);
}

export function supportsAutoReasoning(model: string, compat?: unknown): boolean {
	const id = model.split("/").at(-1)!;
	return id.endsWith("-astra") && supportsEffortUpdates(id, compat);
}

export function utcTime(now: number): string {
	return `${new Date(now).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export function timeRemindersEnabled(
	settings: Pick<CodexNativeSettings, "reasoningMode" | "currentTimeReminder">,
): boolean {
	return (
		settings.currentTimeReminder === "on" ||
		(settings.currentTimeReminder === "auto" && settings.reasoningMode === "persistent")
	);
}
export function conversationToolAllowed(
	name: string,
	model: string,
	nonRoot: boolean,
	settings: CodexNativeSettings,
): boolean {
	const id = model.split("/").at(-1)!;
	const reminders = timeRemindersEnabled(settings);
	switch (name) {
		case "request_user_input_async":
			return !nonRoot && settings.sendMessageToUserAsync && asyncQuestions.has(id);
		case "send_message_to_user_async":
			return !nonRoot && settings.sendMessageToUserAsync;
		case "clock__curr_time":
			return reminders || clocks.has(id);
		case "clock__sleep":
			return (
				settings.sleepTool &&
				(settings.sleepToolMode === "always_on" ||
					(reminders
						? settings.currentTimeReminderSleep === "on" ||
							(settings.currentTimeReminderSleep === "auto" &&
								settings.currentTimeReminder === "auto" &&
								settings.reasoningMode === "persistent")
						: clocks.has(id)))
			);
		default:
			return true;
	}
}
export function validReminderInterval(seconds: string): boolean {
	return /^\d+$/.test(seconds) && BigInt(seconds) <= 18446744073709551615n;
}
export function reminderIntervalMilliseconds(seconds: string): bigint {
	if (!validReminderInterval(seconds))
		throw new Error("Time reminder interval must be an integer from 0 through 18446744073709551615 seconds");
	return BigInt(seconds) * 1000n;
}
