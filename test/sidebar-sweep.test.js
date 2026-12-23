// 扫选的纯函数见证（契约：shared:sidebar/sweep 的 Windows 端纯函数模块）。
// 每个用例各自导入模块：模块未落地时逐条报红，而不是整份文件一次性失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mount,elements,event } from './stage1-v2-component-fixture.js';
import { fixture,leaf,tab,setup,fillRef } from './stage1-app-fixture.js';
import { R,S,uid,rows,catalog } from './stage1-v2-wire-fixture.js';

const load = () => import('../src/components/sidebar/sweep.js');
const KEYS = Object.freeze(['a', 'b', 'c', 'd', 'e', 'f', 'g']);

test('the pick limit for a sidebar sweep is exactly five sessions', async () => {
  const { PICK_LIMIT } = await load();
  assert.equal(PICK_LIMIT, 5);
});

test('sweeping downward picks the contiguous rows from the pressed row to the current row in list order', async () => {
  const { sweepPicks } = await load();
  assert.deepEqual(sweepPicks(KEYS, 1, 3), ['b', 'c', 'd']);
  assert.deepEqual(sweepPicks(KEYS, 0, 1), ['a', 'b']);
});

test('sweeping upward picks the same contiguous range and still returns it in list order', async () => {
  const { sweepPicks } = await load();
  assert.deepEqual(sweepPicks(KEYS, 4, 2), ['c', 'd', 'e']);
  assert.deepEqual(sweepPicks(KEYS, 1, 0), ['a', 'b']);
});

test('a downward sweep longer than five rows keeps only the five rows starting at the pressed row', async () => {
  const { sweepPicks } = await load();
  assert.deepEqual(sweepPicks(KEYS, 1, 6), ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(sweepPicks(KEYS, 0, 6), ['a', 'b', 'c', 'd', 'e']);
});

test('an upward sweep longer than five rows keeps only the five rows ending at the pressed row', async () => {
  const { sweepPicks } = await load();
  assert.deepEqual(sweepPicks(KEYS, 6, 0), ['c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(sweepPicks(KEYS, 5, 0), ['b', 'c', 'd', 'e', 'f']);
});

test('a sweep whose current row is still the pressed row picks only that row', async () => {
  const { sweepPicks } = await load();
  assert.deepEqual(sweepPicks(KEYS, 3, 3), ['d']);
});

test('a sweep of exactly five rows in either direction keeps all five rows', async () => {
  const { sweepPicks } = await load();
  assert.deepEqual(sweepPicks(KEYS, 2, 6), ['c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(sweepPicks(KEYS, 4, 0), ['a', 'b', 'c', 'd', 'e']);
});

test('sweeping reads the displayed key list without changing it', async () => {
  const { sweepPicks } = await load();
  const keys = Object.freeze([...KEYS]);
  sweepPicks(keys, 6, 0);
  sweepPicks(keys, 0, 6);
  assert.deepEqual(keys, KEYS);
});

test('clicking an unpicked session while fewer than five are picked appends it at the end', async () => {
  const { togglePick } = await load();
  const picks = Object.freeze(['a', 'c']);
  assert.deepEqual(togglePick(picks, 'b'), ['a', 'c', 'b']);
  assert.deepEqual(picks, ['a', 'c']);
});

test('clicking a picked session removes only that session and keeps the order of the others', async () => {
  const { togglePick } = await load();
  const picks = Object.freeze(['d', 'a', 'c']);
  assert.deepEqual(togglePick(picks, 'a'), ['d', 'c']);
  assert.deepEqual(togglePick(Object.freeze(['a']), 'a'), []);
  assert.deepEqual(picks, ['d', 'a', 'c']);
});

test('clicking a sixth session while five are picked returns the very same picks array unchanged', async () => {
  const { togglePick } = await load();
  const five = Object.freeze(['a', 'b', 'c', 'd', 'e']);
  const result = togglePick(five, 'f');
  assert.equal(result, five);
  assert.deepEqual(result, ['a', 'b', 'c', 'd', 'e']);
});

test('clicking a picked session still removes it when five are picked', async () => {
  const { togglePick } = await load();
  const five = Object.freeze(['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(togglePick(five, 'c'), ['a', 'b', 'd', 'e']);
});

test('pruning keeps only the picks still shown in the list and preserves the order of the picks', async () => {
  const { prunePicks } = await load();
  const picks = Object.freeze(['e', 'a', 'x', 'c']);
  assert.deepEqual(prunePicks(picks, KEYS), ['e', 'a', 'c']);
  assert.deepEqual(picks, ['e', 'a', 'x', 'c']);
});

test('pruning against an empty list clears every pick and an untouched selection survives intact', async () => {
  const { prunePicks } = await load();
  assert.deepEqual(prunePicks(Object.freeze(['a', 'b']), Object.freeze([])), []);
  assert.deepEqual(prunePicks(Object.freeze(['b', 'a']), KEYS), ['b', 'a']);
});

test('while sessions are picked, double-clicking another row adds it once and opens nothing', async (t) => {
  const f = await fixture(t, { layout: setup([tab('one', leaf(uid('A')))]) });
  f.auth('A', [catalog(rows([R, S]))]);
  await f.catalogVisible(uid('A', S));
  const row = (key) => {
    const list = elements(mount(f.Sidebar, f.side()).run(), (x) => x.type === f.AgentsList)[0];
    const item = elements(mount(list.type, list.props, fillRef).run(), (x) => x.props.agent?.key === key)[0];
    return elements(item.type(item.props), (x) => x.props['data-agent-key'] === key)[0].props;
  };
  f.side().onPicksChange([uid('A')]);
  row(uid('A', S)).onClick(event({ detail: 1 }));
  row(uid('A', S)).onClick(event({ detail: 2 }));
  row(uid('A', S)).onDoubleClick(event({ detail: 2 }));
  assert.deepEqual(f.side().picks, [uid('A'), uid('A', S)]);
  assert.deepEqual(f.paneIds(), [['tab-one', [uid('A')]]]);
  assert.equal(f.stage().previewUid, null);
});
