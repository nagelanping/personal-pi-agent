import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const formats = new Map(Object.entries({
	".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
	".webm": "audio/webm", ".ogg": "audio/ogg",
}));
const limit = 50 * 1024 * 1024;

function supported(ctx: ExtensionContext) {
	const model = ctx.model;
	return model?.provider === "openai-codex" &&
		(model.id === "gpt-6.3-astra" || model.input?.some(kind => String(kind) === "audio"));
}

// Reject obvious mismatches before uploading. Container signatures do not validate codecs.
function matchesHeader(bytes: Buffer, mime: string) {
	const tag = (offset: number, length: number) => bytes.toString("latin1", offset, offset + length);
	switch (mime) {
		case "audio/wav": return ["RIFF", "RF64", "RIFX"].includes(tag(0, 4)) && tag(8, 4) === "WAVE";
		case "audio/mpeg": return tag(0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
		case "audio/mp4": return tag(4, 4) === "ftyp";
		case "audio/webm": return bytes.length >= 4 && bytes.readUInt32BE() === 0x1a45dfa3;
		case "audio/ogg": return tag(0, 4) === "OggS";
		default: return false;
	}
}

async function snapshot(path: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const mime = formats.get(extname(path).toLowerCase());
	if (!mime) throw new Error("Expected WAV, MP3, M4A, WebM or Ogg audio.");
	const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = await file.stat();
		if (!stat.isFile() || !stat.size) throw new Error("Expected a nonempty audio file.");
		if (stat.size > limit) throw new Error("Audio exceeds 50 MiB. Use a shorter clip.");
		signal?.throwIfAborted();
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset));
			if (!bytesRead) throw new Error("Audio file changed while reading.");
			offset += bytesRead;
		}
		signal?.throwIfAborted();
		if (!matchesHeader(bytes, mime)) throw new Error(`File header does not match ${mime}.`);
		const key = createHash("sha256").update(mime).update(bytes).digest("hex");
		return { key, mime, bytes };
	} finally {
		await file.close();
	}
}

export function registerAudio(pi: ExtensionAPI) {
	// Pi persists only the visible text. Never resolve paths from replayed messages.
	const clips = new Map<string, string>();
	const recordings = new Map<string, string>();
	let generation = 0;
	let used = 0;
	async function attach(name: string, cwd: string, question?: string, signal?: AbortSignal) {
		const fromHome = name.startsWith("~/") || name.startsWith(`~${sep}`);
		const path = fromHome ? resolve(homedir(), `.${name.slice(1)}`) : resolve(cwd, name);
		const started = generation;
		const { key, mime, bytes } = await snapshot(path, signal);
		signal?.throwIfAborted();
		if (started !== generation) throw new Error("Audio session ended.");
		let url = recordings.get(key);
		if (!url) {
			if (used + bytes.length > limit) throw new Error("Session audio limit exceeded (50 MiB).");
			url = `data:${mime};base64,${bytes.toString("base64")}`;
			recordings.set(key, url);
			used += bytes.length;
		}
		const marker = `[audio ${randomUUID()}: ${basename(path)}]`;
		const text = question ? `${marker}\n${question}` : marker;
		clips.set(text, url);
		return text;
	}
	let hidden = false;
	const refresh = (ctx: ExtensionContext) => {
		const active = pi.getActiveTools();
		if (!supported(ctx) && active.includes("read_audio")) {
			hidden = true;
			pi.setActiveTools(active.filter(name => name !== "read_audio"));
		} else if (supported(ctx) && hidden) {
			hidden = false;
			if (!active.includes("read_audio")) pi.setActiveTools([...active, "read_audio"]);
		}
	};
	pi.on("session_start", (_, ctx) => refresh(ctx));
	pi.on("model_select", (_, ctx) => refresh(ctx));
	pi.on("session_shutdown", () => {
		generation++;
		recordings.clear();
		clips.clear();
		used = 0;
	});
	pi.registerCommand("audio", {
		description: 'Send native Astra audio: /audio "file name.wav" [question]',
		async handler(args, ctx) {
			try {
				if (!supported(ctx)) throw new Error("Select openai-codex/gpt-6.3-astra first.");
				if (!ctx.isIdle()) throw new Error("Wait for the current turn to finish.");
				const match = /^(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:\s+([\s\S]+))?$/.exec(args.trim().replace(/^@/, ""));
				if (!match) throw new Error('Usage: /audio "path to file.wav" [question]');
				const name = match[1] ?? match[2] ?? match[3];
				pi.sendUserMessage(await attach(name, ctx.cwd, match[4] ?? "Describe this audio."));
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!clips.size || !supported(ctx) || !payload || typeof payload !== "object" ||
			!("input" in payload) || !Array.isArray(payload.input)) return;
		for (const item of payload.input) {
			if (item?.type === "function_call_output" && typeof item.output === "string") {
				const url = clips.get(item.output);
				if (url) item.output = [{ type: "input_audio", audio_url: url }];
				continue;
			}
			if (item?.role !== "user" || !Array.isArray(item.content)) continue;
			const [part] = item.content;
			if (item.content.length !== 1 || part?.type !== "input_text") continue;
			const url = clips.get(part.text);
			if (url) item.content = [part, { type: "input_audio", audio_url: url }];
		}
	});
	return async (ctx: ExtensionContext, path: string, signal?: AbortSignal) => {
		if (!supported(ctx)) throw new Error("This model cannot receive native audio.");
		return attach(path.replace(/^@/, ""), ctx.cwd, undefined, signal);
	};
}
