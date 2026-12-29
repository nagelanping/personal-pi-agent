import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { safeLine } from "../../ui/terminal-text.ts";
import { resolveWebRunBinary } from "./native.ts";

// A build belongs to the Pi profile, not to the session that started it.
const key = Symbol.for("pi-codex-native/web-run/startup");
interface Startup {
	controller: AbortController;
	warning?: string;
	notify?: (message: string) => void;
}
const host = globalThis as typeof globalThis & { [key]?: Map<string, Startup> };

export function registerWebRunStartup(pi: Pick<ExtensionAPI, "on">, prepare = resolveWebRunBinary): void {
	const profiles = host[key] ??= new Map<string, Startup>();
	let profile: string | undefined;
	pi.on("session_start", (event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		profile = getAgentDir();
		const state: Startup = profiles.get(profile) ?? { controller: new AbortController() };
		profiles.set(profile, state);
		state.notify = message => ctx.ui.notify(message, "warning");
		if (event.reason !== "startup" && event.reason !== "reload") return;

		// Don't delay session_start. A simultaneous web__run joins the same install.
		void prepare({ signal: state.controller.signal }).then(() => {
			delete state.warning;
		}, error => {
			if (!state.notify || state.controller.signal.aborted) return;
			const detail = safeLine(error instanceof Error ? error.message : String(error));
			const summary = detail.length > 400 ? `${detail.slice(0, 180)}…${detail.slice(-220)}` : detail;
			const message = `web__run unavailable: ${summary}`;
			if (state.warning === message) return;
			state.warning = message;
			try {
				state.notify(message);
			} catch {
				console.warn(message);
			}
		});
	});
	pi.on("session_shutdown", event => {
		if (profile === undefined) return;
		const state = profiles.get(profile);
		if (!state) return;
		delete state.notify;
		if (event.reason === "quit") {
			state.controller.abort();
			profiles.delete(profile);
		}
	});
}
