import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";

const budget = 256 * 1024 * 1024;
const lifetime = 30 * 24 * 60 * 60 * 1000;
const extensions = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"],
]);
const owned = /^(pi-clip-([1-9]\d*)-[a-f0-9]{24})(?:\.active|-[a-f0-9]{24}\.(?:png|jpg|gif|webp))$/;
const id = () => randomBytes(12).toString("hex");

function checkDirectory(root: string) {
  const info = lstatSync(root);
  // On Windows the cache inherits the agent directory's ACL.
  if (!info.isDirectory() || (process.platform !== "win32" &&
    (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
    throw Error("图片缓存目录必须是当前用户的私有目录，不能是符号链接。");
  }
}

function warn(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== "ENOENT") console.warn("[image-input] 图片缓存清理失败：", code ?? "未知错误");
}

async function prune(root: string) {
  checkDirectory(root);
  const candidates: { path: string; session: string; size: number; mtimeMs: number }[] = [];
  let total = 0;
  for (const name of await readdir(root)) {
    const match = owned.exec(name);
    if (!match) continue;
    const path = join(root, name);
    const info = await lstat(path).catch(warn);
    if (!info || !info.isFile() || info.nlink !== 1) continue;
    const [, session, pid] = match;
    if (name.endsWith(".active")) {
      // Reclaim a crashed session's empty marker only on definite process exit.
      if (info.size !== 0 || Number(pid) === process.pid) continue;
      try { process.kill(Number(pid), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") await unlink(path).catch(warn);
        else warn(error);
      }
      continue;
    }
    total += info.size;
    candidates.push({ path, session, size: info.size, mtimeMs: info.mtimeMs });
  }
  const cutoff = Date.now() - lifetime;
  for (const file of candidates.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= budget && file.mtimeMs >= cutoff) break;
    // Check after discovery, not against a potentially incomplete directory
    // listing: every session creates its marker before writing any images.
    if (lstatSync(join(root, file.session + ".active"), { throwIfNoEntry: false })) continue;
    try {
      await unlink(file.path);
      total -= file.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") total -= file.size;
      else warn(error);
    }
  }
}

export function createImageStore(root: string) {
  root = resolve(root);
  let session: string | undefined;

  async function save(image: ImageContent): Promise<string> {
    const extension = extensions.get(image.mimeType);
    if (!extension) throw Error("不支持的图片格式。");
    const bytes = Buffer.from(image.data, "base64");
    if (!bytes.length) throw Error("图片数据为空。");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    checkDirectory(root);
    if (!session || !lstatSync(join(root, session + ".active"), { throwIfNoEntry: false })) {
      const key = `pi-clip-${process.pid}-${id()}`;
      writeFileSync(join(root, key + ".active"), "", { flag: "wx", mode: 0o600 });
      session = key;
    }
    const path = join(root, `${session}-${id()}.${extension}`);
    const file = await open(path, "wx", 0o600);
    try {
      try { await file.writeFile(bytes); }
      finally { await file.close(); }
    } catch (error) {
      await unlink(path).catch(warn);
      throw error;
    }
    await prune(root).catch(warn);
    return path;
  }

  function release() {
    if (!session) return;
    try {
      checkDirectory(root);
      unlinkSync(join(root, session + ".active"));
      session = undefined;
    } catch (error) { warn(error); }
  }

  return { save, release };
}
