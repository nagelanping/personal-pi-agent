import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { checkStorage, protect } from '../store.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'pi 会话 '));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(home, 'sessions');
  const project = join(root, '--项目--');
  function add(id, days, dir = project, size = 512, header = { type: 'session', id }) {
    const file = join(dir, `2026-01-01T01-00-00-000Z_${id}.jsonl`);
    mkdirSync(dir, { recursive: true });
    const data = Buffer.alloc(size, ' ');
    data.write(JSON.stringify(header) + '\n');
    writeFileSync(file, data);
    const date = new Date(Date.now() - days * 86400000);
    utimesSync(file, date, date);
    return file;
  }
  return { home, root, project, add };
}

test('global mtime order includes tasks, protects live families and recent files, and stops at the limit', t => {
  const { root, add } = fixture(t);
  const active = add('current', 90);
  const sibling = add('sibling', 60, join(active.slice(0, -6), 'tasks'));
  const other = add('other', 30, join(root, '--other--'));
  const child = add('z', 16, join(other.slice(0, -6), 'tasks'));
  const newer = add('a', 3);
  const recent = add('recent', 0);
  const guard = protect(root, active);
  assert.equal(guard.main, true);
  const guard2 = protect(root, child);
  assert.equal(guard2.main, false);
  assert.equal(checkStorage(root, 1).bytes, 6 * 512); // Read-only by default.
  assert.equal(checkStorage(root, 6 * 512, guard).removed, 0);
  assert.equal(checkStorage(root, 1, guard2).removed, 0); // Children never prune.
  guard2.release();
  const lock = join(root, '.pi-retention.lock');
  mkdirSync(lock);
  assert.equal(checkStorage(root, 1, guard).removed, 0);
  rmSync(lock, { recursive: true });
  assert.deepEqual(checkStorage(root, 4 * 512, guard), { count: 4, bytes: 4 * 512, removed: 2, freed: 1024 });
  assert.deepEqual([active, sibling, other, child, newer, recent].map(existsSync), [true, true, false, false, true, true]);
  const observer = protect(root, recent);
  assert.equal(checkStorage(root, 1, observer).removed, 1);
  assert.ok([active, sibling, recent].every(existsSync));
  guard.release();
  assert.equal(checkStorage(root, 1, observer).removed, 2);
  observer.release();
  assert.ok(existsSync(recent));
});

test('resuming through a directory alias protects the real family from other cleaners', t => {
  const { home, root, add, project } = fixture(t);
  const parent = add('parent', 60);
  const child = add('child', 30, join(parent.slice(0, -6), 'tasks'));
  const alias = join(home, 'alias');
  symlinkSync(project, alias, 'junction');
  const cleaner = protect(root, add('cleaner', 0));
  for (const file of [parent, child]) {
    const lease = protect(root, join(alias, file.slice(project.length)));
    assert.equal(lease.main, false);
    assert.equal(checkStorage(root, 1, cleaner).removed, 0);
    lease.release();
  }
  assert.equal(checkStorage(root, 1, cleaner).removed, 2);
  cleaner.release();
});

test('Windows: case aliases protect the on-disk family without authorizing cleanup', { skip: process.platform !== 'win32' }, t => {
  const { root, add } = fixture(t);
  const parent = add('parent', 60);
  const child = add('child', 30, join(parent.slice(0, -6), 'tasks'));
  const cleaner = protect(root, add('cleaner', 0));
  for (const alias of [parent.replace(/\.jsonl$/, '.JSONL'), child.replace('\\tasks\\', '\\TASKS\\')]) {
    assert.ok(existsSync(alias));
    const lease = protect(root, alias);
    assert.equal(lease?.main, false);
    assert.equal(checkStorage(root, 1, cleaner).removed, 0);
    lease.release();
  }
  assert.equal(checkStorage(root, 1, cleaner).removed, 2);
  cleaner.release();
});

test('foreign JSONL, invalid headers and links never force eviction of a valid transcript', t => {
  const { root, project, add, home } = fixture(t);
  const valid = add('ok', 9);
  const foreign = add('foreign', 15, project, 1024, { type: 'session', id: 'wrong' });
  const broken = add('broken', 15);
  writeFileSync(broken, '{invalid}\n');
  const outside = add('external', 17, join(home, 'outside'));
  symlinkSync(dirname(outside), join(root, '--link--'), 'junction');
  const linked = add('linked', 15);
  linkSync(linked, join(home, 'backup'));
  const notes = join(project, 'notes.jsonl');
  writeFileSync(notes, 'notes');
  const guard = protect(root, join(project, '2026-12-27T12-00-00-000Z_new.jsonl'));
  assert.equal(checkStorage(root, 512, guard).removed, 0);
  assert.throws(() => checkStorage(root, 0, guard));
  guard.release();
  assert.ok([valid, foreign, outside, linked, broken, notes].every(existsSync));
});

test('real Pi loader: only a persisted main session cleans, status is read-only and shutdown releases markers', async t => {
  const { home, root, add } = fixture(t);
  const active = add('active', 14, undefined, 720000);
  const old = add('old', 8, undefined, 720000);
  const child = add('child', 7, join(active.slice(0, -6), 'tasks'));
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.PI_SESSION_MAX_MIB = '1';
  const host = process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), '.bun'), 'install/global/node_modules');
  const { loadExtensions } = await import(pathToFileURL(join(host, '@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')).href);
  const { extensions: [ext], errors } = await loadExtensions([fileURLToPath(new URL('../index.ts', import.meta.url))], home);
  assert.deepEqual(errors, []);
  const notices = [];
  const ctx = { ui: { notify: s => notices.push(s) }, sessionManager: {} };
  const fire = (name, reason) => ext.handlers.get(name)[0]({ reason }, ctx);
  for (const file of [undefined, child, active]) {
    ctx.sessionManager.getSessionFile = () => file;
    await fire('session_start');
    assert.equal(existsSync(old), file !== active);
    if (file === active) {
      await fire('session_shutdown', 'reload');
      assert.ok(readdirSync(root).some(name => name.startsWith('.pi-live-')));
      await fire('session_start', 'reload');
    }
    await fire('session_shutdown');
    await fire('session_shutdown');
  }
  assert.ok(existsSync(active) && existsSync(child));
  assert.match(notices[0], /清理 1/);
  add('old', 8, undefined, 720000);
  await ext.commands.get('session-storage').handler('', ctx);
  assert.ok(existsSync(old));
  assert.match(notices.at(-1), /上限 1\.0 MiB/);
  assert.ok(readdirSync(root).every(name => !name.startsWith('.pi-live-')));
});
