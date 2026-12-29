import { getSystemMessageText } from "@earendil-works/pi-ai";
import type { CompactionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isNativeCompactionEntry, type NativeCompactionEntry, type NativeCompactionIdentity, type NativePromptLock } from "./types.ts";

export function savedPromptLock(entry: NativeCompactionEntry): NativePromptLock | undefined {
	if (entry.details?.promptLock) return entry.details.promptLock;
	// Older Pi checkpoints saved the transcript head, not the provider envelope.
	// Recover its text only, never the old tool declarations.
	if (entry.systemMessage) {
		return { version: 1, instructions: getSystemMessageText(entry.systemMessage), leadingInput: [] };
	}
	return undefined;
}

type NativeCompactionEntryMatch = Partial<NativeCompactionIdentity>;

type LatestNativeCompactionResolutionFailureReason =
	| "no-compaction"
	| "latest-compaction-not-native"
	| "latest-native-compaction-mismatch";

type LatestNativeCompactionResolution =
	| {
			ok: true;
			entry: NativeCompactionEntry;
			index: number;
			latestCompactionIndex: number;
	  }
	| {
			ok: false;
			reason: LatestNativeCompactionResolutionFailureReason;
			latestCompactionIndex?: number;
			latestCompaction?: CompactionEntry;
	  };

function entryMatches(entry: NativeCompactionEntry, match: NativeCompactionEntryMatch): boolean {
	const details = entry.details;
	if (!details) {
		return false;
	}

	return (
		(match.provider === undefined || details.provider === match.provider) &&
		(match.api === undefined || details.api === match.api) &&
		(match.model === undefined || details.model === match.model) &&
		(match.baseUrl === undefined || details.baseUrl === match.baseUrl)
	);
}

function isPersistedNativeCompactionEntry(entry: SessionEntry | undefined): entry is NativeCompactionEntry {
	return isNativeCompactionEntry(entry);
}

function findLatestCompactionEntryIndex(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (entries[index]?.type === "compaction") {
			return index;
		}
	}

	return undefined;
}

export function resolveLatestNativeCompactionEntry(
	entries: readonly SessionEntry[],
	match: NativeCompactionEntryMatch = {},
): LatestNativeCompactionResolution {
	const latestCompactionIndex = findLatestCompactionEntryIndex(entries);
	if (latestCompactionIndex === undefined) {
		return {
			ok: false,
			reason: "no-compaction",
		};
	}

	const latestCompaction = entries[latestCompactionIndex];
	if (
		!latestCompaction ||
		latestCompaction.type !== "compaction" ||
		!isPersistedNativeCompactionEntry(latestCompaction)
	) {
		return {
			ok: false,
			reason: "latest-compaction-not-native",
			latestCompactionIndex,
			latestCompaction:
				latestCompaction && latestCompaction.type === "compaction" ? (latestCompaction as CompactionEntry) : undefined,
		};
	}

	if (!entryMatches(latestCompaction, match)) {
		return {
			ok: false,
			reason: "latest-native-compaction-mismatch",
			latestCompactionIndex,
			latestCompaction,
		};
	}

	return {
		ok: true,
		entry: latestCompaction,
		index: latestCompactionIndex,
		latestCompactionIndex,
	};
}
