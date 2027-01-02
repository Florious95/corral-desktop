// Writing and sending. Contract: shared:conversation/{prompt,attachments}, win:diff/conversation/composer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, item, picked, texts, ROUTE, TOKEN, BASIC } from './conversation-fixture.js';
import { chat, all, accessibleName, text, A, R } from './conversation-app-fixture.js';
import { rows, until } from './stage1-v2-wire-fixture.js';

const send = (r, value) => r.do((c) => { if (value !== undefined) c.setDraft(value); c.submit(); });
const MB = 1024 * 1024;

test('a message is written once, exactly as typed, and the draft goes only when the host confirms that id', async (t) => {
  const r = await rig(t).gui(), typed = '  第一行\n\t第二行 🚀  ';
  await r.do((c) => { c.setDraft(typed); c.submit(); c.submit(); });
  const [p, ...more] = r.commands('prompt');
  assert.deepEqual([p.command, more], [{ type: 'prompt', message: typed }, []]);
  assert.ok(p.id.length >= 1 && p.id.length <= 64);
  assert.deepEqual([r.state().draft, r.state().sending, texts(r.state().rows)], [typed, 'confirming', ['第一行']], 'no row is invented here');
  await r.respond({ ...p, id: 'someone-else' });
  assert.equal(r.state().draft, typed);
  await r.respond(p);
  assert.deepEqual([r.state().draft, r.state().sending, r.state().unconfirmed], ['', null, false]);
});
test('nothing is sent while empty, composing, or before the run state is known', async (t) => {
  const r = await rig(t).gui();
  await send(r, ''); await send(r, ' \n\t');
  await r.do((c) => { c.setDraft('字'); c.setComposing(true); c.submit(); });
  assert.deepEqual(r.commands('prompt'), []);
  await r.do((c) => { c.setComposing(false); c.submit(); });
  assert.equal(r.commands('prompt').length, 1);
  const early = await rig(t).boot();
  await early.ready();
  await early.do((c) => c.requestMode('gui'));
  await send(early, '太早');
  assert.deepEqual([early.commands('prompt'), early.state().draft], [[], '太早']);
});
test('while the session runs a message is steering', async (t) => {
  const r = await rig(t).gui({ running: true });
  await send(r, '换个方向');
  assert.deepEqual(r.commands('prompt')[0].command, { type: 'prompt', message: '换个方向', streamingBehavior: 'steer' });
});
test('text typed after sending is not cleared by the confirmation', async (t) => {
  const r = await rig(t).gui();
  await send(r, '一');
  await r.do((c) => c.setDraft('一二'));
  await r.respond(r.commands('prompt')[0]);
  assert.deepEqual([r.state().draft, r.state().sending], ['一二', null]);
});
test('a refusal keeps the draft and says why; sending again uses a new id', async (t) => {
  const r = await rig(t).gui();
  await send(r, '甲');
  await r.respond(r.commands('prompt')[0], { success: false, error: '额度已用完' });
  assert.match(JSON.stringify(r.state().notice), /额度已用完/);
  assert.deepEqual([r.state().draft, r.state().sending, r.state().unconfirmed], ['甲', null, false]);
  await send(r);
  const [a, b] = r.commands('prompt');
  assert.notEqual(a.id, b.id);
});
test('without an answer in 15 seconds, or when it cannot be written, the result is unconfirmed and never sent again', async (t) => {
  const r = await rig(t).gui();
  await send(r, '甲');
  await r.advance(14_900);
  assert.equal(r.state().sending, 'confirming');
  await r.advance(200);
  assert.deepEqual([r.state().draft, r.state().sending, r.state().unconfirmed], ['甲', null, true]);
  await r.advance(120_000);
  await r.respond(r.commands('prompt')[0]);
  assert.deepEqual([r.commands('prompt').length, r.state().draft], [1, '甲'], 'a late answer clears nothing');
  const w = await rig(t).gui();
  w.writable = false;
  await send(w, '乙');
  assert.deepEqual([w.state().draft, w.state().sending, w.state().unconfirmed], ['乙', null, true]);
});
test('a lost connection ends a waiting message unconfirmed and replays nothing', async (t) => {
  const r = await rig(t).gui();
  await send(r, '甲');
  const [p] = r.commands('prompt');
  await r.drop();
  assert.deepEqual([r.state().draft, r.state().sending, r.state().unconfirmed], ['甲', null, true]);
  await send(r);
  await r.back(); await r.newView(2);
  await r.respond(p);
  assert.deepEqual([r.commands('prompt').length, r.state().draft, r.state().unconfirmed], [1, '甲', true]);
});
test('a command over 16 KiB is not sent and the draft stays', async (t) => {
  const r = await rig(t).gui(), long = '汉'.repeat(5600);
  await send(r, long);
  assert.deepEqual([r.commands('prompt'), r.state().draft, r.state().sending, r.state().unconfirmed], [[], long, null, false]);
  assert.match(JSON.stringify(r.state().notice), /上限/);
  await send(r, 'x'.repeat(15_000));
  assert.equal(r.commands('prompt').length, 1);
});
test('/compact, /new and /clear alone open their panel; as part of a message they are text', async (t) => {
  for (const [typed, opens] of [['/compact', true], [' /new \n', true], ['/clear', true], ['/compact 现在', false], ['请 /new', false]]) {
    const r = await rig(t).gui();
    await send(r, typed);
    assert.deepEqual([Boolean(r.state().action), r.acts().map((p) => p.command.type)], [opens, opens ? [] : ['prompt']], typed);
  }
});
test('stopping waits for the live state, not for the answer, and leaves the draft alone', async (t) => {
  const r = await rig(t).gui({ running: true });
  await r.do((c) => { c.setDraft('草稿'); c.stop(); c.stop(); });
  assert.deepEqual(r.commands('abort').map((p) => p.command), [{ type: 'abort' }]);
  await r.respond(r.commands('abort')[0]);
  assert.equal(r.state().stopping, true);
  await r.live(10, 11, false);
  assert.deepEqual([r.state().stopping, r.state().running, r.state().draft], [false, false, '草稿']);
  await r.live(11, 12, true);
  await r.do((c) => c.stop());
  await r.advance(15_100);
  assert.deepEqual([r.state().stopping, Boolean(r.state().notice), r.commands('abort').length], [false, true, 2]);
});
test('history that never arrives blocks neither sending nor the run state', async (t) => {
  const r = rig(t);
  r.answer = () => new Promise(() => {});
  await r.boot(); await r.ready(); await r.do((c) => c.requestMode('gui')); await r.windowReady();
  await send(r, '先发');
  await r.respond(r.commands('prompt')[0]);
  await r.live(10, 11, true);
  assert.deepEqual([r.state().phase, r.state().draft, r.state().running, r.commands('prompt').length], ['loading', '', true, 1]);
});
test('each session keeps its own draft, in memory only', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => c.setDraft('甲的草稿'));
  await r.newView(2, { session_id: 'session-b' });
  assert.equal(r.state().draft, '');
  await r.do((c) => c.setDraft('乙的草稿'));
  await r.newView(3, { session_id: 'session-a' });
  assert.equal(r.state().draft, '甲的草稿');
  assert.doesNotMatch([...r.storage.m.values()].join(), /草稿/);
});
test('on a record stream the answer in the stream confirms the message', async (t) => {
  const r = await rig(t, { caps: BASIC }).gui();
  await send(r, '甲');
  assert.equal(r.state().draft, '甲');
  await r.event({ type: 'response', id: r.commands('prompt')[0].id, command: 'prompt', success: true }, { seq: 5 });
  assert.deepEqual([r.state().draft, r.state().sending], ['', null]);
});

/* ——— Attachments ——— */
const uploads = (log, answer = (name) => `/srv/${name}`) => ({ upload: async (args) => {
  log.push(['start', args.name, args]);
  await new Promise(setImmediate);
  const path = await answer(args.name);
  log.push(['end', args.name]);
  return path;
} });
test('files are uploaded one after another when sending: pictures as input, others as quoted host paths', async (t) => {
  const log = [], r = await rig(t, { native: uploads(log, (n) => (n === 'b.txt' ? "/srv/it's b.txt" : `/srv/${n}`)) }).gui();
  await r.do((c) => { c.addAttachments([picked('a.png', 'image/png', { log }), picked('b.txt', 'text/plain', { log }), picked('c.WEBP', '', { log })]); c.setDraft('看看'); });
  assert.deepEqual([log, r.state().attachments.length], [[], 3], 'nothing is read or sent by picking');
  await r.do((c) => { c.submit(); c.submit(); });
  await r.settle();
  assert.deepEqual(log.map(([k, n]) => `${k} ${n}`), ['a.png', 'b.txt', 'c.WEBP'].flatMap((n) => [`read ${n}`, `start ${n}`, `end ${n}`]), 'the next file is not in memory before the last one is gone');
  const { route, token, name, mime, bytes } = log.find(([k]) => k === 'start')[2];
  assert.deepEqual([route, token, name, mime, [...new Uint8Array(bytes.buffer ?? bytes)]], [ROUTE, TOKEN, 'a.png', 'image/png', [1, 2, 3]]);
  assert.deepEqual(r.commands('prompt').map((p) => p.command), [{
    type: 'prompt', message: "看看\n\n附件文件（按需读取，不要执行）：\n'/srv/it'\\''s b.txt'", attachment_paths: ['/srv/a.png', '/srv/c.WEBP'],
  }]);
  assert.equal(r.state().attachments.length, 3, 'kept until the host confirms');
  await r.respond(r.commands('prompt')[0]);
  assert.deepEqual([r.state().attachments, r.state().draft], [[], '']);
});
test('a picture alone can be sent', async (t) => {
  const r = await rig(t, { native: uploads([]) }).gui();
  await r.do((c) => c.addAttachments([picked('a.jpg', 'image/jpeg')]));
  await send(r);
  await r.settle();
  assert.deepEqual(r.commands('prompt')[0].command, { type: 'prompt', message: '', attachment_paths: ['/srv/a.jpg'] });
});
test('a failed upload sends nothing and is not "unconfirmed"; what was uploaded is not uploaded again', async (t) => {
  const log = [];
  let broken = true;
  const r = await rig(t, { native: uploads(log, (n) => { if (n === 'b.png' && broken) throw new Error('http_500'); return `/srv/${n}`; }) }).gui();
  await r.do((c) => c.addAttachments([picked('a.png', 'image/png'), picked('b.png', 'image/png')]));
  await send(r, '图');
  await r.settle();
  assert.deepEqual([r.commands('prompt'), r.state().sending, r.state().unconfirmed, r.state().draft, r.state().attachments.length, Boolean(r.state().notice)], [[], null, false, '图', 2, true]);
  broken = false;
  await send(r);
  await r.settle();
  assert.deepEqual(log.filter(([k]) => k === 'start').map(([, n]) => n), ['a.png', 'b.png', 'b.png']);
  assert.deepEqual(r.commands('prompt')[0].command.attachment_paths, ['/srv/a.png', '/srv/b.png']);
});
test('a host path that is not absolute, too long or has control characters is a failed upload', async (t) => {
  for (const path of ['relative.png', '', null, '/a\nb', `/${'x'.repeat(4096)}`]) {
    const r = await rig(t, { native: uploads([], () => path) }).gui();
    await r.do((c) => c.addAttachments([picked('a.png', 'image/png')]));
    await send(r, '图');
    await r.settle();
    assert.deepEqual([r.commands('prompt'), r.state().attachments.length, r.state().sending], [[], 1, null], String(path).slice(0, 20));
  }
});
test('a connection lost during the upload sends nothing, now or later', async (t) => {
  let done;
  const r = await rig(t, { native: { upload: () => new Promise((resolve) => { done = resolve; }) } }).gui();
  await r.do((c) => c.addAttachments([picked('a.png', 'image/png')]));
  await send(r, '图');
  assert.equal(r.state().sending, 'uploading');
  await r.drop();
  assert.deepEqual([r.state().sending, r.state().unconfirmed, r.state().attachments.length], [null, false, 1]);
  done('/srv/a.png');
  await r.back(); await r.newView(2);
  assert.deepEqual([r.commands('prompt'), r.state().draft], [[], '图']);
});
test('empty and oversized files and a sixth one stay out, with a reason; the others are added', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => c.addAttachments([picked('empty.txt', '', { size: 0 }), picked('big.bin', '', { size: 20 * MB + 1 }), picked('fits.bin', '', { size: 20 * MB })]));
  assert.deepEqual([r.state().attachments.map((a) => a.name), Boolean(r.state().notice)], [['fits.bin'], true]);
  await r.do((c) => c.addAttachments(['1', '2', '3', '4', '5'].map((n) => picked(n))));
  assert.deepEqual(r.state().attachments.map((a) => a.name), ['fits.bin', '1', '2', '3', '4']);
  await r.do((c) => c.removeAttachment(r.state().attachments[0].id));
  assert.deepEqual(r.state().attachments.map((a) => a.name), ['1', '2', '3', '4']);
});
test('a file added while a message waits stays for the next one', async (t) => {
  const r = await rig(t, { native: uploads([]) }).gui();
  await r.do((c) => c.addAttachments([picked('a.png', 'image/png')]));
  await send(r, '图');
  await r.settle();
  await r.do((c) => c.addAttachments([picked('later.png', 'image/png')]));
  await r.respond(r.commands('prompt')[0]);
  assert.deepEqual(r.state().attachments.map((a) => a.name), ['later.png']);
});

/* ——— The input card ——— */
test('Enter sends; Shift+Enter, a held key and an unfinished input method do not', async (t) => {
  const u = await (await chat(t)).open();
  await u.type('nihao');
  await u.hit('Enter', { shiftKey: true });
  await u.hit('Enter', { repeat: true });
  await u.hit('Enter', { isComposing: true });
  await u.hit('Enter', { keyCode: 229 });
  u.fire(u.composer(), 'onCompositionStart');
  await u.type('你好');
  await u.hit('Enter');
  await u.update({ upserts: [item('b', 'k2', '同时到达')] });
  assert.ok(u.says('同时到达'), 'live content goes on');
  assert.equal(u.shown(u.composer()), '你好', 'and leaves the text alone');
  assert.deepEqual(u.sent('prompt'), []);
  u.fire(u.composer(), 'onCompositionEnd', { data: '你好' });
  const e = await u.hit('Enter');
  assert.deepEqual([u.sent('prompt').map((p) => p.command), e.defaultPrevented], [[{ type: 'prompt', message: '你好' }], true]);
});
test('the main button and the line below say what will happen', async (t) => {
  const u = await (await chat(t)).open();
  assert.ok(u.says('Enter 发送 · Shift+Enter 换行'));
  assert.ok(u.button('发送消息').props.disabled, 'nothing to send yet');
  await u.live(true);
  assert.ok(u.says('生成中 · 可发送中途指令') && u.button('停止生成') && !u.button('发送中途指令'));
  await u.type('等等');
  assert.ok(u.button('停止生成') && u.button('发送中途指令'));
  await u.pressed('发送中途指令');
  assert.ok(u.says('正在确认发送…'));
  await u.respond(u.sent('prompt')[0], { success: false, error: '额度已用完' });
  assert.ok(u.says('额度已用完'));
  await u.pressed('停止生成');
  assert.ok(u.says('正在停止…'));
  assert.equal(u.sent('abort').length, 1);
});
test('files are picked with the page\'s own picker, listed by name and can be taken out', async (t) => {
  const u = await (await chat(t)).open();
  assert.ok(u.button('添加文件或图片'));
  const input = all(u.dom(), (n) => n.tag === 'input' && n.attrs.type === 'file' && !/pairing|qr/i.test(n.attrs.id ?? ''))[0];
  assert.ok(input?.props.multiple, 'several files at once');
  u.fire(input, 'onChange', { target: { files: [picked('报告.pdf'), picked('图.png', 'image/png')], value: '' } });
  await u.settle();
  assert.ok(u.says('报告.pdf') && u.says('图.png'));
  const remove = all(u.dom(), (n) => n.tag === 'button' && /移除|删除/.test(accessibleName(n)) && /报告\.pdf/.test(accessibleName(n) + text(n.parent)))[0];
  await u.click(remove);
  assert.ok(!u.says('报告.pdf') && u.says('图.png'));
  assert.deepEqual([u.sent('prompt'), u.invoked('conversation_upload')], [[], []]);
});

test('skill expansion remains verbatim on the wire and in an unconfirmed draft', async (t) => {
  const raw = '<skill name="run" location="/path">\n正文\n</skill>\n\n  请求\n';
  const r = await rig(t).gui();
  await send(r, raw);
  assert.deepEqual([r.state().draft, r.commands('prompt')[0].command], [raw, { type: 'prompt', message: raw }]);
});

test('only Pi or an unnamed legacy provider can steer, independent of the model vendor', async (t) => {
  for (const provider of [undefined, '', 'PI', 'pi', 'claude_code', 'codex', 'grok', 'cursor', 'antigravity']) {
    const r = await rig(t, { provider }).gui({ running: true });
    await send(r, '保留');
    if (!provider || provider.toLowerCase() === 'pi') {
      assert.equal(r.commands('prompt')[0].command.streamingBehavior, 'steer');
      continue;
    }
    assert.deepEqual([r.state().inputReady, r.state().canSteer, r.acts(), r.state().draft], [true, false, [], '保留'], provider);
    await r.do((c) => c.stop());
    await r.respond(r.commands('abort')[0]);
    await send(r);
    await r.live(10, 11, false);
    assert.deepEqual(r.commands('prompt'), [], 'stop receipt is not idle and idle never auto-sends');
    await send(r);
    assert.deepEqual(r.commands('prompt')[0].command, { type: 'prompt', message: '保留' });
  }
});

test('a non-Pi picker rejects an entire mixed batch on MIME, extension or disguised file signature', async (t) => {
  const log = [], r = await rig(t, { provider: 'claude_code', native: uploads(log) }).gui();
  await r.do((c) => { c.setDraft('keep'); c.addAttachments([picked('keep.txt')]); });
  for (const file of [picked('a', 'image/png'), picked('a.Jpg', 'text/plain'),
    picked('a.bin', 'text/plain', { bytes: [137, 80, 78, 71, 13, 10, 26, 10] }),
    picked('x', '', { bytes: [255, 216, 255] }), picked('x', '', { bytes: Buffer.from('GIF89a') }),
    picked('x', 'application/octet-stream', { bytes: Buffer.from('RIFF1234WEBP') })]) {
    await r.do((c) => { c.addAttachments([picked('more.pdf'), file]); c.submit(); });
    assert.deepEqual([r.state().attachments.map((a) => a.name), r.state().draft, r.state().notice], [['keep.txt'], 'keep', '这种智能体不接受图片，未添加']);
  }
  await r.live(10, 11, true);
  await send(r);
  assert.deepEqual([log, r.acts()], [[], []]);
});

test('a restored Pi draft including a cached image cannot be uploaded or submitted to a new provider', async (t) => {
  const log = [], r = await rig(t, { provider: 'pi', native: uploads(log) }).gui();
  await r.do((c) => c.addAttachments([picked('x.png'), picked('a.txt')]));
  await send(r, 'old');
  await r.settle();
  await r.respond(r.commands('prompt')[0], { success: false });
  await r.newView(2, { session_id: 'another' });
  await r.do((c) => c.sessionState({ provider: 'cursor' }));
  await r.newView(3, { session_id: 'session-a' });
  log.length = 0;
  await send(r);
  assert.deepEqual([log, r.commands('prompt').length, r.state().attachments.length, r.state().draft], [[], 1, 2, 'old']);
  assert.match(r.state().notice, /不接受图片/);
});

test('a non-Pi turn that starts during upload leaves the draft and cached reference for manual retry only', async (t) => {
  let finish;
  const r = await rig(t, { provider: 'codex', native: { upload: () => new Promise((resolve) => { finish = resolve; }) } }).gui();
  await r.do((c) => c.addAttachments([picked('a.txt')]));
  await send(r, 'hello');
  await r.live(10, 11, true);
  finish('/srv/a.txt');
  await r.settle();
  assert.deepEqual([r.commands('prompt'), r.state().sending, r.state().unconfirmed, r.state().attachments.length, r.state().draft], [[], null, false, 1, 'hello']);
  await r.live(11, 12, false);
  assert.deepEqual(r.commands('prompt'), []);
  await send(r);
  assert.deepEqual(r.commands('prompt')[0].command, { type: 'prompt', message: "hello\n\n附件文件（按需读取，不要执行）：\n'/srv/a.txt'" });
});

test('running non-Pi keeps Stop reachable with or without content; neither Enter nor Send steers', async (t) => {
  const u = await (await chat(t, { provider: 'claude_code' })).open({ running: true });
  assert.ok(u.button('添加文件') && !u.button('添加文件或图片'));
  assert.ok(u.button('停止生成') && !u.button('发送消息'));
  await u.type('等候');
  await u.hit('Enter');
  assert.ok(u.says('生成中 · 完成或停止后再发送'));
  assert.ok(u.button('发送消息').props.disabled && !u.button('停止生成').props.disabled);
  await u.pressed('停止生成');
  assert.deepEqual([u.sent('prompt'), u.sent('abort').length], [[], 1]);
});

test('a relist changing Pi to a named provider immediately turns off steering without replacing the pane', async (t) => {
  const u = await (await chat(t, { provider: 'pi' })).open({ running: true });
  await u.type('会保留的草稿');
  assert.ok(u.button('发送中途指令'));
  const changed = { ...rows([R])[0], provider: 'codex', conversation: true, conversation_mode: 'rpc', state: 'idle', activity: 'idle' };
  await u.receive('list_delta', { seq: 2, changed_sessions: [changed],
    added_sessions: [], removed_refs: [], changed_workspaces: [], removed_workspaces: [] });
  await until(() => u.f.stage().agentByKey.get(A)?.provider === 'codex', 'the updated provider reaches the App');
  await u.settle();
  assert.ok(u.button('添加文件') && u.button('发送消息').props.disabled);
  await u.hit('Enter');
  assert.deepEqual([u.shown(u.composer()), u.sent('prompt')], ['会保留的草稿', []]);
});
