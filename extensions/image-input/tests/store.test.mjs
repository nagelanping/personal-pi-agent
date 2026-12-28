import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { createImageStore } from '../store.ts';

const png = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
const old = new Date(Date.now() - 31 * 86400000);
const windows = process.platform === 'win32';

function cache(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-image-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, '图片 缓存');
}

test('lazy, private, unique files contain the original bytes with the matching extension', async t => {
  const root = cache(t);
  const store = createImageStore(root);
  store.release();
  await assert.rejects(store.save({ ...png, mimeType: 'image/../../invalid' }));
  assert.equal(existsSync(root), false);
  const [a, b] = await Promise.all([store.save(png), store.save(png)]);
  assert.notEqual(a, b);
  assert.ok(isAbsolute(a));
  assert.equal(extname(a), '.png');
  assert.deepEqual(readFileSync(a), Buffer.from(png.data, 'base64'));
  if (!windows) {
    assert.equal(lstatSync(root).mode & 0o777, 0o700);
    assert.equal(lstatSync(a).mode & 0o777, 0o600);
  }
  for (const [mimeType, suffix, data] of [
    ['image/jpeg', '.jpg', '/9j/4Q=='], ['image/gif', '.gif', 'R0lGODlh'], ['image/webp', '.webp', 'UklGRi4uLi5XRUJQ'],
  ]) {
    const path = await store.save({ type: 'image', mimeType, data });
    assert.equal(extname(path), suffix);
    assert.equal(readFileSync(path).toString('base64'), data);
  }
  store.release();
  store.release();
  assert.equal(readdirSync(root).length, 5);
});

test('only released, expired cache files are removed; unrelated files and links survive', async t => {
  const root = cache(t);
  const store = createImageStore(root);
  const path = await store.save(png);
  const user = join(root, 'pi-clip-holiday.png');
  writeFileSync(user, 'keep');
  for (const file of [path, user]) utimesSync(file, old, old);
  const link = path.replace(/-[a-f0-9]{24}\.png$/, `-${'f'.repeat(24)}.png`);
  if (!windows) symlinkSync(user, link);
  const other = createImageStore(root);
  const recent = await other.save(png);
  assert.ok(existsSync(path));
  store.release();
  await other.save(png);
  assert.ok(!existsSync(path));
  assert.ok(existsSync(recent));
  assert.equal(readFileSync(user, 'utf8'), 'keep');
  if (!windows) assert.ok(lstatSync(link).isSymbolicLink());
  other.release();
});

test('soft budget evicts the oldest released image first', async t => {
  const root = cache(t);
  const store = createImageStore(root);
  const first = await store.save(png);
  const second = await store.save(png);
  truncateSync(first, 256 * 1024 * 1024);
  const yesterday = new Date(Date.now() - 86400000);
  utimesSync(first, yesterday, yesterday);
  store.release();
  await store.save(png);
  assert.ok(!existsSync(first));
  assert.ok(existsSync(second));
  store.release();
});

test('another process protects live images; an unclean exit does not pin its own files', async t => {
  const root = cache(t);
  const store = createImageStore(root);
  const live = await store.save(png);
  utimesSync(live, old, old);
  const child = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createImageStore } from ${JSON.stringify(new URL('../store.ts', import.meta.url).href)};
    process.stdout.write(await createImageStore(process.argv[1]).save(${JSON.stringify(png)}));
  `, root], { encoding: 'utf8' });
  assert.ok(existsSync(live));
  utimesSync(child, old, old);
  await store.save(png);
  assert.ok(!existsSync(child));
  assert.ok(existsSync(live));
  store.release();
});

test('uncertain process status only protects its own cache and does not block cleanup', async t => {
  const root = cache(t);
  const store = createImageStore(root);
  const expired = await store.save(png);
  utimesSync(expired, old, old);
  store.release();
  const session = join(root, `pi-clip-${process.pid + 1}-${'a'.repeat(24)}`);
  writeFileSync(session + '.active', '');
  const other = `${session}-${'b'.repeat(24)}.png`;
  writeFileSync(other, Buffer.from(png.data, 'base64'));
  utimesSync(other, old, old);
  const failure = Object.assign(Error('probe failed'), { code: 'EPERM' });
  t.mock.method(process, 'kill', () => { throw failure; });
  const warnings = t.mock.method(console, 'warn', () => {});
  const path = await store.save(png);
  assert.equal(warnings.mock.calls[0].arguments[1], 'EPERM');
  assert.ok(existsSync(other));
  assert.ok(!existsSync(expired));
  assert.ok(existsSync(path));
  store.release();
});

test('refuse a redirected cache root without touching the target', async t => {
  const root = cache(t);
  const target = root + '-target';
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, root, windows ? 'junction' : 'dir');
  await assert.rejects(createImageStore(root).save(png));
  assert.deepEqual(readdirSync(target), []);
});
