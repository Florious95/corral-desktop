// Session usage. Contract: shared:usage/metrics, win:diff/usage/board.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, BASIC } from './conversation-fixture.js';
import { chat, text } from './conversation-app-fixture.js';

const TOKENS = { input: 1234567, output: 2000, cacheRead: 30, cacheWrite: 4, total: 1236601 };
const stats = (over = {}) => ({ tokens: TOKENS, cost: 1.5, contextUsage: { tokens: 90000, contextWindow: 200000, percent: 45 }, ...over });
const ask = (r) => r.commands('get_session_stats').at(-1);

test('usage is asked for once and shown exactly as the session reports it', async (t) => {
  for (const caps of [undefined, BASIC]) {
    const r = await rig(t, caps && { caps }).gui({ running: true });
    assert.equal(r.state().usage, null);
    const rows = r.state().rows;
    await r.do((c) => { c.openUsage(); c.openUsage(); c.refreshUsage(); });
    assert.deepEqual([r.commands('get_session_stats').map((p) => p.command), r.state().usage.phase], [[{ type: 'get_session_stats' }], 'loading']);
    await r.respond({ ...ask(r), id: 'someone-else' }, { data: stats() });
    assert.equal(r.state().usage.phase, 'loading');
    await r.respond(ask(r), { data: stats() });
    const { phase, data, error, updatedAt } = r.state().usage;
    assert.deepEqual([phase, data, error], ['ready', { ...TOKENS, cost: 1.5, context: { tokens: 90000, window: 200000, percent: 45 } }, null]);
    assert.equal(Number(updatedAt), r.clock.now());
    assert.deepEqual([r.state().rows, r.state().mode], [rows, 'gui']);
    await r.do((c) => c.refreshUsage());
    assert.equal(r.commands('get_session_stats').length, 2);
  }
});
test('zero is a value; a missing context is unknown, not zero', async (t) => {
  const r = await rig(t).gui();
  await r.do((c) => c.openUsage());
  await r.respond(ask(r), { data: stats({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0, contextUsage: { tokens: 0, contextWindow: 200000, percent: 0 } }) });
  assert.deepEqual(r.state().usage.data, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, context: { tokens: 0, window: 200000, percent: 0 } });
  await r.do((c) => c.refreshUsage());
  await r.respond(ask(r), { data: stats({ contextUsage: undefined }) });
  assert.deepEqual([r.state().usage.phase, r.state().usage.data.context], ['ready', null]);
  await r.do((c) => c.refreshUsage());
  await r.respond(ask(r), { data: stats({ contextUsage: { tokens: null, contextWindow: 200000, percent: null } }) });
  assert.equal(r.state().usage.phase, 'ready');
  assert.equal(r.state().usage.data.context?.tokens ?? null, null);
});
test('incomplete, negative, refused, unwritable or unanswered usage is a failure, never an estimate', async (t) => {
  const bad = [stats({ tokens: { ...TOKENS, cacheWrite: undefined } }), stats({ tokens: { ...TOKENS, input: -1 } }), stats({ tokens: undefined }), stats({ cost: -0.1 }), stats({ cost: undefined }), stats({ cost: '1.5' }), null];
  for (const answer of [...bad.map((data) => ({ data })), { success: false, error: '不支持' }]) {
    const r = await rig(t).gui();
    await r.do((c) => c.openUsage());
    await r.respond(ask(r), answer);
    assert.deepEqual([r.state().usage.phase, Boolean(r.state().usage.error), r.state().usage.data], ['failed', true, null], JSON.stringify(answer));
  }
  const slow = await rig(t).gui();
  await slow.do((c) => c.openUsage());
  await slow.advance(15_100);
  assert.equal(slow.state().usage.phase, 'failed');
  await slow.respond(ask(slow), { data: stats() });
  assert.equal(slow.state().usage.phase, 'failed', 'a late answer is not adopted');
  const mute = await rig(t).gui();
  mute.writable = false;
  await mute.do((c) => c.openUsage());
  assert.equal(mute.state().usage.phase, 'failed');
});
test('a new connection, view or mode makes the panel unavailable; closing it drops the answer', async (t) => {
  for (const change of [(r) => r.drop(), (r) => r.resync('source_changed'), (r) => r.newView(2)]) {
    const r = await rig(t).gui();
    await r.do((c) => c.openUsage());
    const old = ask(r);
    await change(r);
    assert.equal(r.state().usage.phase, 'unavailable', String(change));
    await r.respond(old, { data: stats() });
    assert.equal(r.state().usage.phase, 'unavailable', String(change));
  }
  const r = await rig(t).gui();
  await r.do((c) => { c.openUsage(); c.closeUsage(); });
  await r.respond(ask(r), { data: stats() });
  assert.equal(r.state().usage, null);
});
test('from the terminal there is no usage', async (t) => {
  const r = await rig(t).boot();
  await r.ready('rpc');
  await r.do((c) => c.openUsage());
  assert.deepEqual([r.state().usage, r.commands('get_session_stats')], [null, []]);
});
test('the panel groups thousands, keeps zeros, shows more than full as it is, and never mixes unknown with zero', async (t) => {
  const u = await (await chat(t)).open();
  await u.action('用量与额度');
  const panel = () => u.dialog('累计 TOKEN');
  const says = (...parts) => { const s = text(panel()); for (const p of parts) assert.ok(s.includes(p), `${p} in ${s}`); };
  says('正在读取当前会话的原生统计…', '记录费用 · USD', '账户额度 · 未提供', '会话用量不等于套餐剩余额度；费用为模型记录值，并非最终账单。');
  const answer = (over) => u.respond(u.sent('get_session_stats').at(-1), { data: stats(over) });
  await answer({ contextUsage: { tokens: 225000, contextWindow: 200000, percent: 112.5 } });
  says('1,236,601', '1,234,567', '$1.5000', '输入', '输出', '缓存读取', '缓存写入', '上下文水位', '112.5%', '会话累计快照 · 更新于');
  await u.pressed('刷新');
  await answer({ cost: 0, contextUsage: { tokens: 0, contextWindow: 200000, percent: 0 } });
  says('$0.0000', '0.0%');
  await u.pressed('刷新');
  await answer({ contextUsage: undefined });
  says('未知', '当前来源未提供上下文水位');
  await u.pressed('刷新');
  await u.respond(u.sent('get_session_stats').at(-1), { success: false, error: 'x' });
  says('—');
  assert.ok(!text(panel()).includes('1,236,601'));
  assert.equal(u.sent('get_session_stats').length, 4);
  await u.click(u.at('关闭', panel()));
  assert.ok(!panel());
});
