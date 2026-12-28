import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Restore only tools we hid, without replacing other extensions' live selections. */
export function modelToolAvailability(pi: ExtensionAPI, availability: (ctx: ExtensionContext) => Record<string, boolean>) {
	const hidden = new Set<string>();
	function refresh(ctx: ExtensionContext) {
		const active = new Set(pi.getActiveTools());
		let changed = false;
		for (const [name, available] of Object.entries(availability(ctx))) {
			if (!available && active.delete(name)) {
				hidden.add(name);
				changed = true;
			} else if (available && hidden.delete(name) && !active.has(name)) {
				active.add(name);
				changed = true;
			}
		}
		if (changed) pi.setActiveTools([...active]);
	}
	pi.on("session_start", (_, ctx) => refresh(ctx));
	pi.on("model_select", (_, ctx) => refresh(ctx));
	pi.on("session_tree", (_, ctx) => {
		// Pi 1.12 replays a recorded loadout before this event. Without a system
		// message it keeps the live tools, so our pending restores still apply.
		if (hidden.size && ctx.sessionManager.getBranch().some(e => e.type === "message" && e.message.role === "system")) {
			hidden.clear();
		}
		refresh(ctx);
	});
	return refresh;
}
