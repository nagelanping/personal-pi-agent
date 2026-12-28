import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { CustomEditor, formatDimensionNote, getAgentDir, type ExtensionAPI, type ExtensionContext, type InputEvent, type InputEventResult } from "@earendil-works/pi-coding-agent";
import { Container, getImageDimensions, Image, type ImageDimensions, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import { imageFromBytes, maxBytes, maxPixels, readClipboard } from "./clipboard.ts";
import { encodeAttachment } from "./encode.ts";
import { isPreviewKey, rememberPreview, restorePreviews } from "./history.ts";
import { imagePaths } from "./paths.ts";
import { createImageStore } from "./store.ts";

// Recognize expired legacy markers too: never submit them as a new attachment.
const marker = /\[(路径|高清|小图|原图)#([a-f0-9]{12})\]/g;
const pasteStart = "\x1b[200~", pasteEnd = "\x1b[201~";
const cacheLimit = 64 * 1024 * 1024;
const previewKey = "image-input-preview";
const draftId = () => randomBytes(6).toString("hex");
type Source = ImageContent & { dimensions: ImageDimensions };
type Draft = {
  image?: Source;
  file?: string;
  savedPath?: string;
  submitted?: boolean;
  delivery?: "路径" | "高清" | "小图";
  scale?: { slot: number; promptLength: number; originalWidth: number; originalHeight: number; width: number; height: number };
};

// Pi can consume commands before input hooks run. A Unix path like /tmp/a.png
// or /a.png is not a slash command.
function isCommand(text: string) {
  return /^(?:!|\/[\p{L}\p{N}_:-]+(?:\s|$))/u.test(text.trimStart());
}

function snapshot(source: string | ImageContent): Draft {
  const file = typeof source === "string" ? source : undefined;
  if (file) {
    const stat = statSync(file);
    if (!stat.isFile()) throw Error("图片路径不是普通文件。");
    if (stat.size > maxBytes) return { file };
  }
  const image = typeof source === "string" ? imageFromBytes(readFileSync(source)) : source;
  const dimensions = getImageDimensions(image.data, image.mimeType);
  if (!dimensions?.widthPx || !dimensions.heightPx) throw Error("无法识别图片尺寸。");
  if (dimensions.widthPx * dimensions.heightPx > maxPixels) {
    if (file) return { file };
    throw Error("剪贴板图片超过 4000 万像素。");
  }
  return { file, image: { ...image, dimensions } };
}

export function register(pi: ExtensionAPI, clipboard = readClipboard, encode = encodeAttachment,
  store = createImageStore(join(getAgentDir(), "image-input"))) {
  let editor: ImageEditor | undefined;
  let factory: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
  const drafts = new Map<string, Draft>();
  const previews = new Map<string, ImageContent[]>();
  let invertPreviews = false;
  let generation = 0;
  let processing = Promise.resolve();

  // The host rebuilds entries on expansion, but not when /settings changes
  // image visibility or width. Retain Pi's Image widgets between those changes.
  function previewImages(title: string, color: (s: string) => string, source: Source | string, expanded = false) {
    let view: Container | undefined;
    let lastLayout: number | "hidden" | "collapsed" | undefined;
    let lastImages: ImageContent[] | undefined;
    const draft = typeof source === "string" ? undefined : [source];
    return {
      render(width: number) {
        const sent = typeof source === "string";
        const images = sent ? previews.get(source) : draft;
        if (!images || !editor) {
          view = lastImages = undefined;
          return [];
        }
        const terminal = pi.getSettings().terminal;
        const layout = terminal?.showImages === false ? "hidden"
          : sent && expanded === invertPreviews ? "collapsed"
          : Math.max(1, Math.floor(terminal?.imageWidthCells ?? 60));
        if (!view || lastLayout !== layout || (typeof layout === "number" && lastImages !== images)) {
          lastLayout = layout;
          lastImages = typeof layout === "number" ? images : undefined;
          view = new Container();
          const hint = sent && layout !== "hidden" ? ` · F9 ${layout === "collapsed" ? "展开" : "收起"}` : "";
          view.addChild(new TruncatedText(color((sent ? `图片 × ${images.length}` : title) + hint)));
          if (typeof layout === "number") {
            for (const image of images) {
              view.addChild(new Image(image.data, image.mimeType, { fallbackColor: color }, {
                maxWidthCells: layout, maxHeightCells: 16,
              }));
            }
          }
        }
        return view.render(width);
      },
      invalidate() { view = lastImages = undefined; },
    };
  }

  function reserve(text: string, submitted = true) {
    for (const [, , id] of text.matchAll(marker)) {
      const image = drafts.get(id);
      if (image && !image.delivery) image.submitted = submitted;
    }
  }

  class ImageEditor extends CustomEditor {
    private drop?: string;
    private pending?: { abort: AbortController; keys: string[] };
    private shown?: string;
    ui!: ExtensionContext["ui"];
    cwd!: string;
    keys!: ConstructorParameters<typeof CustomEditor>[2];

    // Pi records compaction queue text here, potentially long before input.
    override addToHistory(text: string) {
      if (!isCommand(text)) reserve(text);
      super.addToHistory(text);
    }

    private attach(sources: string[] | ImageContent[], prefix?: string) {
      try {
        if (sources.length > 12) throw new Error();
        const text = this.getExpandedText();
        const current = [...text.matchAll(marker)];
        const mode = current[0]?.[1] ?? (typeof sources[0] === "string" ? "路径" : "高清");
        let total = 0;
        const batch = sources.map(source => {
          const attachment = snapshot(source);
          total += attachment.image?.data.length ?? 0;
          if (total > cacheLimit) throw Error("附件合计超过 64 MiB。");
          return { key: draftId(), attachment };
        });
        // Reclaim abandoned drafts under pressure, never evict pending input.
        for (const draft of drafts.values()) total += draft.image?.data.length ?? 0;
        const keep = new Set(current.map(m => m[2]));
        const full = () => total > cacheLimit || drafts.size + batch.length > 64;
        for (const [key, draft] of drafts) {
          if (!full()) break;
          if (draft.submitted || keep.has(key)) continue;
          drafts.delete(key);
          total -= draft.image?.data.length ?? 0;
        }
        if (full()) return this.ui.notify("未附图：草稿和待发附件合计最多 64 张、编码后 64 MiB。", "warning");
        for (const { key, attachment } of batch) drafts.set(key, attachment);
        const tokens = batch.map(({ key }) => `[${mode}#${key}]`).join(" ");
        if (prefix === undefined) this.insertTextAtCursor(tokens);
        else this.setText(prefix + tokens);
        this.preview();
        if (mode === "路径" && typeof sources[0] !== "string") this.warnClipboardPath();
        if (batch.some(item => !item.attachment.image)) this.ui.notify("大文件仅支持路径模式（超过 24 MiB 或 4000 万像素）。", "info");
        return true;
      } catch {
        this.ui.notify("未附图：请检查文件、格式及大小（单图 ≤24 MiB、4000 万像素，每次 ≤12 张）。", "warning");
      }
    }

    convert() {
      const text = this.getExpandedText().trimEnd();
      const start = text.lastIndexOf("\n") + 1;
      const paths = imagePaths(text.slice(start), this.cwd, true);
      if (!paths || isCommand(text)) this.ui.notify("请将图片路径单独放在非命令消息末行，含空格时加引号，再按 F8。", "warning");
      else this.attach(paths, text.slice(0, start));
    }

    toggle() {
      const text = this.getExpandedText();
      const first = [...text.matchAll(marker)][0];
      if (!first) return this.ui.notify("先粘贴或拖入图片，若只出现路径请按 F8。", "info");
      const mode = first[1] === "路径" ? "高清" : first[1] === "高清" ? "小图" : "路径";
      this.setText(text.replace(marker, `[${mode}#$2]`));
      if (mode === "路径" && [...text.matchAll(marker)].some(m => !drafts.get(m[2])?.file)) this.warnClipboardPath();
    }

    private warnClipboardPath() {
      this.ui.notify("路径模式会在提交时将剪贴板图片保存到 Pi 的本地缓存，只发送路径。", "info");
    }

    private preview() {
      const { line, col } = this.getCursor();
      const hit = [...this.getLines()[line].matchAll(marker)].find(m => m.index <= col && col <= m.index + m[0].length);
      const draft = hit && drafts.get(hit[2]);
      const token = draft && hit?.[0];
      if (this.shown === token) return;
      this.shown = token;
      const image = draft?.image;
      const path = hit?.[1] === "路径" ? draft?.file ?? "剪贴板 · 提交时保存" : "";
      if (!image || !token) return this.ui.setWidget(previewKey, draft?.file ? [draft.file] : undefined);
      this.ui.setWidget(previewKey, (_tui, theme) => previewImages(
        `${token}  ${image.dimensions.widthPx} × ${image.dimensions.heightPx}  ${path}`, s => theme.fg("accent", s), image,
      ));
    }

    cancelPaste() {
      this.pending?.abort.abort();
      this.pending = undefined;
      this.drop = undefined;
    }

    get pasting() { return !!this.pending || this.drop !== undefined; }

    togglePreviews() {
      if (!previews.size) return this.ui.notify("当前分支没有可预览的图片附件。", "info");
      if (pi.getSettings().terminal?.showImages === false) return this.ui.notify("请在 /settings 中开启图片显示。", "info");
      invertPreviews = !invertPreviews;
      this.tui.requestRender();
    }

    override setText(text: string) {
      this.cancelPaste();
      super.setText(text);
      this.preview();
    }

    override handleMouse(event: Parameters<CustomEditor["handleMouse"]>[0]) {
      const result = super.handleMouse(event);
      if (event.type === "click") this.preview();
      return result;
    }

    private submitting(data: string) {
      return this.keys.matches(data, "tui.input.submit") || this.keys.matches(data, "app.message.followUp");
    }

    private async pasteClipboard() {
      const abort = new AbortController();
      const keys: string[] = [];
      this.pending = { abort, keys };
      const active = () => editor === this && this.focused && this.ui.getEditorComponent() === factory;
      const timer = setTimeout(() => abort.abort(), 5000);
      let attached = false;
      try {
        const result = await Promise.race([
          clipboard(abort.signal),
          new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(Error("读取剪贴板超时。")))),
        ]);
        if (this.pending?.abort !== abort || !active()) return;
        if (result === undefined) this.onPasteImage?.();
        else if (typeof result === "string") {
          // Clipboard text is data, not a drop or a source of terminal keystrokes.
          super.handleInput(pasteStart + result.replaceAll("\x1b", "") + pasteEnd);
        } else if (result) attached = !!this.attach([result]);
      } catch (error) {
        if (this.pending?.abort !== abort || !active()) return;
        this.ui.notify(`未粘贴：${error instanceof Error ? error.message : "读取剪贴板失败。"}`, "warning");
      } finally {
        clearTimeout(timer);
        if (this.pending?.abort === abort) this.pending = undefined;
      }
      // Keep key order, but never submit unseen clipboard text or send without the image.
      for (const key of keys) {
        if (!active()) break; // A preceding shortcut may have opened a selector.
        if (!attached && this.submitting(key)) this.ui.notify("未发送：请确认粘贴内容后再提交。", "warning");
        else this.dispatch(key);
      }
      this.preview();
      this.tui.requestRender();
    }

    override handleInput(data: string): void | Promise<void> {
      // Pi normally delivers a whole bracketed paste. Other input sources can
      // split it or coalesce adjacent keys. Frame it before queuing any input.
      let reading: Promise<void> | void = undefined;
      while (this.drop !== undefined || data.includes(pasteStart)) {
        if (this.drop === undefined) {
          const start = data.indexOf(pasteStart);
          if (start > 0) reading = this.dispatch(data.slice(0, start)) || reading;
          data = data.slice(start);
          this.drop = "";
        }
        this.drop += data;
        const end = this.drop.indexOf(pasteEnd);
        if (end < 0) return reading;
        const frame = this.drop.slice(0, end + pasteEnd.length);
        data = this.drop.slice(end + pasteEnd.length);
        this.drop = undefined;
        this.dispatch(frame);
      }
      return data ? this.dispatch(data) || reading : reading;
    }

    private dispatch(data: string) {
      if (this.pending) {
        if (this.keys.matches(data, "app.interrupt") || this.keys.matches(data, "app.clear")) this.cancelPaste();
        else {
          this.pending.keys.push(data);
          return;
        }
      }
      if (data.startsWith(pasteStart)) {
        const content = data.slice(pasteStart.length, -pasteEnd.length);
        const paths = !isCommand(this.getExpandedText()) && imagePaths(content, this.cwd);
        if (paths) this.attach(paths);
        else super.handleInput(data);
        this.preview();
        return;
      }
      if (this.submitting(data)) {
        const text = this.getExpandedText();
        if (isCommand(text) && text.match(marker)) {
          this.ui.notify("命令不接受图片附件。请移除图片标记，或改用普通消息。", "warning");
          return;
        }
      }
      // At the end of a draft, undo an attachment in one Backspace.
      if (this.shown && this.keys.matches(data, "tui.editor.deleteCharBackward")) {
        const cursor = this.getCursor();
        const lines = this.getLines();
        if (cursor.line === lines.length - 1 && cursor.col === lines[cursor.line].length &&
          lines[cursor.line].endsWith(this.shown)) {
          this.setText(this.getExpandedText().slice(0, -this.shown.length));
          return;
        }
      }
      const paging = this.isShowingAutocomplete() &&
        (this.keys.matches(data, "tui.select.pageUp") || this.keys.matches(data, "tui.select.pageDown"));
      if (!paging && this.keys.matches(data, "app.clipboard.pasteImage") && !isCommand(this.getExpandedText())) {
        if (!this.onExtensionShortcut?.(data)) return this.pasteClipboard();
      } else super.handleInput(data);
      this.preview();
    }

    protected override renderBottomBorder(width: number, hidden: number) {
      if (this.pending && !hidden) return this.borderColor(truncateToWidth("─ 正在粘贴… " + "─".repeat(width), width, ""));
      const tags = [...this.getText().matchAll(marker)];
      if (!tags.length || hidden) return super.renderBottomBorder(width, hidden);
      const mode = tags.some(m => !drafts.has(m[2])) ? "附件失效"
        : tags.some(m => m[1] !== tags[0][1]) ? "模式不同" : tags[0][1];
      const count = new Set(tags.map(m => m[2])).size;
      return this.borderColor(truncateToWidth(`─ ${mode} × ${count} · F7 路径 / 高清 / 小图 · F8 末行路径 ` + "─".repeat(width), width, ""));
    }
  }

  function reset() {
    generation++;
    editor?.cancelPaste();
    processing = Promise.resolve();
    drafts.clear();
    previews.clear();
    invertPreviews = false;
    editor?.ui.setWidget(previewKey, undefined);
  }
  pi.on("session_tree", ({ oldLeafId, newLeafId }, ctx) => {
    if (!editor) return;
    // /edit refreshes the same branch by navigating to its new revision.
    const next = newLeafId && ctx.sessionManager.getEntry(newLeafId);
    if (!next || next.type !== "context_edit" || next.parentId !== oldLeafId) reset();
    restorePreviews(ctx.sessionManager, previews);
  });
  pi.on("session_compact", (_event, ctx) => {
    if (editor) restorePreviews(ctx.sessionManager, previews);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    reset();
    store.release();
    if (factory && ctx.ui.getEditorComponent() === factory) ctx.ui.setEditorComponent(undefined);
    editor = factory = undefined;
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (ctx.ui.getEditorComponent()) return ctx.ui.notify("已有自定义编辑器，图片输入未启用。", "warning");
    restorePreviews(ctx.sessionManager, previews);
    factory = (tui, theme, kb) => {
      editor = new ImageEditor(tui, theme, kb, { embedWorkingStatus: true });
      editor.ui = ctx.ui;
      editor.cwd = ctx.cwd;
      editor.keys = kb;
      return editor;
    };
    ctx.ui.setEditorComponent(factory);
  });
  for (const [key, description, method] of [
    ["f7", "切换本条消息全部图片：路径 / 高清 / 小图", "toggle"],
    ["f8", "将末行图片路径转为附件", "convert"],
    ["f9", "展开或收起已发送的图片预览", "togglePreviews"],
  ] as const) pi.registerShortcut(key, { description, handler: async ctx => {
    if (!editor || ctx.ui.getEditorComponent() !== factory) return ctx.ui.notify("图片编辑器未启用。", "warning");
    editor[method]();
  } });

  // Pi can deliver a batch of queued inputs concurrently. A later correction
  // must not overtake a slow resize in this hook. Pi still owns the queues.
  pi.on("input", (event, ctx) => {
    if (ctx.mode !== "tui" || event.source !== "interactive") return { action: "continue" };
    const epoch = generation;
    reserve(event.text);
    const next = processing.then(() => prepare(event, ctx, epoch));
    processing = next.then(() => {}, () => {});
    return next;
  });

  async function prepare(event: InputEvent, ctx: ExtensionContext, epoch: number): Promise<InputEventResult> {
    if (epoch !== generation) return { action: "handled" };
    const tags = [...event.text.matchAll(marker)];
    if (!tags.length) return { action: "continue" };
    const stop = (reason: string) => {
      if (epoch === generation) {
        reserve(event.text, false);
        ctx.ui.notify(`未发送：${reason}`, "warning");
        if (!editor?.pasting && !ctx.ui.getEditorText()) ctx.ui.setEditorText(event.text);
      }
      return { action: "handled" as const };
    };
    if (isCommand(event.text)) return stop("请在普通消息中附图。");
    const mode = tags[0][1];
    if (mode !== "路径" && mode !== "高清" && mode !== "小图") return stop("旧版原图标记已失效，请重新附图。");
    const selected = new Map<string, Draft>();
    for (const [, label, id] of tags) {
      if (label !== mode) return stop("图片模式不同，请按 F7 统一。");
      const draft = drafts.get(id);
      if (!draft) return stop("附件已失效。要编辑排队的图片，请先撤回消息；否则请重新附图。");
      if (!draft.image && mode !== "路径") return stop("大文件仅支持路径模式，请按 F7 切换。");
      selected.set(id, draft);
    }

    // Pi puts the original text in ↑ history, but restores the transformed text
    // on dequeue. Rotate markers on submission so history cannot change the
    // delivery mode of an earlier submission, even during compaction.
    const ready = (images?: ImageContent[]): InputEventResult => {
      const queued = new Map<string, string>();
      for (const [id, draft] of selected) {
        draft.delivery = mode;
        const next = draftId();
        drafts.delete(id);
        drafts.set(next, draft);
        queued.set(id, next);
      }
      const text = event.text.replace(marker, (_, label, id) => `[${label}#${queued.get(id)}]`);
      return { action: "transform", text, images };
    };

    // Keep paths out of the editable queue. Expand only at final delivery.
    if (mode === "路径") {
      try {
        for (const draft of selected.values()) {
          if (!draft.file && !draft.savedPath && draft.image) draft.savedPath = await store.save(draft.image);
          if (epoch !== generation) return { action: "handled" };
          const path = draft.file ?? draft.savedPath;
          if (!path || !statSync(path).isFile()) return stop("本地图片不存在或不是普通文件。");
          draft.scale = undefined;
        }
      } catch {
        return stop("无法访问图片文件或写入剪贴板缓存，请检查文件和目录权限。");
      }
      return ready(event.images);
    }

    const model = ctx.model;
    if (pi.getSettings().images?.blockImages) return stop("Pi 已禁用图片输入，请检查 /settings 或按 F7 改发路径。");
    if (!model?.input.includes("image")) return stop("请选择支持图片的模型，或按 F7 改发路径。");
    const images = [...(event.images ?? [])];
    const limits = model.inputLimits?.images;
    const maxImages = Math.min(limits?.maxPerMessage ?? Infinity, limits?.maxPerRequest ?? Infinity);
    if (images.length + selected.size > maxImages) return stop(`当前模型本条最多可附 ${maxImages} 张图，请减少图片或改发路径。`);
    const warnings = new Set<string>();
    try {
      for (const draft of selected.values()) {
        const result = await encode(draft.image!, mode, limits?.resize);
        if (epoch !== generation) return { action: "handled" };
        if (result.warning) warnings.add(result.warning);
        const { originalWidth, originalHeight, width, height } = result;
        draft.scale = result.wasResized ? {
          slot: images.length, promptLength: event.text.length, originalWidth, originalHeight, width, height,
        } : undefined;
        images.push({ type: "image", mimeType: result.mimeType, data: result.data });
      }
    } catch (error) { return stop(error instanceof Error ? error.message : "图片处理失败。"); }
    if (ctx.model !== model) return stop("模型已变化，请重试。");
    for (const id of selected.keys()) if (!drafts.has(id)) return stop("附件已发送，请重新附图。");
    for (const warning of warnings) ctx.ui.notify(warning, "warning");
    return ready(images);
  }

  // Preview actual normalized blocks, including queued input. Only a random
  // lookup key persists; no extra image, path or custom user message in context.
  pi.on("message_end", ({ message }, ctx) => {
    if (ctx.mode !== "tui" || message.role !== "user") return;
    const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    const tokens = blocks.filter(p => p.type === "text").flatMap(p => [...p.text.matchAll(marker)]);
    // addToHistory reserves memory for queued text; it does not authorize path expansion.
    if (!tokens.length || tokens.some(([, mode, id]) => drafts.get(id)?.delivery !== mode)) return;
    const ids = [...new Set(tokens.map(m => m[2]))];
    if (tokens.every(m => m[1] === "路径")) {
      const paths = new Map<string, string>();
      for (const id of ids) {
        const draft = drafts.get(id);
        const path = draft?.file ?? draft?.savedPath;
        if (!path) return;
        paths.set(id, path);
      }
      for (const id of ids) drafts.delete(id);
      const expand = (text: string) => text.replace(marker, (_tag, _mode, id) =>
        `[本地图片，按需读取：${JSON.stringify(paths.get(id))}]`);
      const content = typeof message.content === "string" ? expand(message.content)
        : blocks.map(p => p.type === "text" ? { ...p, text: expand(p.text) } : p);
      return { message: { ...message, content } };
    }
    const images = blocks.filter(p => p.type === "image");
    // Pi normalizes queued images on delivery. Keep the editable queue free of
    // generated notes, especially when the user dequeues and switches modes.
    const [first, ...rest] = blocks;
    let text = first?.type === "text" ? first.text : "";
    const notes: string[] = [];
    ids.forEach((id, index) => {
      const scale = drafts.get(id)?.scale;
      drafts.delete(id);
      // Pi can resize again or omit an image. Only map known slots to final pixels.
      const slot = images.length - ids.length + index;
      if (!scale || scale.slot !== slot) return;
      const image = images[slot];
      const size = getImageDimensions(image.data, image.mimeType);
      if (!size?.widthPx || !size.heightPx) return;
      const final = { ...image, wasResized: true, width: size.widthPx, height: size.heightPx };
      // Remove only Pi's intermediate-to-final hint, not quoted text from the user.
      const at = text.lastIndexOf("\n\n");
      if (at >= scale.promptLength) {
        const intermediate = formatDimensionNote({ ...final, originalWidth: scale.width, originalHeight: scale.height });
        const hints = text.slice(at + 2).split("\n");
        const line = intermediate ? hints.lastIndexOf(intermediate) : -1;
        if (line >= 0) {
          hints.splice(line, 1);
          text = text.slice(0, at) + (hints.length ? `\n\n${hints.join("\n")}` : "");
        }
      }
      notes.push(`Image ${slot + 1}: ${formatDimensionNote({ ...scale, ...final })}`);
    });
    const replacement = notes.length && first?.type === "text" ? {
      message: { ...message, content: [{ ...first, text: `${text}\n\n${notes.join("\n")}` }, ...rest] },
    } : undefined;
    const key = randomBytes(8).toString("hex");
    rememberPreview(previews, key, images);
    if (previews.has(key)) pi.appendEntry(previewKey, key);
    return replacement;
  });
  pi.registerEntryRenderer<string>(previewKey, (entry, { expanded }, theme) => {
    // On reload Pi builds the transcript before session_start restores the cache.
    if (isPreviewKey(entry.data) && (!editor || previews.has(entry.data))) {
      return previewImages("", s => theme.fg("muted", s), entry.data, expanded);
    }
  });
}

export default function imageInput(pi: ExtensionAPI) { register(pi); }
