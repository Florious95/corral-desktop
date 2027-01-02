// The conversation on screen, in the production App. Contract: win:diff/conversation/surface, shared:conversation/{mode,render}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat, all, ancestors, accessibleName, byClass, text, item, R } from './conversation-app-fixture.js';
import { MODES, color, computed, fill, hex } from './css-cascade.js';

const FENCE = '\x60\x60\x60';
const open = async (t, options) => (await chat(t, options)).open();
const frames = (u) => u.wire.sent.filter((m) => m.type.startsWith('conversation_'));

test('a terminal pane has no header; its menu offers the conversation only where one is possible', async (t) => {
  const u = await chat(t);
  assert.deepEqual(u.wire.of('conversation_subscribe'), [{ ref: R }]);
  assert.ok(!u.button('会话操作') && !u.composer());
  assert.ok(u.paneMenu().includes('切换为 GUI 模式'));
  assert.equal(frames(u).length, 1, 'opening the menu writes nothing');
  for (const options of [{ conversation: false }, { caps: [] }]) {
    const v = await chat(t, options);
    assert.ok(!v.paneMenu().some((x) => x.includes('GUI')), 'not even greyed out');
    assert.deepEqual(frames(v), [], JSON.stringify(options));
  }
});
test('covering the terminal sends nothing for it; a confirmed process change subscribes it once more, same size', async (t) => {
  const u = await chat(t);
  const terminal = () => u.wire.sent.filter((m) => ['subscribe', 'unsubscribe', 'resize'].includes(m.type)), [first, ...others] = terminal();
  assert.deepEqual([first.type, others], ['subscribe', []]);
  await u.open();
  assert.deepEqual(terminal(), [first], 'only the display changed');
  assert.ok(u.says('第一行') && u.button('会话操作'));
  const hidden = () => byClass(u.pane(), 'terminalpane-host').every((h) => ancestors(h).some((x) => x.attrs['aria-hidden'] === 'true' || x.attrs['aria-hidden'] === true || x.attrs.inert !== undefined || x.attrs.hidden !== undefined || computed(x, MODES[0]).get('display') === 'none' || computed(x, MODES[0]).get('visibility') === 'hidden'));
  assert.ok(hidden(), 'the terminal is not visible or reachable');
  await u.click(all(u.pane(), (n) => ['button', 'input'].includes(n.tag) && accessibleName(n) === '终端')[0]);
  assert.deepEqual(u.sent('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'tui', force: false }]);
  assert.ok(u.says('正在切换到终端…'));
  assert.deepEqual(terminal(), [first], 'nothing before the host confirms');
  // The host replaced the pane's process and ended its terminal stream.
  await u.receive('conversation_event', { ref: R, event: { type: 'worker_mode', mode: 'tui' } });
  assert.ok(!u.composer() && !u.button('会话操作'));
  assert.deepEqual(terminal(), [first, first], 'one new subscription, no resize or unsubscribe');
  await u.receive('conversation_event', { ref: R, event: { type: 'worker_mode', mode: 'tui' } });
  await u.ready({ mode: 'tui' });
  assert.deepEqual(terminal(), [first, first], 'the same mode reported again is no new process');
});
test('the header names the session, the model and what is going on', async (t) => {
  const u = await chat(t, { name: '修<b>登录</b>' });
  u.paneMenu(); u.press('切换为 GUI 模式'); await u.settle();
  assert.ok(u.says('连接中…') && u.says('正在连接会话…') && !/Pi 会话/.test(text(u.dom())));
  await u.windowReady();
  assert.ok(u.says('选择模型'), 'before the model is known');
  await u.respond(u.sent('get_state').at(-1), { data: { sessionId: 'session-a', sessionName: '修<b>登录</b>', model: { id: 'm', name: '甲模型', provider: 'p' } } });
  assert.ok(u.says('修<b>登录</b>') && u.says('甲模型') && u.says('空闲'));
  await u.live(true, 2);
  assert.ok(u.says('运行中 · 排队 2'));
  await u.live(false);
  assert.ok(!u.says('排队'));
  assert.ok(all(u.pane(), (n) => n.attrs.role === 'log').length === 1, 'the text is a log');
});
test('consent names the session and says what will happen; cancelling changes nothing', async (t) => {
  const u = await chat(t, { state: 'working' });
  const n = frames(u).length;
  u.paneMenu(); u.press('切换为 GUI 模式'); await u.settle();
  const ask = () => u.dialog('Agent 正在运行任务') ?? all(u.dom(), (x) => x.attrs.role === 'alertdialog')[0];
  assert.ok(ask() && text(ask()).includes('会话甲'));
  assert.ok(u.says('会话正在工作中。切换到原生 GUI 不会停止任务，输出将在 GUI 中继续显示。'));
  await u.pressed('取消');
  assert.deepEqual([frames(u).length, Boolean(ask()), Boolean(u.composer())], [n, false, false]);
  u.paneMenu(); u.press('切换为 GUI 模式'); await u.settle();
  await u.pressed('切换到 GUI');
  await u.windowReady({ running: true });
  assert.ok(u.composer());
  await u.click(all(u.pane(), (x) => ['button', 'input'].includes(x.tag) && accessibleName(x) === '终端')[0]);
  await u.respond(u.sent('switch_mode')[0], { success: false, data: { busy: true }, error: 'busy' });
  assert.ok(u.says('切换到终端会先停止当前任务并清空排队输入，会话内容会保留并在终端中继续。'));
  await u.pressed('停止任务并切换');
  assert.deepEqual(u.sent('switch_mode').map((p) => p.command.force), [false, true]);
});
test('answers are formatted text: headings, lists, tables and code; markup of the host stays text', async (t) => {
  const source = ['# 标题', '', '**粗** 和 \x60码\x60 <img src=x onerror=alert(1)>', '', '- 一', '', '> 引用', '', '---', '', '| 列甲 | 列乙 |', '|:--|--:|', '| x | y |', '', FENCE + 'js', 'const a = "<b>";', FENCE].join('\n');
  const u = await open(t, { page: [item('a', 'k1', source)] });
  const log = all(u.pane(), (n) => n.attrs.role === 'log')[0], shown = text(log);
  assert.ok(!shown.includes('**') && !shown.includes(FENCE) && !shown.includes('|:--'), shown);
  for (const part of ['标题', '粗', '码', '<img src=x onerror=alert(1)>', '•', '一', '引用', '列甲', 'y', 'js', '复制', 'const a = "<b>";']) assert.ok(shown.includes(part), part);
  assert.deepEqual(all(u.dom(), (n) => n.props?.dangerouslySetInnerHTML || n.tag === 'img' && n.attrs.src === 'x'), [], 'never inserted as markup');
});
test('only safe links can be pressed, and they open in the system browser', async (t) => {
  const u = await open(t, { page: [item('a', 'k1', '[好链接](https://example.com/a) [坏链接](javascript:alert(1)) [文件](file:///etc/passwd) 见 https://pi.dev/x。')] });
  assert.ok(u.says('坏链接') && u.says('文件'), 'the text stays');
  const links = all(u.pane(), (n) => n.tag === 'a' || n.attrs.role === 'link');
  assert.deepEqual(links.map((n) => text(n)), ['好链接', 'https://pi.dev/x']);
  await u.click(links[0]); await u.click(links[1]);
  assert.deepEqual(u.invoked('open_external_link'), [{ url: 'https://example.com/a' }, { url: 'https://pi.dev/x' }]);
});
test('a tool card opens to its output, which is cut when very long', async (t) => {
  const output = Array.from({ length: 700 }, (_, i) => `行${i + 1}`).join('\n');
  const u = await open(t, { page: [item('t', 'k1', output, { kind: 'tool', tool_id: 'x', tool_name: 'bash', tool_phase: 'succeeded' }), item('s', 'k2', '', { kind: 'tool', tool_id: 'y', tool_name: 'read', tool_phase: 'interrupted' })] });
  assert.ok(u.says('bash') && u.says('完成') && u.says('已中断') && !u.says('行600'));
  const toggle = ancestors(u.at('bash')).find((n) => n.attrs['aria-expanded'] !== undefined);
  assert.equal(String(toggle?.attrs['aria-expanded']), 'false');
  await u.click(u.at('bash'));
  assert.ok(u.says('行600') && !u.says('行601') && u.says('700'));
  await u.update({ upserts: [item('z', 'k9', '后来的')] });
  assert.ok(u.says('行600') && u.says('后来的'), 'it stays open while content arrives');
});
test('waiting, empty and failed conversations say so, and retry reads again', async (t) => {
  const u = await chat(t, { page: [] });
  u.answer = () => { throw 'busy'; }; // a desktop command rejects with its code
  await u.open();
  assert.ok(u.says('会话历史载入失败') && u.says('主机正忙，请稍后重试'));
  u.answer = () => u.pageOf([]);
  await u.pressed('重试');
  assert.ok(u.says('还没有消息') && !u.says('载入失败'));
});
test('the top of the text says whether there is more', async (t) => {
  const u = await chat(t);
  u.answer = (q) => (q.op === 'initial' ? u.pageOf([item('b', 'k2', '后')], { has_more_before: true, before_cursor: 'c1' }) : u.pageOf([item('a', 'k1', '先')]));
  await u.open();
  await u.click(u.at('载入更早的消息'));
  assert.ok(u.says('先') && u.says('会话开始') && !u.says('载入更早的消息'));
  const v = await chat(t);
  v.answer = () => v.pageOf([item('b', 'k2', '后')], { history_support: 'retained_window', source_omitted: true });
  await v.open();
  assert.ok(v.says('主机仅提供最近的历史窗口，更早内容未包含'));
});
test('bubbles and code have the agreed colours in both themes', async (t) => {
  const u = await open(t, { page: [item('u', 'k1', '用户的话', { kind: 'user' }), item('c', 'k2', FENCE + 'js\nplain_name\n' + FENCE)] });
  for (const env of MODES) {
    const dark = env.theme === 'dark', root = u.dom(env.theme);
    const under = (part) => hex(fill(u.at(part, root), env));
    assert.equal(under('用户的话'), dark ? '#232C39' : '#EEEAE3', env.theme);
    assert.equal(under('plain_name'), dark ? '#0A0C10' : '#F3F0EB', env.theme);
    assert.equal(hex(color(computed(u.at('plain_name', root), env).get('color'))), dark ? '#D5DCE6' : '#3A3835', env.theme);
  }
});

test('skill disclosure is plain text, preserves its open row when paging, and closes on removal or SID reuse', async (t) => {
  const raw = '<skill name="review" location="/hidden">\n[secret](https://example.com/) <img src=x>\n</skill>';
  const row = item('same', 'k2', raw + '\n\n 核对 ', { kind: 'user', image_count: 1 });
  const u = await chat(t);
  u.answer = (q) => q.op === 'initial' ? u.pageOf([row], { has_more_before: true, before_cursor: 'older' }) : u.pageOf([item('other', 'k1')]);
  await u.open();
  const log = () => all(u.pane(), (n) => n.attrs.role === 'log')[0];
  const closed = () => {
    assert.equal(String(u.button('/skill:review').attrs['aria-expanded']), 'false');
    assert.doesNotMatch(text(log()) + JSON.stringify(all(log(), () => true).map((n) => n.attrs)), /\/hidden|secret|example\.com|<skill/);
  };
  closed();
  assert.equal(text(byClass(log(), 'cv-bubble')[0]), '核对附 1 张图片');
  await u.pressed('/skill:review');
  assert.ok(u.says('[secret](https://example.com/) <img src=x>'));
  assert.deepEqual(all(log(), (n) => n.tag === 'img' || n.attrs.role === 'link'), []);
  await u.pressed('载入更早的消息');
  assert.ok(u.says('secret'));
  await u.update({ removes: [row.id] });
  await u.update({ upserts: [row] });
  closed();
  await u.pressed('/skill:review');
  Object.assign(u.view, { view_id: 'v2', source_epoch: 'ep2', session_id: 'b' });
  u.answer = () => u.pageOf([{ ...row, summary: raw }]);
  await u.windowReady();
  closed();
  assert.equal(byClass(log(), 'cv-bubble').length, 0);
  assert.ok(u.says('附 1 张图片'));
});

test('a deferred skill loads on sight, never flashes its path on failure, and retries into a closed disclosure', async (t) => {
  const original = globalThis.IntersectionObserver;
  let visible;
  globalThis.IntersectionObserver = class {
    constructor(cb) { visible = () => cb([{ isIntersecting: true }]); }
    observe() {}
    disconnect() {}
  };
  t.after(() => { if (original) globalThis.IntersectionObserver = original; else delete globalThis.IntersectionObserver; });
  const head = '<skill name="review" location="/secret-path">\nReferences are relative to /secret-path';
  const u = await open(t, { page: [item('d', 'k1', head, { kind: 'user', body_state: 'deferred', body_ref: 'b' })] });
  const hidden = () => {
    const log = all(u.pane(), (n) => n.attrs.role === 'log')[0];
    assert.doesNotMatch(text(log) + JSON.stringify(all(log, () => true).map((n) => n.attrs)), /secret-path|References|<skill/);
    assert.ok(u.says('/skill:review'));
  };
  hidden();
  assert.ok(!u.button('/skill:review') && u.says('正在载入全文'));
  let finish;
  u.answer = () => new Promise((resolve, reject) => { finish = () => reject(new Error('busy')); });
  visible();
  await u.settle();
  hidden();
  finish();
  await u.settle();
  hidden();
  assert.ok(u.says('全文载入失败') && !u.button('/skill:review'));
  u.answer = (q) => q.cursor === 'window-1' ? u.pageOf([], { body: head, body_cursor: 'next' })
    : new Promise((resolve) => { finish = () => resolve(u.pageOf([], { body: '\n</skill>\n\n核对', body_complete: true })); });
  await u.pressed('重试');
  hidden();
  assert.ok(!u.button('/skill:review') && !u.says('核对'));
  finish();
  await u.settle();
  hidden();
  assert.ok(u.says('核对') && u.button('/skill:review'));
});
