import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import { CustomEditor, formatDimensionNote, resizeImage, type ExtensionAPI, type ExtensionContext, type InputEvent, type InputEventResult } from "@earendil-works/pi-coding-agent";
import { Container, getImageDimensions, Image, type ImageDimensions, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import { imageFromBytes, maxBytes, maxPixels, readClipboard } from "./clipboard.ts";
import { imagePaths } from "./paths.ts";

const marker = /\[(小图|原图)#([a-f0-9]{12})\]/g;
const pasteStart = "\x1b[200~", pasteEnd = "\x1b[201~";
const cacheLimit = 64 * 1024 * 1024;
const previewKey = "image-input-preview";
const small = { maxWidth: 1024, maxHeight: 1024, maxBytes: 1024 * 1024, jpegQuality: 80 };
type Draft = ImageContent & {
  dimensions: ImageDimensions;
  submitted?: boolean;
  scale?: { slot: number; promptLength: number; originalWidth: number; originalHeight: number; width: number; height: number };
};

// Pi can consume commands before input hooks run. A Unix path like /tmp/a.png
// or /a.png is not a slash command.
function isCommand(text: string) {
  return /^(?:!|\/[\p{L}\p{N}_:-]+(?:\s|$))/u.test(text.trimStart());
}

function load(path: string) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error();
  return imageFromBytes(readFileSync(path));
}

export function register(pi: ExtensionAPI, clipboard = readClipboard, resize = resizeImage) {
  let editor: ImageEditor | undefined;
  let factory: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
  const drafts = new Map<string, Draft>();
  const previews = new Map<string, ImageContent[]>();
  let invertPreviews = false;
  let generation = 0;
  let processing = Promise.resolve();

  // The host rebuilds entries on expansion, but not when /settings changes
  // image visibility or width. Retain Pi's Image widgets between those changes.
  function previewImages(title: string, color: (s: string) => string, source: Draft | string, expanded = false) {
    let view: Container | undefined;
    let lastLayout: number | "hidden" | "collapsed" | undefined;
    return {
      render(width: number) {
        const sent = typeof source === "string";
        const images = sent ? previews.get(source) : [source];
        if (!images || !editor) {
          view = undefined;
          return [];
        }
        const terminal = pi.getSettings().terminal;
        const layout = terminal?.showImages === false ? "hidden"
          : sent && expanded === invertPreviews ? "collapsed"
          : Math.max(1, Math.floor(terminal?.imageWidthCells ?? 60));
        if (!view || lastLayout !== layout) {
          lastLayout = layout;
          view = new Container();
          const hint = sent && layout !== "hidden" ? ` · F9 ${layout === "collapsed" ? "展开" : "收起"}` : "";
          view.addChild(new TruncatedText(color(title + hint)));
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
      invalidate() { view = undefined; },
    };
  }

  function reserve(text: string, submitted = true) {
    for (const [, , id] of text.matchAll(marker)) {
      const image = drafts.get(id);
      if (image) image.submitted = submitted;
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
        const mode = current[0]?.[1] ?? "小图";
        let total = 0;
        const batch = sources.map(source => {
          const image = typeof source === "string" ? load(source) : source;
          const dimensions = getImageDimensions(image.data, image.mimeType);
          total += image.data.length;
          if (total > cacheLimit || !dimensions?.widthPx || !dimensions.heightPx ||
            dimensions.widthPx * dimensions.heightPx > maxPixels) throw new Error();
          const key = randomBytes(6).toString("hex");
          return { key, attachment: { ...image, dimensions } };
        });
        // Reclaim abandoned drafts under pressure, never evict pending input.
        for (const image of drafts.values()) total += image.data.length;
        const keep = new Set(current.map(m => m[2]));
        const full = () => total > cacheLimit || drafts.size + batch.length > 64;
        for (const [key, image] of drafts) {
          if (!full()) break;
          if (image.submitted || keep.has(key)) continue;
          drafts.delete(key);
          total -= image.data.length;
        }
        if (full()) return this.ui.notify("未附图：草稿和待发附件合计最多 64 张、编码后 64 MiB。", "warning");
        for (const { key, attachment } of batch) drafts.set(key, attachment);
        const tokens = batch.map(({ key }) => `[${mode}#${key}]`).join(" ");
        if (prefix === undefined) this.insertTextAtCursor(tokens);
        else this.setText(prefix + tokens);
        this.preview();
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
      const mode = first[1] === "小图" ? "原图" : "小图";
      this.setText(text.replace(marker, `[${mode}#$2]`));
      if (mode === "原图") this.ui.notify("原图按附件字节预检（剪贴板可能已转码）；后续换模、扩展或服务端仍可能处理。", "info");
    }

    private preview() {
      const { line, col } = this.getCursor();
      const hit = [...this.getLines()[line].matchAll(marker)].find(m => m.index <= col && col <= m.index + m[0].length);
      const image = hit && drafts.get(hit[2]);
      const token = image && hit?.[0];
      if (this.shown === token) return;
      this.shown = token;
      this.ui.setWidget(previewKey, image && token ? (_tui, theme) => previewImages(
        `${token}  ${image.dimensions.widthPx} × ${image.dimensions.heightPx}`, s => theme.fg("accent", s), image,
      ) : undefined);
    }

    cancelPaste() {
      this.pending?.abort.abort();
      this.pending = undefined;
      this.drop = undefined;
    }

    get pasting() { return !!this.pending || this.drop !== undefined; }

    togglePreviews() {
      if (!previews.size) return this.ui.notify("本次会话没有可预览的已发送图片。", "info");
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
      const mode = tags.some(m => !drafts.has(m[2])) ? "附件失效" : tags[0][1];
      return this.borderColor(truncateToWidth(`─ ${mode} × ${tags.length} · F7 切换全部 · F8 末行路径转图片 ` + "─".repeat(width), width, ""));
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
    // /edit refreshes the same branch by navigating to its new revision.
    const next = newLeafId && ctx.sessionManager.getEntry(newLeafId);
    if (next && next.type === "context_edit" && next.parentId === oldLeafId) return;
    reset();
  });
  pi.on("session_shutdown", (_event, ctx) => {
    reset();
    if (factory && ctx.ui.getEditorComponent() === factory) ctx.ui.setEditorComponent(undefined);
    editor = factory = undefined;
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (ctx.ui.getEditorComponent()) return ctx.ui.notify("已有自定义编辑器，图片输入未启用。", "warning");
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
    ["f7", "切换本条消息全部附件：小图 / 原图", "toggle"],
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
    const original = tags[0][1] === "原图";
    const model = ctx.model;
    if (pi.getSettings().images?.blockImages) return stop("Pi 已禁用图片输入，请检查 /settings。");
    if (!model?.input.includes("image")) return stop("请选择支持图片的模型。");
    if (original && (model.api === "pi-virtual" || event.streamingBehavior || !ctx.isIdle())) return stop("原图仅支持空闲时的非路由模型。可按 F7 切换小图。");
    const images = [...(event.images ?? [])];
    const seen = new Set<string>();
    try {
      for (const [, mode, id] of tags) {
        if (mode !== tags[0][1]) return stop("图片模式不同，请按 F7 统一。");
        if (seen.has(id)) continue;
        seen.add(id);
        const source = drafts.get(id);
        if (!source) return stop("附件已失效，请删除标记并重新附图。");
        const limits = model.inputLimits?.images?.resize;
        const result = await resize(Buffer.from(source.data, "base64"), source.mimeType, original ? limits : small);
        if (epoch !== generation) return { action: "handled" };
        if (!result) return stop("图片解码或缩放失败。");
        if (original && (result.wasResized || result.data !== source.data || result.mimeType !== source.mimeType)) {
          return stop("当前模型下 Pi 会修改原图，请按 F7 切换小图。");
        }
        const { originalWidth, originalHeight, width, height } = result;
        source.scale = result.wasResized ? {
          slot: images.length, promptLength: event.text.length, originalWidth, originalHeight, width, height,
        } : undefined;
        images.push({ type: "image", mimeType: result.mimeType, data: result.data });
      }
    } catch { return stop("图片处理失败。"); }
    if (ctx.model !== model || (original && !ctx.isIdle())) return stop("模型或运行状态已变化，请重试。");
    for (const id of seen) if (!drafts.has(id)) return stop("附件已发送，请重新附图。");
    return { action: "transform", text: event.text, images };
  }

  // Preview actual normalized blocks, including queued input. Only a random
  // lookup key persists; no extra image, path or custom user message in context.
  pi.on("message_end", ({ message }, ctx) => {
    if (ctx.mode !== "tui" || message.role !== "user") return;
    if (typeof message.content === "string") {
      for (const [, , id] of message.content.matchAll(marker)) drafts.delete(id);
      return;
    }
    const tokens = message.content.filter(p => p.type === "text").flatMap(p => [...p.text.matchAll(marker)]);
    if (!tokens.length) return;
    const images = message.content.filter(p => p.type === "image");
    // Pi normalizes queued images on delivery. Keep the editable queue free of
    // generated notes, especially when the user dequeues and switches to original.
    const ids = [...new Set(tokens.map(m => m[2]))];
    const [first, ...rest] = message.content;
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
    let count = images.length;
    if (!count || count > 64) return replacement;
    let total = images.reduce((sum, image) => sum + image.data.length, 0);
    if (total > cacheLimit) return replacement;
    for (const [key, batch] of [...previews].reverse()) {
      total += batch.reduce((sum, image) => sum + image.data.length, 0);
      count += batch.length;
      if (total > cacheLimit || count > 64) previews.delete(key);
    }
    const key = randomBytes(8).toString("hex");
    previews.set(key, images);
    pi.appendEntry(previewKey, key);
    return replacement;
  });
  pi.registerEntryRenderer<string>(previewKey, (entry, { expanded }, theme) => {
    if (!entry.data) return;
    const images = previews.get(entry.data);
    if (images) return previewImages(`图片 × ${images.length}`, s => theme.fg("muted", s), entry.data, expanded);
  });
}

export default function imageInput(pi: ExtensionAPI) { register(pi); }
