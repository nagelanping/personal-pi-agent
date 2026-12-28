import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ensureWebRun } from "../src/tools/web-run/resolve-binary.ts";

const revision = "dac9040e408c92aae5d375cd3218af31748d8146";

function fixture(t, platform = "linux") {
  const dir = mkdtempSync(join(tmpdir(), "web run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = {
    agentDir: join(dir, "agent"), moduleDir: join(dir, "checkout", "extension", "src"), platform,
    spawn: () => assert.fail("unexpected install"),
  };
  const root = join(runtime.agentDir, "native", "web-run", revision);
  const name = platform === "win32" ? "web-run.exe" : "web-run";
  return { runtime, root, name, managed: join(root, "bin", name), checkout: join(dir, "checkout") };
}

function file(path, mode = 0o700) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "", { mode });
  return path;
}

function fakeCargo(finish) {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  queueMicrotask(() => finish(child));
  return child;
}

test("an explicit override wins and never silently falls back", async (t) => {
  const { runtime, managed } = fixture(t);
  file(managed);
  const override = file(join(runtime.agentDir, "my build"));
  assert.equal(await ensureWebRun({ ...runtime, override: ` ${override} ` }), override);
  await assert.rejects(ensureWebRun({ ...runtime, override: " " }), /PI_CODEX_WEB_RUN_BIN is set but empty/);
  for (const path of [runtime.agentDir, join(runtime.agentDir, "missing")]) {
    await assert.rejects(ensureWebRun({ ...runtime, override: path }), /PI_CODEX_WEB_RUN_BIN is not executable/);
  }
  if (process.platform !== "win32") {
    const path = file(join(runtime.agentDir, "plain"), 0o600);
    await assert.rejects(ensureWebRun({ ...runtime, override: path }), /not executable/);
  }
});

for (const platform of ["linux", "win32"]) {
  test(`${platform}: managed build precedes checkout release and debug; no install in checkout`, async (t) => {
    const { runtime, checkout, name, managed } = fixture(t, platform);
    file(join(checkout, "Cargo.toml"));
    file(join(checkout, "crates", "web-run", "Cargo.toml"));
    await assert.rejects(ensureWebRun(runtime), /cargo build --release -p web-run/);
    for (const path of [join(checkout, "target", "debug", name), join(checkout, "target", "release", name), managed]) {
      file(path);
      assert.equal(await ensureWebRun(runtime), path);
    }
  });
}

test("concurrent requests share a pinned install, including across reloads", async (t) => {
  const { runtime, checkout, managed, root } = fixture(t);
  file(join(checkout, "Cargo.toml")); // Unrelated workspace without the crate.
  const reloaded = await import("../src/tools/web-run/resolve-binary.ts?reload");
  const notifications = [];
  const onBuild = message => notifications.push(message);
  let installs = 0;
  runtime.spawn = (command, args) => {
    installs++;
    assert.equal(command, "cargo");
    assert.deepEqual(args, ["install", "--git", "https://github.com/luan/agents", "--rev", revision,
      "--root", root, "--locked", "web-run"]);
    return fakeCargo(child => {
      file(managed);
      child.emit("close", 0);
    });
  };
  const paths = await Promise.all([ensureWebRun(runtime, onBuild), reloaded.ensureWebRun(runtime, onBuild)]);
  assert.deepEqual(paths, [managed, managed]);
  assert.equal(await ensureWebRun(runtime, onBuild), managed);
  assert.equal(installs, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /web-run/);
});

test("failed installs can retry, bound diagnostics, and require the output file", async (t) => {
  const { runtime } = fixture(t);
  runtime.spawn = () => fakeCargo(child => child.emit("error", Object.assign(new Error(), { code: "ENOENT" })));
  await assert.rejects(ensureWebRun(runtime), /cargo was not found/);
  runtime.spawn = () => fakeCargo(child => {
    child.stderr.end("old" + "x".repeat(10000) + "last error");
    child.emit("close", 101);
  });
  await assert.rejects(ensureWebRun(runtime), error => {
    assert.match(error.message, /101.*last error/);
    assert.ok(error.message.length < 8200);
    return true;
  });
  runtime.spawn = () => fakeCargo(child => child.emit("close", 0));
  await assert.rejects(ensureWebRun(runtime), /did not produce/);
});
