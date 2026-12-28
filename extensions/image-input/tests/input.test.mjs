import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { imagePaths } from '../paths.ts';

const root = process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), '.bun'), 'install/global/node_modules');
const parentURL = pathToFileURL(join(root, '_pi.js')).href;
registerHooks({ resolve(name, context, next) {
  return next(name, name.startsWith('@earendil-works/') && (!context.parentURL?.includes('/node_modules/') || context.parentURL.includes('/pi-image-paste/')) ? { ...context, parentURL } : context);
} });
const { register } = await import('../index.ts');
const { getImageDimensions, visibleWidth } = await import('@earendil-works/pi-tui');

function png(width) {
  const chunk = (type, data) => {
    const block = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    block.writeUInt32BE(data.length);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(8, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * 8))), chunk('IEND', Buffer.alloc(0))]);
}
const block = width => ({ type: 'image', mimeType: 'image/png', data: png(width).toString('base64') });
const theme = { borderColor: s => s, fg: (_, s) => s };
function setup({ cwd = process.cwd(), resize, clipboard, mode = 'tui' } = {}) {
  const handlers = {}, shortcuts = {}, notices = [], entries = [];
  let factory, editor, widget;
  const ctx = { cwd, mode, model: { input: ['image'] }, isIdle: () => true, ui: {
    getEditorComponent: () => factory,
    setEditorComponent(f) {
      factory = f;
      editor = f?.({ requestRender() {}, terminal: { rows: 25 } }, theme, {
        matches: (data, key) => (key === 'app.clipboard.pasteImage' && ['\x16', '\x1bv'].includes(data)) ||
          (key === 'tui.editor.deleteCharBackward' && data === '\x7f') ||
          (key === 'tui.input.submit' && data === '\r') || (key === 'app.message.followUp' && data === '\x1b\r'),
      });
    },
    getEditorText: () => editor.getExpandedText(), setEditorText: t => editor.setText(t),
    notify: text => notices.push(text), setWidget: (_, f) => { widget = f?.({}, theme); },
  } };
  register({ on: (name, h) => { handlers[name] = h; }, registerShortcut: (k, v) => { shortcuts[k] = v.handler; },
    appendEntry: (_, data) => entries.push({ data }), registerEntryRenderer: (_, render) => { handlers.render = render; },
  }, clipboard ?? (() => ({ ok: true, image: block(1230) })), resize);
  handlers.session_start({}, ctx);
  return { handlers, ctx, editor, notices, entries, widget: () => widget,
    key: k => shortcuts[k](ctx), paste: text => editor.handleInput(`\x1b[200~${text}\x1b[201~`),
    async send(extra = {}) {
      const text = editor.getExpandedText();
      editor.setText('');
      return handlers.input({ text, source: 'interactive', ...extra }, ctx);
    },
  };
}

test('whole paths only: quoted Windows drives, URI, shell escapes, reject prose and remote paths', () => {
  assert.deepEqual(imagePaths('"C:\\a b.PNG" D:\\b.jpg', '', false, true), ['C:\\a b.PNG', 'D:\\b.jpg']);
  assert.deepEqual(imagePaths('file:///C:/a%20b.png', '', false, true), ['C:\\a b.png']);
  const path = "C:\\O'Neil\\a.jpg";
  assert.deepEqual(imagePaths(path, '', false, true), [path]);
  for (const s of ["'C:\\a.png", 'file:///C:/a.png?x', 'file:///C:/a.png#x']) assert.equal(imagePaths(s, '', true, true), undefined);
  assert.deepEqual(imagePaths("'/a a.png' /b\\ b.webp", '', false, false), ['/a a.png', '/b b.webp']);
  for (const s of ['see /a.png', '/a.png and /b.png', 'foo.png', 'file://remote/a.png', '//server/foo.png', 'https://a/b.png', '/a.txt']) assert.equal(imagePaths(s, ''), undefined);
});

test('split bracketed drop, snapshot, mixed sources, order, duplicate, existing blocks, chat preview and expiry', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-image-input-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, '新 图.png');
  writeFileSync(path, png(60));
  const { handlers, editor, widget, key, send, ctx, entries, paste } = setup({ cwd });
  for (const command of ['  !!cat', '/codex', ' /model', '/skill:example']) {
    editor.setText(`${command}\n`);
    paste(`"${path}"`);
    await key('f8');
    assert.equal(editor.getText(), `${command}\n"${path}"`);
  }
  editor.setText('');
  paste('这里讨论 ' + path);
  assert.equal(editor.getText(), '这里讨论 ' + path);
  editor.setText('');
  editor.handleInput('\x1b[200~');
  editor.handleInput(`"${path}"\x1b[201~`);
  const a = editor.getText();
  assert.match(a, /小图/);
  assert.ok(widget().render(80).join('').includes(a));
  for (const command of ['!cat', '/codex']) {
    editor.setText(`${command} ${a}`);
    editor.handleInput('\r');
    editor.handleInput('\x1b\r');
    assert.equal(editor.getText(), `${command} ${a}`);
  }
  writeFileSync(path, png(90));
  editor.setText(`${a}\n"新 图.png"`);
  await key('f8');
  const b = editor.getText().split('\n')[1];
  assert.notEqual(a, b);
  editor.setText(`看${b}和${a}${a}`);
  await key('f7');
  assert.match(editor.getText(), /原图/);
  assert.ok(editor.render(24).every(line => visibleWidth(line) <= 24));
  const result = await send({ images: [block(36)] });
  assert.equal(result.action, 'transform');
  assert.deepEqual(result.images, [block(36), block(90), block(60)]);
  assert.ok(!result.text.includes('.png'));
  handlers.message_end({ message: { role: 'user', content: [{type:'text',text:result.text}, ...result.images] } }, ctx);
  assert.ok(handlers.render(entries[0], { expanded: true }, theme).render(80).length);
  assert.equal((await send({ text: result.text })).action, 'handled');
});

test('real Pi resize: compaction queue, dequeue and retry, refused original with stricter limits', async () => {
  const { editor, key, send, ctx, notices, handlers } = setup();
  editor.handleInput('\x1bv');
  const pending = editor.getText();
  editor.addToHistory(pending);
  editor.setText('');
  editor.handleInput('\x16');
  const order = [];
  const [queued] = await Promise.all([pending, 'correction'].map(text =>
    handlers.input({ text, source: 'interactive', streamingBehavior: 'followUp' }, ctx)
      .then(result => { order.push(text); return result; })));
  assert.deepEqual(order, [pending, 'correction']);
  assert.equal(queued.action, 'transform');
  editor.setText(`${queued.text}\n\n${editor.getText()}`);
  await key('f7');
  const original = await send();
  assert.deepEqual(original.images, [block(1230), block(1230)]);
  const message = { role: 'user', content: [{ type: 'text', text: original.text }, ...original.images] };
  assert.equal(handlers.message_end({ message }, ctx), undefined, 'F7 must clear scale hints on a dequeued draft');
  editor.handleInput('\x16');
  await key('f7');
  ctx.model.inputLimits = { images: { resize: { maxWidth: 800 } } };
  assert.equal((await send()).action, 'handled');
  assert.match(notices.at(-1), /修改原图/);
  assert.match(editor.getText(), /原图/);
  await key('f7');
  const result = await send({ streamingBehavior: 'steer' });
  const [image] = result.images;
  assert.equal(getImageDimensions(image.data, image.mimeType).widthPx, 1024);
  const delivered = { role: 'user', content: [{ type: 'text', text: result.text }, block(800)] };
  const final = handlers.message_end({ message: delivered }, ctx);
  assert.match(final.message.content[0].text, /Image 1:.*original 1230x8, displayed at 800x/);
});

test('only the finalized message explains the scale of each resized screenshot', async () => {
  const { editor, handlers, ctx, send } = setup();
  editor.handleInput('\x16');
  const tag = editor.getText();
  const queued = await send({ streamingBehavior: 'steer', images: [block(6)] });
  assert.equal(queued.text, tag, 'dequeue must restore the editable draft without generated hints');
  const message = { role: 'user', content: [{ type: 'text', text: queued.text }, ...queued.images] };
  const result = handlers.message_end({ message }, ctx);
  assert.match(result.message.content[0].text, /Image 2:.*original 1230x8, displayed at 1024x/);
  assert.deepEqual(result.message.content.slice(1), queued.images);
  assert.equal(handlers.message_end({ message }, ctx), undefined);
});

test('coalesced terminal input keeps the prefix before a paste and respects command mode', () => {
  const { editor } = setup();
  editor.handleInput('a\x1b[200~text\x1b[201~b');
  assert.equal(editor.getText(), 'atextb');
  editor.setText('');
  editor.handleInput('!\x1b[200~/tmp/');
  editor.handleInput('file.png\x1b[201~');
  assert.equal(editor.getText(), '!/tmp/file.png');
});

test('non-interactive input, prose, expired drafts and plain text models', async () => {
  assert.equal(setup({ mode: 'rpc' }).editor, undefined);
  const { editor, handlers, key, send, ctx } = setup();
  editor.handleInput('\x16');
  await key('f7');
  const text = editor.getText();
  for (const source of ['rpc','extension']) assert.equal((await send({ text, source })).action, 'continue');
  assert.equal((await send({ text: '看 /a.png [#image 1]' })).action, 'continue');
  assert.equal((await send({ text, streamingBehavior: 'followUp' })).action, 'handled');
  ctx.model.input = ['text'];
  assert.equal((await send()).action, 'handled');
  ctx.model.input = ['image'];
  handlers.session_tree();
  assert.equal((await send()).action, 'handled');
  handlers.session_shutdown({}, ctx);
  assert.equal(ctx.ui.getEditorComponent(), undefined);
});

test('failed preflight never sends partial input or overwrites a newer draft; shutdown invalidates in-flight work', async () => {
  for (const shutdown of [true, false]) {
    const { editor, handlers, key, send, ctx } = setup({ resize: async () => ({...block(6), wasResized: false}) });
    editor.handleInput('\x16');
    await key('f7');
    const result = send();
    await Promise.resolve(); // Allow the queued preflight to start.
    editor.setText('new draft');
    if (shutdown) handlers.session_shutdown({}, ctx);
    assert.equal((await result).action, 'handled');
    assert.equal(editor.getText(), 'new draft');
  }
});

test('normal text, shell commands and clipboard fallback remain Pi editor input', async () => {
  let reads = 0;
  const { editor, paste, send } = setup({ clipboard() { reads++; return { ok: false, reason: 'empty' }; } });
  editor.onPasteImage = () => editor.insertTextAtCursor('普通文字');
  editor.handleInput('\x16');
  paste('\n代码中的路径 /a.png 不是附件');
  assert.equal(editor.getText(), '普通文字\n代码中的路径 /a.png 不是附件');
  assert.equal((await send()).action, 'continue');
  editor.setText('!ls ');
  paste('/a.png');
  assert.equal(editor.getText(), '!ls /a.png');
  editor.handleInput('\x16');
  editor.setText('   !!cat ');
  editor.handleInput('\x1bv');
  assert.equal(editor.getText(), '   !!cat 普通文字');
  assert.equal(reads, 1);
});

test('Backspace at draft end removes just one attachment', async () => {
  const { editor, send, widget } = setup();
  editor.setText('文字');
  editor.handleInput('\x16');
  editor.handleInput('\x7f');
  assert.equal(editor.getText(), '文字');
  assert.equal(widget(), undefined);
  assert.equal((await send()).action, 'continue');
});
