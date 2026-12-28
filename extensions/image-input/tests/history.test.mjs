import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { rememberPreview, restorePreviews } from '../history.ts';

const root = process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), '.bun'), 'install/global/node_modules');
const { SessionManager } = await import(pathToFileURL(join(root, '@earendil-works/pi-coding-agent/dist/core/session-manager.js')));
const type = 'image-input-preview';
const key = n => n.toString(16).padStart(16, '0');
const image = (data = 'YWJj') => ({ type: 'image', data, mimeType: 'image/png' });
const text = (value = '看[高清#abcdef012345]') => ({ type: 'text', text: value });
const user = (...content) => ({ role: 'user', content, timestamp: Date.now() });

function append(session, n, ...content) {
  session.appendCustomEntry(type, key(n));
  return session.appendMessage(user(...content));
}

test('Pi JSONL resume reuses user blocks in order without rewriting or duplicating them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-image-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = SessionManager.create(dir, dir);
  const first = append(session, 1, text(), image('YWJjZA=='), image());
  append(session, 2, text('[小图#0123456789ab]'), image());
  append(session, 3, text('[原图#0123456789ab]'), image());
  const file = session.getSessionFile();
  const saved = readFileSync(file, 'utf8');
  const resumed = SessionManager.open(file, dir);
  const previews = new Map();
  restorePreviews(resumed, previews);
  assert.deepEqual([...previews.keys()], [key(1), key(2), key(3)]);
  const blocks = resumed.getEntry(first).message.content;
  assert.equal(previews.get(key(1))[0], blocks[1]);
  assert.equal(previews.get(key(1))[1], blocks[2]);
  assert.equal(saved.split('YWJjZA==').length, 2);
  assert.equal(readFileSync(file, 'utf8'), saved);
});

test('Pi branch, latest context edit, omission and compaction replace the cache', () => {
  const session = SessionManager.inMemory();
  const previews = new Map();
  const keys = () => { restorePreviews(session, previews); return [...previews.keys()]; };
  const base = append(session, 1, text(), image());
  const other = append(session, 2, text(), image());
  assert.deepEqual(keys(), [key(1), key(2)]);
  session.branch(base);
  const replacement = image('eHl6');
  session.appendContextEdit(base, { content: [text('新正文，不再包含标记'), replacement] });
  assert.deepEqual(keys(), [key(1)]);
  assert.equal(previews.get(key(1))[0], replacement);
  session.appendContextEdit(base, { content: [text()] });
  assert.deepEqual(keys(), []);
  session.branch(other);
  session.appendContextEdit(base, null);
  assert.deepEqual(keys(), [key(2)]);
  session.appendCompaction('summary', other, 100);
  assert.deepEqual(keys(), [], 'the user message alone cannot restore a compacted key');
});

test('never guess across gaps, duplicate keys, malformed entries or path-only messages', () => {
  const session = SessionManager.inMemory();
  session.appendCustomEntry(type, key(1));
  session.appendCustomEntry('unrelated', key(2));
  session.appendMessage(user(text(), image()));
  session.appendCustomEntry(type, 'not-a-key');
  session.appendMessage(user(text(), image()));
  session.appendCustomEntry(type, key(3));
  session.appendMessage({ ...user(text(), image()), role: 'toolResult' });
  append(session, 4, text('/example.png'));
  append(session, 5, text('[高清#abc]'), image());
  append(session, 6, text('[路径#abcdef012345]'), image());
  append(session, 7, text(), image(), image(null));
  append(session, 8, text(), image());
  session.appendCustomEntry(type, key(8));
  const previews = new Map();
  restorePreviews(session, previews);
  assert.equal(previews.size, 0);
});

test('compaction can hide an intervening system entry without making a valid pair', () => {
  const session = SessionManager.inMemory();
  const start = session.appendCustomEntry(type, key(1));
  session.appendMessage({ role: 'system', content: '', timestamp: Date.now() });
  session.appendMessage(user(text(), image()));
  session.appendCompaction('summary', start, 100);
  const previews = new Map();
  restorePreviews(session, previews);
  assert.equal(previews.size, 0);
});

test('live and restored caches evict whole messages by image count and encoded length', () => {
  for (const [block, limit] of [[image(), 64], [image('A'.repeat(2 * 1024 * 1024)), 32]]) {
    const session = SessionManager.inMemory();
    const live = new Map(), restored = new Map();
    for (const [n, count] of [1, 2, limit - 3, 2, limit + 1, 0].entries()) {
      const images = Array(count).fill(block);
      rememberPreview(live, key(n), images);
      append(session, n, text(), ...images);
      restorePreviews(session, restored);
      assert.deepEqual([...restored.keys()], [...live.keys()]);
      if (n === 2) assert.equal(live.size, 3);
    }
    assert.deepEqual([...live.keys()], [key(2), key(3)]);
  }
});
