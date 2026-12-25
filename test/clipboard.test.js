import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCmdV, isCtrlV, readCtrlV, readClipboardImage, readClipboardFiles,
  formatClipboardFiles, textFromPasteEvent, choosePaste,
} from '../src/term/clipboard.js';
import { override } from './stage1-v2-component-fixture.js';
import { R, uid, rows, catalog } from './stage1-v2-wire-fixture.js';
import { desktop, settle } from './stage3-fixture.js';

test('clipboard shortcuts keep Cmd+V and Ctrl+V distinct', () => {
  assert.equal(isCmdV({ type: 'keydown', key: 'v', metaKey: true, ctrlKey: false, altKey: false }), true);
  assert.equal(isCtrlV({ type: 'keydown', key: 'v', metaKey: false, ctrlKey: true, altKey: false }), true);
  assert.equal(isCtrlV({ type: 'keydown', key: 'v', metaKey: true, ctrlKey: true, altKey: false }), false);
});

test('Ctrl+V reads native image bytes and never turns plain text into an input frame', async () => {
  const png = new Uint8Array([137, 80, 78, 71]);
  let webReadCalls = 0;
  let webReadTextCalls = 0;
  const navigatorObj = { clipboard: {
    read: async () => { webReadCalls += 1; return []; },
    readText: async () => { webReadTextCalls += 1; return 'not sent'; },
  } };
  const result = await readCtrlV({ navigatorObj, nativeInvoke: async (name) => {
    assert.equal(name, 'read_clipboard_image');
    return { name: 'clipboard.png', mime: 'image/png', bytes: [...png] };
  } });
  assert.equal(result.kind, 'image');
  assert.deepEqual([...result.attachment.bytes], [...png]);
  assert.equal(webReadCalls, 0);
  assert.equal(webReadTextCalls, 0);

  const textOnly = await readCtrlV({ navigatorObj, nativeInvoke: async () => null });
  assert.deepEqual(textOnly, { kind: 'empty' });
  assert.equal(webReadCalls, 0);
  assert.equal(webReadTextCalls, 0);
});

test('Cmd+V text is the only paste payload even when clipboard carries an image', () => {
  const event = { clipboardData: { getData: (type) => type === 'text/plain' ? 'caption' : '' } };
  assert.equal(textFromPasteEvent(event), 'caption');
  const imageOnly = { clipboardData: { getData: () => '' } };
  assert.equal(textFromPasteEvent(imageOnly), '');
});

test('native clipboard command returns real command bytes without Web Clipboard access', async () => {
  let webReadCalls = 0;
  const result = await readClipboardImage({
    navigatorObj: { clipboard: { read: async () => { webReadCalls += 1; throw new Error('must not be called'); } } },
    nativeInvoke: async (name) => {
      assert.equal(name, 'read_clipboard_image');
      return { name: 'clipboard.png', mime: 'image/png', bytes: [1, 2, 3] };
    },
  });
  assert.deepEqual([...result.bytes], [1, 2, 3]);
  assert.equal(webReadCalls, 0);
});

test('native clipboard no-image result is an empty Ctrl+V without Web text fallback', async () => {
  let webReadTextCalls = 0;
  const result = await readCtrlV({
    navigatorObj: { clipboard: { readText: async () => { webReadTextCalls += 1; return 'must not be sent'; } } },
    nativeInvoke: async (name) => {
      assert.equal(name, 'read_clipboard_image');
      return null;
    },
  });
  assert.deepEqual(result, { kind: 'empty' });
  assert.equal(webReadTextCalls, 0);
});

test('native clipboard file reader preserves order and returns null as no files', async () => {
  const calls = [];
  const files = await readClipboardFiles({ nativeInvoke: async (name) => {
    calls.push(name);
    return ['/Users/me/one.txt', '/Users/me/two.txt'];
  } });
  assert.deepEqual(files, ['/Users/me/one.txt', '/Users/me/two.txt']);
  assert.deepEqual(calls, ['read_clipboard_files']);
  assert.deepEqual(await readClipboardFiles({ nativeInvoke: async () => null }), []);
});

test('Finder file paths use POSIX quoting only when needed', () => {
  assert.equal(formatClipboardFiles(['/Users/me/one.txt', '/Users/me/dir/file name.txt']), "/Users/me/one.txt '/Users/me/dir/file name.txt'");
  assert.equal(formatClipboardFiles(["/Users/me/o'k.txt", '/Users/me/$draft`1`']), "'/Users/me/o'\"'\"'k.txt' '/Users/me/$draft`1`'");
  assert.throws(() => formatClipboardFiles(['/Users/me/bad\nname']), /无法安全粘贴/);
  assert.throws(() => formatClipboardFiles(['relative.txt']), /无法安全粘贴/);
});

test('one paste delivers one kind of content: files, then text, then an image', async (t) => {
  const imageFile = { name: 'shot.png', type: 'image/png' };
  const paths = (text) => ({ kind: 'text', text }), image = { kind: 'image', imageFile };
  for (const [what, content, expected] of [
    ['files before text and image, in order, quoted when needed', { files: ['C:\\a b.txt', 'D:\\c.txt'], text: 'words', imageFile }, paths("'/mnt/c/a b.txt' /mnt/d/c.txt")],
    ['an image file in a local session', { files: ['C:\\shot.png'], imageFile, remote: false }, paths('/mnt/c/shot.png')],
    ['a single image file in a remote session', { files: ['C:\\shot.png'], imageFile, remote: true }, image],
    ['two image files in a remote session', { files: ['C:\\shot.png', 'C:\\b.png'], imageFile, remote: true }, paths('/mnt/c/shot.png /mnt/c/b.png')],
    ['a single file that is no image in a remote session', { files: ['C:\\a.txt'], imageFile: null, remote: true }, paths('/mnt/c/a.txt')],
    ['text before an image, blank text included', { files: [], text: ' \n', imageFile }, paths(' \n')],
    ['a screenshot', { files: null, text: '', imageFile, remote: false }, image],
    ['nothing', { files: [], text: '', imageFile: null }, { kind: 'empty' }],
  ]) await t.test(what, () => assert.deepEqual(choosePaste(content), expected));
  for (const path of ['\\\\nas\\share\\a.txt', 'relative.txt', 'C:\\a\nb.txt', 'C:\\a\0.txt', null]) {
    await t.test(`a batch with ${JSON.stringify(path)} is refused whole`, () => {
      for (const remote of [false, true]) assert.throws(() => choosePaste({ files: ['C:\\fine.txt', path], text: 'words', imageFile, remote }));
    });
  }
});

/* Forced paste in the production App: files before text (shared:input/files, win:diff/host/clipboard). */
const NOTHING = '剪贴板中没有文本';
async function paste(t, files, clipboardText) {
  let read = 0;
  const { f } = await desktop(t, { commands: { read_clipboard_files: files } });
  const wire = f.auth('A', [catalog(rows([R]))]);
  await f.catalogVisible(uid('A'));
  t.after(override({ navigator: { clipboard: { readText: async () => { read++; return clipboardText; } } } }));
  await f.terminal(uid('A')).onForceTextPaste();
  await settle(); f.run();
  return { sent: wire.of('input').map((m) => m.text), read: () => read, notice: f.lookup(f.Toast).message };
}
test('copied files win over text and arrive as quoted paths in order, without Enter', async (t) => {
  const p = await paste(t, () => ['C:\\a b.txt', 'D:\\c.txt'], 'text');
  assert.deepEqual([p.sent, p.read()], [["'/mnt/c/a b.txt' /mnt/d/c.txt"], 0]);
});
test('no files, or files that cannot be read, fall back to the text; no text says so', async (t) => {
  for (const [what, files] of [['no files', () => null], ['failure', () => { throw 'clipboard_unavailable'; }]]) {
    await t.test(what, async (t) => assert.deepEqual((await paste(t, files, 'plain')).sent, ['plain']));
    await t.test(`${what}, no text`, async (t) => { const p = await paste(t, files, ''); assert.deepEqual([p.sent, p.notice], [[], NOTHING]); });
  }
});
