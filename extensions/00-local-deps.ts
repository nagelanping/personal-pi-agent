import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// List this file in settings.extensions, not packages. Pi loads user packages
// after auto-discovered extensions, too late for their static imports.
const root = dirname(fileURLToPath(import.meta.url));

const installTimeout = 60_000;

async function acquireLock(lock: string) {
  const deadline = Date.now() + installTimeout + 5_000;
  while (true) {
    try {
      mkdirSync(lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Recover an empty lock directory left behind by a terminated Pi process.
    const stat = statSync(lock, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > installTimeout + 10_000) {
      try {
        rmdirSync(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (Date.now() >= deadline) throw new Error("等待其他 Pi 实例安装依赖超时");
    await sleep(150);
  }
}

async function ensureDependencies(dir: string) {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (!pkg.pi?.extensions?.length && !["index.ts", "index.js"].some(file => existsSync(join(dir, file)))) return;

  const names = Object.keys(pkg.dependencies ?? {});
  const missing = () => names.filter(name => !existsSync(join(dir, "node_modules", name, "package.json")));
  const lock = join(dir, ".pi-install.lock");
  if (!existsSync(lock) && !missing().length) return;

  await acquireLock(lock);
  try {
    const pending = missing();
    if (!pending.length) return;
    console.error(`[pi] ${dir} 正在安装缺失依赖：${pending.join(", ")}`);
    const windows = process.platform === "win32";
    execFileSync(windows ? "cmd.exe" : "npm", [
      ...(windows ? ["/d", "/s", "/c", "npm.cmd"] : []),
      "install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts",
      process.env.PI_OFFLINE === "1" ? "--offline" : "--prefer-offline",
      "--no-save", "--no-audit", "--no-fund", "--fetch-retries=1",
    ], { cwd: dir, windowsHide: true, timeout: installTimeout, stdio: ["ignore", "ignore", "pipe"] });
    const unresolved = missing();
    if (unresolved.length) throw new Error(`仍缺少 ${unresolved.join(", ")}`);
  } finally {
    rmdirSync(lock);
  }
}

export default async function localDependencies() {
  if (process.env.PI_SKIP_LOCAL_DEPS === "1") return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    try {
      await ensureDependencies(join(root, entry.name));
    } catch (error) {
      console.error(`[pi] ${entry.name} 依赖检查或安装失败：${error instanceof Error ? error.message : error}`);
    }
  }
}
