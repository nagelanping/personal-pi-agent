import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const maxImages = 64;
const maxBase64 = 64 * 1024 * 1024;
const marker = /\[(?:高清|小图|原图)#[a-f0-9]{12}\]/;

export function isPreviewKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
}

export function rememberPreview(previews: Map<string, ImageContent[]>, key: string, images: ImageContent[]): void {
  let count = images.length;
  if (!count || count > maxImages) return;
  let size = 0;
  for (const image of images) {
    if (typeof image.data !== "string" || !image.data || typeof image.mimeType !== "string" || !image.mimeType.startsWith("image/")) return;
    size += image.data.length;
  }
  if (size > maxBase64) return;

  // Keep a contiguous suffix of whole messages. At most 64 cached blocks to visit.
  previews.delete(key);
  for (const [oldKey, batch] of [...previews].reverse()) {
    count += batch.length;
    for (const image of batch) size += image.data.length;
    if (count > maxImages || size > maxBase64) previews.delete(oldKey);
  }
  previews.set(key, images);
}

export function restorePreviews(
  session: Pick<ExtensionContext["sessionManager"], "buildSessionProjection">,
  previews: Map<string, ImageContent[]>,
): void {
  previews.clear();
  const { entries } = session.buildSessionProjection();
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i].sourceEntry;
    if (entry.type !== "custom" || entry.customType !== "image-input-preview") continue;
    const key = entry.data;
    if (!isPreviewKey(key)) continue;
    if (seen.has(key)) {
      previews.delete(key); // A renderer keyed by data cannot distinguish duplicates.
      continue;
    }
    seen.add(key);

    // Pi persists the user message immediately after our message_end entry.
    // /edit may remove the text marker but keep the image. Check provenance in
    // the original text, then use only images that survived the projection.
    const next = entries[i + 1];
    if (next?.sourceEntry.type !== "message" || next.sourceEntry.parentId !== entry.id) continue;
    const original = next.sourceEntry.message;
    if (original.role !== "user" || !Array.isArray(original.content) ||
      !original.content.some(p => p?.type === "text" && typeof p.text === "string" && marker.test(p.text))) continue;
    const [message] = next.messages;
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    rememberPreview(previews, key, message.content.filter(p => p?.type === "image"));
  }
}
