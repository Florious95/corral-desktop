// Session actions and export. Contract: shared:conversation/{operations,export}, win:diff/conversation/panels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, BASIC, ROUTE, TOKEN } from './conversation-fixture.js';
import { chat, all, byClass, isOff, text } from './conversation-app-fixture.js';

const json = (x) => JSON.stringify(x);
/** Whether the panel still waits: while it does it cannot be closed. */
async function waiting(r) { await r.do((c) => c.closeAction()); return r.state().action !== null; }
const act = (r, kind, input = {}) => r.do((c) => { c.openAction(kind); c.submitAction(input); });

test('opening an action writes nothing except the two host catalogs', async (t) => {
  for (const [kind, writes] of [['new', []], ['clone', []], ['compact', []], ['export', []], ['rename', []], ['history', ['list_sessions']], ['fork', ['fork_points']]]) {
    const r = await rig(t).gui(), n = r.commands().length;
    await r.do((c) => c.openAction(kind));
    assert.deepEqual([r.commands().slice(n).map((p) => p.command.type), Boolean(r.state().action)], [writes, true], kind);
    assert.equal(await waiting(r), false, `${kind} can be closed`);
  }
});
test('a new or cloned session is done only when the answer names another session and this pane is ready on it', async (t) => {
  for (const [kind, type] of [['new', 'new_session'], ['clone', 'clone_session']]) {
    const r = await rig(t).gui();
    await act(r, kind);
    await r.do((c) => c.submitAction({}));
    assert.deepEqual(r.commands(type).map((p) => p.command), [{ type, force: false }], 'one command, however often it is pressed');
    assert.equal(await waiting(r), true, 'before the answer');
    await r.resync('source_changed');
    const n = r.subscribes().length;
    await r.advance(3_000);
    assert.equal(r.subscribes().length, n, 'the new window waits for the answer');
    await r.respond(r.commands(type)[0], { data: { session_id: 'session-b' } });
    await r.advance(1_000);
    assert.equal(r.subscribes().length, n + 1);
    assert.equal(await waiting(r), true, 'the answer alone is not enough');
    await r.newView(2, { session_id: 'session-b' });
    assert.equal(r.state().session.id, 'session-b');
    assert.equal(await waiting(r), false);
  }
});
test('replacing the session costs no recovery attempt', async (t) => {
  const r = await rig(t).gui();
  for (let n = 2; n <= 5; n++) {
    await act(r, 'new');
    await r.resync('source_changed');
    await r.respond(r.commands('new_session').at(-1), { data: { session_id: `session-${n}` } });
    await r.advance(1_000);
    await r.newView(n, { session_id: `session-${n}` });
    assert.equal(r.state().phase, 'ready', String(n));
    await r.do((c) => c.closeAction());
  }
  await r.resync('gap');
  await r.advance(1_000);
  await r.newView(9, { session_id: 'session-5' });
  assert.equal(r.state().phase, 'ready');
});
test('a cancelled answer, or one that names the same session, is not a new session', async (t) => {
  for (const data of [{ cancelled: true, session_id: 'session-b' }, { session_id: 'session-a' }, {}]) {
    const r = await rig(t).gui();
    await act(r, 'new');
    await r.respond(r.commands('new_session')[0], { data });
    assert.deepEqual([Boolean(r.state().action), r.commands('new_session').length, r.state().session.id], [true, 1, 'session-a'], json(data));
    assert.equal(await waiting(r), false);
  }
});
test('on a record stream a new session is confirmed by cancelled: false', async (t) => {
  const r = await rig(t, { caps: BASIC }).gui();
  await act(r, 'new');
  await r.event({ type: 'response', id: r.commands('new_session')[0].id, command: 'new_session', success: true, data: { cancelled: false } }, { seq: 9 });
  assert.deepEqual([r.state().rows, await waiting(r)], [[], false]);
});
test('no action opens while text is composed or a message or stop waits', async (t) => {
  for (const block of [(c) => c.setComposing(true), (c) => { c.setDraft('x'); c.submit(); }, (c) => c.stop()]) {
    const r = await rig(t).gui({ running: true });
    await r.do(block);
    await r.do((c) => c.openAction('new'));
    assert.equal(r.state().action, null, String(block));
  }
});
test('compacting needs a stopped session and is done only with a summary', async (t) => {
  const busy = await rig(t).gui({ running: true });
  await act(busy, 'compact');
  assert.deepEqual(busy.commands('compact'), []);
  const r = await rig(t).gui();
  await act(r, 'compact');
  assert.deepEqual(r.commands('compact').map((p) => p.command), [{ type: 'compact' }]);
  await r.respond(r.commands('compact')[0], { data: { summary: '保留了要点' } });
  assert.match(json(r.state().action), /保留了要点/);
  const accepted = await rig(t).gui();
  await act(accepted, 'compact');
  await accepted.respond(accepted.commands('compact')[0], { data: {} });
  assert.match(json(accepted.state().action), /未确认/);
});
test('a lost connection or a long silence ends the action as unknown; nothing is sent again', async (t) => {
  const lost = await rig(t).gui();
  await act(lost, 'new');
  const [p] = lost.commands('new_session');
  await lost.drop(); await lost.back(); await lost.newView(2);
  await lost.respond(p, { data: { session_id: 'session-b' } });
  assert.deepEqual([lost.commands('new_session').length, lost.state().session.id, await waiting(lost)], [1, 'session-a', false]);
  const slow = await rig(t).gui();
  await act(slow, 'new');
  await slow.advance(154_000);
  assert.equal(await waiting(slow), true);
  await slow.advance(2_000);
  assert.match(json(slow.state().action), /核对/);
  assert.deepEqual([slow.commands('new_session').length, await waiting(slow)], [1, false]);
  const list = await rig(t).gui();
  await list.do((c) => c.openAction('history'));
  await list.advance(46_000);
  assert.match(json(list.state().action), /核对|超时/);
});

/* ——— Export ——— */
function exporter(over = {}) {
  const log = [], step = (name, result) => async (args) => { log.push([name, args]); return typeof result === 'function' ? result(args) : result; };
  return { log, native: {
    exportChoose: step('choose', { ticket: 'ticket-1', name: '会话.html' }), exportDownload: step('download', 1234), exportFinish: step('finish', true),
    ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, step({ exportChoose: 'choose', exportDownload: 'download', exportFinish: 'finish' }[k], v)])),
  } };
}
const later = () => { const x = {}; x.promise = new Promise((resolve, reject) => { Object.assign(x, { resolve, reject }); }); return x; };

test('export picks the place first, downloads once and then replaces the file', async (t) => {
  const x = exporter(), r = await rig(t, x).gui();
  await r.do((c) => { c.openAction('export'); c.submitAction({}); c.submitAction({}); });
  assert.deepEqual(x.log.map(([k]) => k), ['choose', 'download', 'finish']);
  assert.deepEqual(x.log[1][1], { ticket: 'ticket-1', route: ROUTE, token: TOKEN, sessionId: 'session-a', sessionRef: r.subscribes()[0].ref });
  assert.deepEqual(x.log[2][1], { ticket: 'ticket-1', keep: true });
  assert.match(json(r.state().action), /已保存官方 HTML：会话\.html/);
  assert.deepEqual(r.acts(), [], 'no conversation command is needed');
});
test('cancelling the save panel downloads nothing', async (t) => {
  const x = exporter({ exportChoose: null }), r = await rig(t, x).gui();
  await act(r, 'export');
  assert.deepEqual([x.log.map(([k]) => k), await waiting(r)], [['choose'], false]);
});
test('a session that changed while the place was picked, or a connection lost during the download, keeps nothing', async (t) => {
  const pick = later(), a = exporter({ exportChoose: () => pick.promise }), r = await rig(t, a).gui();
  await act(r, 'export');
  await r.newView(2, { session_id: 'session-b' });
  pick.resolve({ ticket: 'ticket-1', name: 'x.html' });
  await r.settle();
  assert.deepEqual(a.log.slice(1), [['finish', { ticket: 'ticket-1', keep: false }]]);
  const load = later(), b = exporter({ exportDownload: () => load.promise }), s = await rig(t, b).gui();
  await act(s, 'export');
  await s.drop();
  load.resolve(1234);
  await s.settle();
  assert.deepEqual(b.log.filter(([k]) => k === 'finish').map(([, args]) => args.keep), [false]);
  assert.doesNotMatch(json(s.state().action), /已保存/);
});
test('a failed download or save says the target is untouched', async (t) => {
  for (const [name, code] of [['exportDownload', 'http_failed'], ['exportFinish', 'save_failed']]) {
    const x = exporter({ [name]: ({ keep } = {}) => { if (keep !== false) throw new Error(code); return true; } }), r = await rig(t, x).gui();
    await act(r, 'export');
    assert.match(json(r.state().action), /原目标文件未替换/, name);
    if (name === 'exportDownload') assert.deepEqual(x.log.at(-1), ['finish', { ticket: 'ticket-1', keep: false }]);
    assert.equal(await waiting(r), false, name);
  }
});

/* ——— Menu and panels ——— */
const LABELS = ['历史会话', '开始新会话', '重命名会话', '从消息分叉', '克隆当前会话', '压缩上下文', '用量与额度', '导出会话', '切换到终端'];
const open = async (t, options) => (await chat(t, options)).open();
const POINT = 'p'.repeat(32);

test('the menu lists nine actions in order and greys out what cannot run now, with the reason', async (t) => {
  const u = await open(t);
  const labels = u.actions();
  assert.deepEqual(labels.map((x) => LABELS.find((l) => x.startsWith(l))), LABELS);
  assert.deepEqual(u.sent().filter((p) => p.command.type !== 'get_state'), [], 'opening it writes nothing');
  assert.ok(['会话', '上下文与用量', '显示'].every((g) => u.at(g)), 'three groups');
  await u.live(true);
  const compact = u.actions() && u.menuItem('压缩上下文');
  assert.ok(isOff(compact) && /停止/.test(text(compact)), text(compact));
  assert.ok(!isOff(u.menuItem('用量与额度')));
});
test('history lists the host\'s sessions; the current one cannot be chosen and the switch names only its id', async (t) => {
  const u = await open(t);
  await u.action('历史会话');
  assert.ok(u.says('只使用主机提供的会话身份，不接受文件路径。'));
  await u.respond(u.sent('list_sessions')[0], { data: { sessions: [
    { session_id: 'session-a', name: '现在这个', modified_ms: 1_800_000_000_000, current: true },
    { session_id: 'session-b', name: '', first_message: '首条<b>消息</b>', modified_ms: 1_700_000_000_000 },
    { session_id: 'session-c', modified_ms: 0 },
  ] } });
  const current = () => byClass(u.dialog('历史会话'), 'cv-current').map((pill) => text(pill.parent));
  assert.equal(current().length, 1);
  assert.match(current()[0], /现在这个/);
  assert.ok(u.says('3 个会话'));
  assert.ok(u.says('现在这个') && u.says('首条<b>消息</b>') && u.says('session-c'));
  assert.ok(isOff(u.button('切换会话')), 'nothing chosen yet');
  await u.click(u.at('首条<b>消息</b>'));
  await u.pressed('切换会话');
  assert.deepEqual(u.sent('resume_session').map((p) => p.command), [{ type: 'resume_session', sessionId: 'session-b', force: false }]);
  assert.ok(!u.button('完成'), 'not before the session is ready');
  await u.respond(u.sent('resume_session')[0], { data: { session_id: 'session-b' } });
  assert.ok(!u.button('完成'));
  assert.match(current()[0], /现在这个/);
  Object.assign(u.view, { view_id: 'view-2', source_epoch: 'src-2', session_id: 'session-b' });
  await u.windowReady();
  assert.ok(u.button('完成'));
  assert.equal(current().length, 1);
  assert.match(current()[0], /session-b/);
  assert.ok(byClass(u.dialog('历史会话'), 'cv-choice').every((n) => String(n.attrs['aria-pressed']) === 'false'));
  await u.pressed('完成');
  await u.action('历史会话');
  await u.respond(u.sent('list_sessions').at(-1), { data: { sessions: [{ session_id: 'session-a', current: true }, { session_id: 'session-b' }] } });
  assert.equal(current().length, 1);
  assert.match(current()[0], /session-b/, 'live SID beats the old flag');
});
test('a history with a missing or repeated id is refused as a whole; an empty one is fine', async (t) => {
  for (const sessions of [[{ session_id: 'x', name: '好的' }, { name: '缺标识' }], [{ session_id: 'x', name: '好的' }, { session_id: 'x', name: '重复' }]]) {
    const u = await open(t);
    await u.action('历史会话');
    await u.respond(u.sent('list_sessions')[0], { data: { sessions } });
    assert.ok(!u.says('好的'), json(sessions));
  }
  const u = await open(t);
  await u.action('历史会话');
  await u.respond(u.sent('list_sessions')[0], { data: { sessions: [] } });
  assert.ok(isOff(u.button('切换会话')) && !u.says('不完整'));
});
test('a fork starts before the chosen message and brings its text back as the draft', async (t) => {
  const u = await open(t);
  await u.action('从消息分叉');
  await u.respond(u.sent('fork_points')[0], { data: { session_id: 'session-a', points: [{ id: POINT, text: '原来的请求' }] } });
  await u.click(u.at('原来的请求'));
  await u.pressed('创建分叉');
  assert.deepEqual(u.sent('fork_session').map((p) => p.command), [{ type: 'fork_session', pointId: POINT, force: false }]);
  await u.respond(u.sent('fork_session')[0], { data: { session_id: 'session-f', draft: '原来的\n请求' } });
  Object.assign(u.view, { view_id: 'view-2', source_epoch: 'src-2', session_id: 'session-f' });
  await u.windowReady();
  assert.equal(u.shown(u.composer()), '原来的\n请求');
  await u.pressed('完成');
});
test('while the session works, or when the host says busy, a new session needs a second yes', async (t) => {
  const u = await open(t);
  await u.live(true);
  await u.action('开始新会话');
  await u.pressed('开始新会话');
  assert.deepEqual(u.sent('new_session'), []);
  await u.pressed('停止任务并继续');
  assert.deepEqual(u.sent('new_session').map((p) => p.command.force), [true]);
  const v = await open(t);
  await v.action('开始新会话');
  await v.pressed('开始新会话');
  await v.respond(v.sent('new_session')[0], { success: false, data: { busy: true }, error: '会话正忙' });
  assert.ok(v.says('会话正忙'));
  assert.equal(v.sent('new_session').length, 1, 'never forced by itself');
  await v.pressed('停止任务并继续');
  assert.deepEqual(v.sent('new_session').map((p) => p.command.force), [false, true]);
});
test('an answer that is cancelled or names the same session never reads as done', async (t) => {
  for (const data of [{ cancelled: true, session_id: 'session-b' }, { session_id: 'session-a' }]) {
    const u = await open(t);
    await u.action('开始新会话');
    await u.pressed('开始新会话');
    await u.respond(u.sent('new_session')[0], { data });
    assert.ok(!u.button('完成'), json(data));
    await u.click(u.at('关闭', u.dialog('新会话')));
    assert.ok(!u.dialog('新会话'), 'it can be closed');
  }
});
test('renaming happens in the header, trims the name and waits for the host', async (t) => {
  const u = await open(t);
  await u.action('重命名会话');
  const field = () => all(u.dom(), (n) => n.tag === 'input' && /会话甲|新名字/.test(u.shown(n)))[0];
  assert.ok(field() && u.says('Enter 保存 · Escape 取消'));
  await u.type('   ', field());
  const blank = all(u.dom(), (n) => n.tag === 'input' && u.shown(n) === '   ')[0];
  await u.hit('Enter', {}, blank);
  assert.deepEqual(u.sent('rename_session'), []);
  await u.type('  新名字 ', all(u.dom(), (n) => n.tag === 'input' && u.shown(n) === '   ')[0]);
  await u.hit('Enter', {}, field()); 
  assert.deepEqual(u.sent('rename_session').map((p) => p.command), [{ type: 'rename_session', name: '新名字' }]);
  assert.ok(field().props.disabled || field().props.readOnly, 'fixed while it waits');
  await u.respond(u.sent('rename_session')[0], { data: { session_id: 'session-a', sessionName: '主机定的名字' } });
  assert.ok(!field() && u.says('主机定的名字'));
});
test('compacting sends what to keep, up to 8192 bytes', async (t) => {
  const u = await open(t);
  await u.action('压缩上下文');
  const field = () => all(u.dialog('压缩'), (n) => n.tag === 'textarea')[0];
  await u.type('汉'.repeat(2731), field());
  if (!isOff(u.button('开始压缩'))) await u.pressed('开始压缩');
  assert.deepEqual(u.sent('compact'), []);
  await u.type('保留接口决定', field());
  await u.pressed('开始压缩');
  assert.deepEqual(u.sent('compact').map((p) => p.command), [{ type: 'compact', customInstructions: '保留接口决定' }]);
  u.key('Escape'); await u.settle();
  assert.ok(u.dialog('压缩'), 'cannot be closed while it waits');
});

test('history and fork clean 240/800 cuts including tooltips and accessible names; the refresh is a new choice', async (t) => {
  const u = await open(t);
  const source = '<skill name="review" location="/private/path">\nReferences are relative to /private/path\n' + 'x'.repeat(1200);
  const sessions = [
    { session_id: 'session-a', first_message: source.slice(0, 240) },
    { session_id: 'other', name: '明确\n 名称', first_message: source.slice(0, 240) },
  ];
  const check = (name) => {
    const choices = byClass(u.dialog(name), 'cv-choice');
    assert.ok(choices.some((n) => text(n).includes('/skill:review')));
    for (const n of choices) assert.doesNotMatch(text(n) + JSON.stringify(n.attrs), /private|References|<skill|pppppppp/);
  };
  await u.action('历史会话');
  assert.ok(u.says('正在读取列表') && isOff(u.button('刷新')));
  await u.respond(u.sent('list_sessions')[0], { data: { sessions } });
  check('历史会话');
  await u.click(u.at('明确 名称'));
  await u.live(true);
  await u.pressed('切换会话');
  assert.ok(u.button('停止任务并继续'));
  await u.pressed('刷新');
  assert.equal(u.sent('list_sessions').at(-1).command.cursor, '');
  assert.ok(!u.says('明确 名称') && !u.button('停止任务并继续'));
  await u.respond(u.sent('list_sessions').at(-1), { data: { sessions } });
  assert.ok(isOff(u.button('切换会话')));
  u.key('Escape'); await u.settle();
  await u.action('从消息分叉');
  await u.respond(u.sent('fork_points')[0], { data: { session_id: 'session-a', points: [{ id: POINT, text: source.slice(0, 800) }] } });
  check('从消息分叉');
  assert.ok(u.says('在此消息之前分叉 · 原文将恢复到草稿'));
});

test('picker and clone refusals appear above the modal and remain inline; busy is consent, not failure', async (t) => {
  const u = await open(t);
  await u.action('历史会话');
  await u.respond(u.sent('list_sessions')[0], { success: false, error: '没有会话目录' });
  assert.equal(u.toast(), '没有会话目录');
  assert.match(text(byClass(u.dialog('历史会话'), 'cv-picker')[0]), /没有会话目录/);
  await u.pressed('刷新');
  u.key('Escape'); await u.settle();
  assert.ok(!u.dialog('历史会话'));
  await u.action('克隆当前会话');
  assert.ok(u.says('当前会话「会话甲」'));
  assert.equal(byClass(u.dialog('克隆'), 'cv-panel-body').length, 0);
  await u.pressed('克隆会话');
  await u.respond(u.sent('clone_session')[0], { success: false, error: '正在运行', data: { busy: true } });
  assert.notEqual(u.toast(), '正在运行');
  await u.pressed('停止任务并继续');
  await u.respond(u.sent('clone_session').at(-1), { success: false, error: '会话尚未持久化' });
  assert.equal(u.toast(), '会话尚未持久化');
  assert.match(text(u.dialog('克隆')), /会话尚未持久化/);
  assert.ok(!u.button('完成'));
});
