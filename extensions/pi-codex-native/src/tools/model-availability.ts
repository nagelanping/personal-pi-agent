import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Restore only tools we hid, without replacing other extensions' live selections. */
export function modelToolAvailability(pi: ExtensionAPI, name: string) {
	let hidden = false;
	return (available: boolean) => {
		const active = pi.getActiveTools();
		if (!available && active.includes(name)) {
			pi.setActiveTools(active.filter((tool) => tool !== name));
			hidden = true;
		} else if (available && hidden) {
			if (!active.includes(name)) pi.setActiveTools([...active, name]);
			hidden = false;
		}
	};
}
