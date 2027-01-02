// Which view a pane shows and how a conversation follows its host. Contract: shared:conversation/{mode,window,stream}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, item, texts, REF, ROUTE, TOKEN, BASIC } from './conversation-fixture.js';

const windowed = { ref: REF, history_mode: 'windowed' };
const fail = (code) => () => { throw new Error(code); };

/* ——— Which view ——— */
test('without the host capability, or for a session that cannot converse, nothing is ever written', async (t) => {
  for (const options of [{ caps: [] }, { eligible: false }]) {
    const r = rig(t, options);
    r.c.sessionState({ activity: 'idle', eligible: options.eligible ?? true, name: '甲' });
    r.c.start(); r.c.connected();
    await r.settle();
    r.c.requestMode('gui'); r.c.setDraft('x'); r.c.submit(); r.c.openUsage(); r.c.openModels();
    await r.advance(60_000);
    assert.deepEqual([r.sent, r.asked, r.state().mode], [[], [], 'terminal'], JSON.stringify(options));
  }
});
test('a pane first asks the worker which mode it is in, and stays on the terminal whatever the answer', async (t) => {
  const r = await rig(t).boot();
  assert.deepEqual(r.sent, [['conversation_subscribe', { ref: REF }]]);
  await r.ready('rpc');
  await r.workerMode('tui');
  await r.workerMode('rpc');
  assert.deepEqual([r.state().mode, r.commands('switch_mode'), r.asked, r.subscribes().filter((p) => p.history_mode)], ['terminal', [], [], []]);
});
test('choosing the conversation when the worker is ready for it only changes the view', async (t) => {
  const r = await rig(t).boot();
  await r.ready('');
  await r.do((c) => c.requestMode('gui'));
  assert.deepEqual([r.subscribes().at(-1), r.commands('switch_mode')], [windowed, []], 'an empty mode counts as rpc');
  await r.windowReady();
  assert.deepEqual([r.state().mode, r.state().phase, texts(r.state().rows)], ['gui', 'ready', ['第一行']]);
});
test('from a Pi terminal the switch is asked for once and the terminal stays until the worker confirms', async (t) => {
  const r = await rig(t).boot();
  await r.ready('tui');
  await r.do((c) => { c.requestMode('gui'); c.requestMode('gui'); });
  assert.deepEqual(r.commands('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'rpc', force: false }]);
  assert.deepEqual([r.state().mode, r.state().pendingMode], ['terminal', 'gui']);
  await r.workerMode('rpc');
  assert.deepEqual(r.subscribes().at(-1), windowed);
  await r.windowReady();
  assert.deepEqual([r.state().mode, r.state().pendingMode, r.commands('switch_mode').length], ['gui', null, 1]);
});
test('back to the terminal: only the worker saying tui counts, not the control channel still saying rpc', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => c.requestMode('terminal'));
  assert.deepEqual(r.commands('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'tui', force: false }]);
  assert.deepEqual([r.state().mode, r.state().pendingMode], ['gui', 'terminal']);
  await r.resync('source_changed');
  assert.deepEqual(r.subscribes().at(-1), { ref: REF });
  await r.ready('rpc');
  assert.deepEqual([r.state().mode, r.state().pendingMode], ['gui', 'terminal']);
  await r.workerMode('tui');
  assert.deepEqual([r.state().mode, r.state().pendingMode, r.commands('switch_mode').length], ['terminal', null, 1]);
});
test('while the session works, consent comes first and nothing but the user answers it', async (t) => {
  for (const mode of ['rpc', 'tui']) {
    const r = await rig(t, { activity: 'working' }).boot();
    await r.ready(mode);
    const before = r.sent.length;
    await r.do((c) => { c.requestMode('gui'); c.requestMode('gui'); });
    await r.activity('idle');
    await r.activity('working');
    await r.workerMode('rpc');
    assert.ok(r.state().consent, mode);
    assert.deepEqual([r.sent.length, r.state().mode], [before, 'terminal'], mode);
    await r.do((c) => c.confirmMode(false));
    assert.deepEqual([r.sent.length, r.state().consent, r.state().pendingMode, r.state().mode], [before, null, null, 'terminal'], mode);
  }
});
test('after consent an rpc worker is only shown, a Pi terminal is switched by force', async (t) => {
  const shown = await rig(t, { activity: 'working' }).boot();
  await shown.ready('rpc', { running: true });
  await shown.do((c) => c.requestMode('gui'));
  await shown.do((c) => c.confirmMode(true));
  assert.deepEqual([shown.commands('switch_mode'), shown.subscribes().at(-1)], [[], windowed]);
  const forced = await rig(t, { activity: 'working' }).boot();
  await forced.ready('tui');
  await forced.do((c) => c.requestMode('gui'));
  await forced.do((c) => { c.confirmMode(true); c.confirmMode(true); });
  assert.deepEqual(forced.commands('switch_mode').map((p) => p.command), [{ type: 'switch_mode', mode: 'rpc', force: true }]);
});
test('a host that is busy turns the switch into a question; yes sends it once more by force', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => c.requestMode('terminal'));
  await r.respond(r.commands('switch_mode')[0], { success: false, data: { busy: true }, error: 'busy' });
  assert.ok(r.state().consent);
  assert.equal(r.commands('switch_mode').length, 1);
  await r.do((c) => c.confirmMode(true));
  assert.deepEqual(r.commands('switch_mode').map((p) => p.command.force), [false, true]);
  assert.notEqual(r.commands('switch_mode')[0].id, r.commands('switch_mode')[1].id);
});
test('a refused switch says why and leaves the pane as it was', async (t) => {
  const r = await rig(t).boot();
  await r.ready('tui');
  await r.do((c) => c.requestMode('gui'));
  await r.respond(r.commands('switch_mode')[0], { success: false, error: '扩展正在安装' });
  assert.match(JSON.stringify(r.state().notice), /扩展正在安装/);
  assert.deepEqual([r.state().mode, r.state().pendingMode], ['terminal', null]);
});
test('a switch without an answer is not sent again; the worker is asked for its mode instead', async (t) => {
  const r = await rig(t).boot();
  await r.ready('tui');
  await r.do((c) => c.requestMode('gui'));
  const before = r.subscribes().length;
  await r.advance(46_000);
  assert.deepEqual([r.commands('switch_mode').length, r.subscribes().length, r.subscribes().at(-1)], [1, before + 1, { ref: REF }]);
  await r.ready('tui');
  assert.deepEqual([r.state().mode, r.state().pendingMode, r.commands('switch_mode').length], ['terminal', null, 1]);
});
test('another client changing the worker takes this pane back to the terminal, never into the conversation', async (t) => {
  const r = await rig(t).gui();
  await r.workerMode('tui');
  assert.equal(r.state().mode, 'terminal');
  await r.workerMode('rpc');
  assert.deepEqual([r.state().mode, r.commands('switch_mode')], ['terminal', []]);
});
test('no switch while text is being composed or a message, stop or session action waits', async (t) => {
  for (const [what, block] of Object.entries({
    composing: (c) => c.setComposing(true),
    sending: (c) => { c.setDraft('x'); c.submit(); },
    stopping: (c) => c.stop(),
    action: (c) => { c.openAction('clone'); c.submitAction({}); },
  })) {
    const r = await rig(t).gui({ running: what === 'stopping' });
    await r.do(block);
    await r.do((c) => c.requestMode('terminal'));
    assert.deepEqual([r.commands('switch_mode'), r.state().mode, r.state().pendingMode], [[], 'gui', null], what);
    assert.ok(r.state().notice, `${what}: the user is told why`);
  }
});
test('a conversation that cannot be opened asks the worker, and falls back to the terminal when that is refused too', async (t) => {
  for (const reason of ['unavailable', 'exited']) {
    const r = await rig(t).gui();
    await r.frame('conversation_closed', { reason });
    assert.deepEqual(r.subscribes().at(-1), { ref: REF }, reason);
    await r.frame('conversation_closed', { reason });
    assert.deepEqual([r.state().phase, r.state().mode], ['unavailable', 'terminal'], reason);
    const n = r.sent.length;
    await r.advance(120_000);
    assert.equal(r.sent.length, n, 'and is not tried again');
  }
});
test('a lost control channel is opened again, at most three times a minute', async (t) => {
  const r = await rig(t).boot();
  await r.ready('rpc');
  for (let i = 1; i <= 3; i++) {
    await r.frame('conversation_closed', { reason: 'lost' });
    assert.equal(r.subscribes().length, i, 'not at once');
    await r.advance(2_000);
    assert.equal(r.subscribes().length, i + 1);
  }
  await r.frame('conversation_closed', { reason: 'lost' });
  await r.advance(20_000);
  assert.equal(r.subscribes().length, 4);
});
test('closing the pane leaves the conversation and stops every timer', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => { c.setDraft('x'); c.submit(); c.openUsage(); });
  await r.do((c) => c.dispose());
  assert.deepEqual(r.of('conversation_unsubscribe'), [{ ref: REF }]);
  assert.equal(r.pending(), 0);
  const n = r.sent.length;
  await r.live(10, 11, false);
  await r.advance(200_000);
  assert.deepEqual([r.sent.length, r.pending()], [n, 0]);
});
test('a snapshot is the same object until something changes, and an old one never changes', async (t) => {
  const r = await rig(t).gui();
  const a = r.state(), copy = JSON.stringify(a), n = r.changes;
  assert.equal(r.state(), a);
  await r.do((c) => { c.setDraft(''); c.setComposing(false); });
  await r.frame('conversation_update', { view_id: 'other', source_epoch: 'other', base_seq: 1, commit_seq: 2, upserts: [], removes: [] });
  assert.equal(r.state(), a, 'nothing changed');
  await r.do((c) => c.setDraft('新'));
  await r.update(10, 11, { upserts: [item('b', 'k2')] });
  assert.notEqual(r.state(), a);
  assert.equal(JSON.stringify(a), copy);
  assert.ok(r.changes > n, 'and the change is reported');
});

/* ——— Windowed history and live updates ——— */
test('the first page is asked for with the live route, the token and exactly the agreed fields', async (t) => {
  const r = await rig(t).gui();
  assert.equal(r.asked.length, 1);
  const { route, token, q } = r.asked[0];
  assert.deepEqual([route, token], [ROUTE, TOKEN]);
  assert.deepEqual({ ...q, request_id: 'any' }, { ref: REF, view_id: 'view-1', request_id: 'any', op: 'initial', cursor: 'window-1' });
  assert.ok(q.request_id.length > 0 && q.request_id.length <= 64);
  assert.deepEqual([r.state().session.id, r.state().session.name], ['session-a', '会话甲']);
});
test('updates before the first page count for the run state but are not acknowledged; then only the newest is', async (t) => {
  const r = rig(t);
  let open;
  r.answer = () => new Promise((resolve) => { open = () => resolve(r.pageOf(r.page)); });
  await r.boot();
  await r.ready();
  await r.do((c) => c.requestMode('gui'));
  await r.windowReady();
  await r.live(10, 11, true, 2);
  await r.update(11, 12, { upserts: [item('b', 'k2', '第二行')] });
  assert.deepEqual([r.state().phase, r.state().running, r.state().queued, r.of('conversation_applied')], ['loading', true, 2, []]);
  open();
  await r.settle();
  assert.deepEqual([r.state().phase, texts(r.state().rows)], ['ready', ['第一行', '第二行']]);
  assert.deepEqual(r.of('conversation_applied'), [{ ref: REF, view_id: 'view-1', source_epoch: 'src-1', commit_seq: 12 }]);
});
test('commits that arrive together are acknowledged once, with the last number', async (t) => {
  const r = await rig(t).gui();
  const u = (base, commit) => r.c.frame('conversation_update', { ref: REF, view_id: 'view-1', source_epoch: 'src-1', base_seq: base, commit_seq: commit, upserts: [], removes: [] });
  u(10, 11); u(11, 12); u(12, 15);
  await r.settle();
  assert.deepEqual(r.of('conversation_applied').map((p) => p.commit_seq), [15]);
});
test('a gap keeps the rows on screen and opens a new window; the late old one is not mixed in', async (t) => {
  const r = await rig(t).gui();
  await r.update(12, 13, { upserts: [item('z', 'k9', '乱序')] });
  assert.deepEqual([r.state().phase, texts(r.state().rows), r.of('conversation_applied')], ['reconnecting', ['第一行'], []]);
  await r.advance(1_000);
  assert.deepEqual(r.subscribes().slice(-2), [windowed, windowed]);
  let open;
  r.answer = () => new Promise((resolve) => { open = resolve; });
  await r.newView(2);
  assert.deepEqual(texts(r.state().rows), ['第一行'], 'still readable while it loads');
  await r.update(10, 11, { view_id: 'view-1', source_epoch: 'src-1', upserts: [item('z', 'k9', '旧视图')] });
  open(r.pageOf([item('a', 'k1', '新的一行')]));
  await r.settle();
  assert.deepEqual([r.state().phase, texts(r.state().rows)], ['ready', ['新的一行']]);
});
test('recovery is tried three times a minute, then waits for the user', async (t) => {
  const r = await rig(t).gui();
  for (let n = 2; n <= 4; n++) { await r.resync('gap'); await r.advance(1_000); await r.newView(n); }
  assert.equal(r.subscribes().filter((p) => p.history_mode).length, 4);
  await r.resync('credit_exhausted');
  await r.advance(5_000);
  assert.deepEqual([r.state().phase, r.state().error, r.subscribes().filter((p) => p.history_mode).length], ['failed', 'credit_exhausted', 4]);
  assert.deepEqual(texts(r.state().rows), ['第一行']);
  await r.do((c) => c.retry());
  await r.advance(1_000);
  assert.equal(r.subscribes().filter((p) => p.history_mode).length, 5);
});
test('a first page the host cannot give now fails here only; retry reads it again without a new subscription, and sending works', async (t) => {
  for (const code of ['busy', 'deadline', 'network', 'too_large']) {
    const r = rig(t);
    r.answer = fail(code);
    await r.boot(); await r.ready(); await r.do((c) => c.requestMode('gui')); await r.windowReady();
    assert.deepEqual([r.state().phase, r.state().error, r.state().mode], ['failed', code, 'gui']);
    await r.do((c) => { c.setDraft('照样能发'); c.submit(); });
    assert.equal(r.commands('prompt').length, 1, code);
    const n = r.subscribes().length;
    r.answer = () => r.pageOf(r.page);
    await r.do((c) => c.retry());
    assert.deepEqual([r.state().phase, r.state().error, r.subscribes().length, r.asked.length], ['ready', null, n, 2], code);
  }
});
test('an expired or replaced view is built again, also when the answer belongs to another request', async (t) => {
  for (const answer of [fail('stale_view'), fail('source_unavailable'), fail('cursor_expired'), null]) {
    const r = rig(t);
    r.answer = answer ?? (() => r.pageOf(r.page, { request_id: 'someone-else' }));
    await r.boot(); await r.ready(); await r.do((c) => c.requestMode('gui')); await r.windowReady();
    assert.deepEqual(r.state().rows, []);
    await r.advance(1_000);
    assert.equal(r.subscribes().filter((p) => p.history_mode).length, 2);
  }
});
test('a ready without its view leaves the pane alone and does not throw', async (t) => {
  for (const field of ['view_id', 'source_epoch', 'snapshot_seq', 'window_token', 'history_support']) {
    const r = await rig(t).boot();
    await r.ready();
    await r.do((c) => c.requestMode('gui'));
    await r.windowReady({ [field]: undefined });
    assert.deepEqual([r.asked, r.state().rows], [[], []], field);
  }
});
test('older pages are read one at a time by their cursor, and a failure stays at the top', async (t) => {
  const r = rig(t);
  r.answer = (q) => (q.op === 'initial' ? r.pageOf([item('m', 'k5')], { has_more_before: true, before_cursor: 'c1' }) : r.pageOf([item('a', 'k1')]));
  await r.gui();
  const { answer } = r;
  r.answer = fail('busy');
  await r.do((c) => { c.loadOlder(); c.loadOlder(); });
  assert.equal(r.asked.length, 2);
  assert.deepEqual({ ...r.asked[1].q, request_id: '' }, { ref: REF, view_id: 'view-1', request_id: '', op: 'before', cursor: 'c1' });
  assert.deepEqual([r.state().phase, texts(r.state().rows)], ['ready', ['m']]);
  r.answer = answer;
  await r.do((c) => c.loadOlder());
  assert.deepEqual(texts(r.state().rows), ['a', 'm']);
  await r.do((c) => c.loadOlder());
  assert.equal(r.asked.length, 3, 'nothing older is left');
});
test('a long body is read in parts for the revision on screen', async (t) => {
  const r = rig(t);
  const deferred = (revision, summary) => item('d', 'k1', summary, { revision, body_state: 'deferred', body_ref: `body-${revision}` });
  const parts = { 'window-1': { body: '前半', body_cursor: 'next' }, next: { body: '后半', body_complete: true } };
  r.answer = (q) => (q.op === 'body' ? r.pageOf([], { body_ref: q.body_ref, ...parts[q.cursor] }) : r.pageOf([deferred(1, '开头…')]));
  await r.gui();
  assert.deepEqual([r.state().rows[0].deferred, texts(r.state().rows)], [true, ['开头…']]);
  await r.do((c) => { c.loadBody('d'); c.loadBody('d'); });
  assert.deepEqual(r.asked.slice(1).map(({ q }) => ({ ...q, request_id: '' })), ['window-1', 'next'].map((cursor) => ({ ref: REF, view_id: 'view-1', request_id: '', op: 'body', cursor, body_ref: 'body-1' })));
  assert.deepEqual([texts(r.state().rows), r.state().rows[0].deferred], [['前半后半'], false]);
});
test('a lost connection keeps the rows, writes nothing, and the new one opens the conversation again', async (t) => {
  const r = await rig(t).gui();
  await r.drop();
  const n = r.sent.length;
  await r.advance(30_000);
  assert.deepEqual([r.state().phase, texts(r.state().rows), r.sent.length], ['reconnecting', ['第一行'], n]);
  await r.back();
  assert.ok(r.subscribes().length > 2);
  await r.newView(2);
  assert.deepEqual([r.state().phase, r.state().mode, texts(r.state().rows), r.commands('switch_mode')], ['ready', 'gui', ['第一行'], []]);
});
test('a switch interrupted by a new connection ends unconfirmed; what the worker says is shown', async (t) => {
  const r = await rig(t).boot();
  await r.ready('tui');
  await r.do((c) => c.requestMode('gui'));
  await r.drop(); await r.back();
  await r.ready('tui');
  assert.deepEqual([r.state().mode, r.state().pendingMode, r.commands('switch_mode').length], ['terminal', null, 1]);
});

/* ——— Hosts that only stream records ——— */
test('a host without windows is one stream: no history request, no second subscription, and its answer is the confirmation', async (t) => {
  const r = await rig(t, { caps: BASIC }).boot();
  await r.ready('rpc');
  await r.event({ type: 'message_start', message: { role: 'user', content: '你好', timestamp: 1 } }, { seq: 1 });
  await r.do((c) => c.requestMode('gui'));
  assert.deepEqual([r.state().mode, texts(r.state().rows), r.subscribes(), r.asked], ['gui', ['你好'], [{ ref: REF }], []]);
  await r.do((c) => c.requestMode('terminal'));
  await r.respond(r.commands('switch_mode')[0], { data: { mode: 'tui' } });
  assert.deepEqual([r.state().mode, r.subscribes().length], ['terminal', 1]);
});
test('a lost record stream resumes after the last record; meanwhile nothing can be sent', async (t) => {
  const r = await rig(t, { caps: BASIC }).gui();
  await r.event({ type: 'message_start', message: { role: 'user', content: '你好', timestamp: 1 } }, { seq: 7 });
  await r.frame('conversation_closed', { reason: 'lost' });
  await r.do((c) => { c.setDraft('x'); c.submit(); });
  assert.deepEqual([r.commands('prompt'), texts(r.state().rows)], [[], ['你好']]);
  await r.advance(2_000);
  assert.deepEqual(r.subscribes().at(-1), { ref: REF, stream: 'stream-1', after_seq: 7 });
  await r.ready('rpc', { reset: false });
  await r.do((c) => c.submit());
  assert.equal(r.commands('prompt').length, 1);
});

test('a 1024-byte skill cut stays name-only through failed, retried and delayed multi-chunk reads', async (t) => {
  const r = rig(t);
  const raw = '<skill name="review" location="/private">\nReferences are relative to /private\n' + 'x'.repeat(1200) + '\n</skill>\n\n请求';
  const summary = raw.slice(0, 1024);
  let complete;
  r.page = [item('s', 'k1', summary, { kind: 'user', body_state: 'deferred', body_ref: 'b' })];
  const check = () => {
    assert.equal(r.state().rows[0].text, '/skill:review');
    assert.doesNotMatch(JSON.stringify(r.state().rows), /private|References|请求/);
  };
  await r.gui();
  check();
  r.answer = () => { throw new Error('busy'); };
  await r.do((c) => c.loadBody('s'));
  check();
  assert.equal(r.state().bodies.s, 'busy');
  r.answer = (q) => q.cursor === 'window-1' ? r.pageOf([], { body: raw.slice(0, -2), body_cursor: 'next' })
    : new Promise((resolve) => { complete = () => resolve(r.pageOf([], { body: '请求', body_complete: true })); });
  await r.do((c) => c.loadBody('s'));
  check();
  assert.equal(r.state().bodies.s, 'loading');
  complete();
  await r.settle();
  assert.equal(r.state().rows[0].text, '/skill:review\n\n请求');
  assert.equal(r.state().rows[0].skill.request, '请求');
});
