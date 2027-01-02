import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, REF } from './conversation-fixture.js';

const token = (n) => String(n).padStart(32, 'z');
const ask = { history: 'list_sessions', fork: 'fork_points' };
const sessions = (...ids) => ({ sessions: ids.map((session_id) => ({ session_id })) });
const points = (...ids) => ({ session_id: 'session-a', points: ids.map((i) => ({ id: token(i), text: '请求 ' + i })) });
const page = (kind, i) => (kind === 'history' ? sessions('s' + i) : points(i));
async function read(t, kind = 'history') {
  const r = await rig(t).gui();
  r.before = r.subscribes().length;
  r.pages = () => r.commands(ask[kind]);
  r.last = () => r.pages().at(-1);
  r.more = (i) => r.respond(r.last(), { data: { ...page(kind, i), next_cursor: token(i) } });
  await r.do((c) => c.openAction(kind));
  assert.deepEqual(r.last().command, { type: ask[kind], cursor: '' });
  return r;
}
function stopped(r, reason) {
  const { choices, phase, status, canClose } = r.state().action;
  assert.deepEqual([choices, phase, canClose], [null, 'error', true]);
  assert.match(status, reason ?? /目录|列表|分页/);
  assert.doesNotMatch(status, /暂无/);
}

test('history publishes once after 40 × 30 ordered rows, then the last ID resumes without a cursor', async (t) => {
  const r = await read(t);
  const expected = [];
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(r.last().command, { type: 'list_sessions', cursor: i ? token(i) : '' });
    assert.equal(r.pages().length, i + 1);
    const ids = Array.from({ length: 30 }, (_, j) => '页' + i + '-' + j);
    expected.push(...ids);
    await r.respond(r.last(), { data: { ...sessions(...ids), ...(i < 39 ? { next_cursor: token(i + 1) } : {}) } });
    if (i === 39) break;
    const { phase, status, choices, canClose } = r.state().action;
    assert.deepEqual([phase, choices, canClose], ['loading', null, true]);
    assert.ok(status.includes('已读 ' + expected.length + ' 项'));
    await r.do((c) => { c.submitAction(expected[0]); c.reloadAction(); });
    assert.deepEqual(r.acts(), []);
  }
  assert.equal(new Set(r.pages().map((p) => p.id)).size, 40);
  assert.equal(r.subscribes().length, r.before);
  assert.deepEqual(r.state().action.choices.map((x) => x.id), expected);
  await r.do((c) => c.submitAction(expected.at(-1)));
  assert.deepEqual(r.acts().map((p) => p.command), [{ type: 'resume_session', sessionId: '页39-29', force: false }]);
});

test('fork accepts opaque tokens, including a first page point, and adopts only the exact receipt draft', async (t) => {
  const r = await read(t, 'fork');
  await r.more(1);
  assert.deepEqual(r.last().command, { type: 'fork_points', cursor: token(1) });
  await r.respond(r.last(), { data: points(2, 3) });
  assert.equal(r.subscribes().length, r.before);
  assert.deepEqual(r.state().action.choices.map((x) => x.id), [1, 2, 3].map(token));
  await r.do((c) => { c.setDraft('上一份'); c.submitAction(token(1)); });
  assert.deepEqual(r.acts().map((p) => p.command), [{ type: 'fork_session', pointId: token(1), force: false }]);
  const draft = '<skill name="x" location="/raw">\n原文\n</skill>\n\n 内容  ';
  await r.respond(r.acts()[0], { data: { session_id: 'forked', draft } });
  assert.equal(r.state().draft, '上一份');
  await r.newView(2, { session_id: 'forked' });
  assert.equal(r.state().draft, draft);
  await r.newView(3, { session_id: 'session-a' });
  assert.equal(r.state().draft, '上一份');
});

test('invalid page two discards all earlier choices; absence, not null or empty, terminates the read', async (t) => {
  for (const kind of ['history', 'fork']) {
    const bad = [
      {}, page(kind, 1), ...[null, '', 42, token(1), token(1) + '!'].map((next_cursor) => ({ ...page(kind, 2), next_cursor })),
      { ...(kind === 'history' ? sessions() : points()), next_cursor: token(2) },
      ...(kind === 'history' ? [sessions(''), sessions('界'.repeat(43)), sessions('x', 'x')]
        : [points(2, 2), { ...points(2), session_id: 'other' }, { ...points(), points: [{ id: token(2), text: 3 }] },
          { ...points(), points: [{ id: '界'.repeat(32), text: '' }] }]),
    ];
    for (const data of bad) {
      const r = await read(t, kind);
      await r.more(1);
      await r.respond(r.last(), { data });
      stopped(r);
      assert.equal(r.pages().length, 2);
    }
  }
});

test('a read is scoped to the reference, command, link, SID, view and source', async (t) => {
  for (const change of ['wrong view', 'wrong source', 'replaced', 'session', 'same id new source', 'epoch', 'disconnect']) {
    const r = await read(t);
    await r.more(1);
    await r.respond(r.last(), { data: sessions('bad'), ref: REF + 'other' });
    await r.respond(r.pages()[0], { data: sessions('duplicate') });
    assert.equal(r.state().action.phase, 'loading');
    if (change === 'replaced') await r.newView(2);
    if (change === 'same id new source') await r.newView(1, { source_epoch: 'unexpected' });
    if (change === 'epoch') r.conn.epoch++;
    if (change === 'session') await r.newView(2, { session_id: 'other' });
    if (change === 'disconnect') {
      await r.drop();
      stopped(r, /连接已断开/);
      await r.do((c) => c.reloadAction());
      await r.back();
      await r.newView(2);
    }
    const scope = change === 'wrong view' ? { view_id: 'x' } : change === 'wrong source' ? { source_epoch: 'x' } : {};
    await r.respond(r.last(), { data: sessions('bad'), ...scope });
    stopped(r, /目录|列表|连接|会话|视图/);
    assert.equal(r.pages().length, 2);
  }
});

test('each page gets 45 seconds and a failed page has no automatic retry; explicit refresh may reuse a token', async (t) => {
  const r = await read(t);
  await r.advance(44_000);
  await r.more(1);
  await r.advance(44_999);
  assert.equal(r.state().action.phase, 'loading');
  await r.advance(1);
  stopped(r, /超时/);
  await r.respond(r.last(), { data: sessions('late') });
  assert.equal(r.pages().length, 2);
  await r.do((c) => c.reloadAction());
  assert.equal(r.last().command.cursor, '');
  await r.more(1);
  await r.respond(r.last(), { success: false, error: '主机目录已更新' });
  stopped(r, /主机目录已更新/);
  await r.do((c) => c.reloadAction());
  await r.more(1);
  await r.respond(r.last(), { data: sessions('last') });
  assert.deepEqual(r.state().action.choices.map((x) => x.id), ['s1', 'last']);
});

test('cancel and reopen forget the accumulator, the late reply and a continuation not yet sent', async (t) => {
  const r = await read(t);
  await r.more(1);
  const late = r.last();
  await r.do((c) => { c.closeAction(); c.openAction('history'); });
  assert.equal(r.last().command.cursor, '');
  await r.respond(late, { data: sessions('late') });
  assert.equal(r.state().action.choices, null);
  r.c.frame('conversation_event', { ref: REF, event: { type: 'response', id: r.last().id, success: true, data: { ...sessions('ok'), next_cursor: token(2) } } });
  await r.do((c) => c.closeAction());
  assert.equal(r.pages().length, 3);
  assert.equal(r.state().action, null);
});

test('only a complete first reply from the original view survives legacy source retirement', async (t) => {
  for (const kind of ['history', 'fork']) {
    const r = await read(t, kind);
    await r.resync('source_changed');
    assert.equal(r.subscribes().length, r.before);
    await r.respond(r.last(), { data: page(kind, 1), view_id: 'view-1', source_epoch: 'src-1' });
    assert.equal(r.state().action.choices.length, 1);
    assert.equal(r.subscribes().length, r.before + 1);
    await r.newView(2);
    assert.equal(r.state().action.choices.length, 1);
    assert.equal(r.pages().length, 1);
  }
});

test('retirement waits for the in-flight answer, cancellation or timeout; it recovers once and never turns a page', async (t) => {
  for (const end of ['first-more', 'last', 'more', 'refused', 'cancel', 'timeout']) {
    const r = await read(t);
    if (end !== 'first-more') await r.more(1);
    const count = r.pages().length;
    await r.resync('source_changed');
    assert.equal(r.subscribes().length, r.before);
    if (end === 'refused') await r.respond(r.last(), { success: false, error: '目录已更新' });
    else if (end === 'cancel') await r.do((c) => c.closeAction());
    else if (end === 'timeout') await r.advance(45_000);
    else if (end === 'last') await r.respond(r.last(), { data: sessions('last') });
    else await r.more(2);
    if (end !== 'cancel') stopped(r, end === 'refused' ? /目录已更新/ : /目录|列表|超时/);
    assert.equal(r.subscribes().length, r.before + 1);
    await r.newView(2);
    assert.equal(r.pages().length, count);
    if (end !== 'cancel') {
      await r.do((c) => c.reloadAction());
      assert.equal(r.pages().length, count + 1);
      assert.equal(r.last().command.cursor, '');
    }
  }
});
