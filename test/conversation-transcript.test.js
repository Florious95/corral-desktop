// Rows of a windowed conversation. Contract: shared:conversation/window, win:diff/conversation/modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './conversation-fixture.js';

const { createTranscript } = await load('../src/core/conversation/transcript.js');
const { selectConversations } = await load('../src/core/conversation/select.js');
const item = (id, order, summary = id, over = {}) => ({ id, revision: 1, order_key: order, kind: 'assistant', summary, body_state: 'complete', ...over });
const page = (items, over = {}) => ({ request_id: 'q', view_id: 'v', source_epoch: 's', snapshot_seq: 10, items, has_more_before: false, has_more_after: false, history_support: 'complete', source_omitted: false, ...over });
const update = (base, commit, over = {}) => ({ ref: 'r', view_id: 'v', source_epoch: 's', base_seq: base, commit_seq: commit, upserts: [], removes: [], ...over });
const make = (over = {}) => createTranscript({ viewId: 'v', sourceEpoch: 's', snapshotSeq: 10, ...over });
const ids = (t) => t.rows().map((r) => r.id);
/** Array or set is not stated; this reads as either. */
const both = (xs) => Object.assign([...xs], { has: (x) => xs.includes(x) });
const older = { has_more_before: true, before_cursor: 'c1' };

test('the first page is adopted once, only for its own view, source and snapshot, and sorted by order key', () => {
  const t = make();
  for (const wrong of [{ view_id: 'x' }, { source_epoch: 'x' }, { snapshot_seq: 11 }]) assert.equal(t.adoptInitial(page([item('a', 'k1')], wrong)), false, JSON.stringify(wrong));
  assert.deepEqual([t.rows(), t.appliedSeq], [[], 10]);
  assert.equal(t.adoptInitial(page([item('b', 'k2'), item('a', 'k1'), item('c', 'k3')], older)), true);
  assert.deepEqual([ids(t), t.appliedSeq, t.beforeCursor, t.hasOlder, t.truncated], [['a', 'b', 'c'], 10, 'c1', true, false]);
  assert.equal(t.adoptInitial(page([item('z', 'k9')])), false, 'only once');
  assert.deepEqual(ids(t), ['a', 'b', 'c']);
});
test('a row has the agreed shape and keeps a kind it does not know', () => {
  const t = make();
  t.adoptInitial(page([
    item('u', 'k1', '你好', { kind: 'user', image_count: 2 }),
    item('t', 'k2', 'out', { kind: 'tool', tool_id: 'call-1', tool_name: 'bash', tool_phase: 'running', streaming: true, revision: 4 }),
    item('x', 'k3', '', { kind: 'future_kind', redacted: true }),
    item('d', 'k4', '开头', { body_state: 'deferred', body_ref: 'body-1' }),
  ]));
  assert.deepEqual(t.rows(), [
    { id: 'u', kind: 'user', text: '你好', revision: 1, streaming: false, deferred: false, redacted: false, images: 2, tool: null },
    { id: 't', kind: 'tool', text: 'out', revision: 4, streaming: true, deferred: false, redacted: false, images: 0, tool: { id: 'call-1', name: 'bash', phase: 'running' } },
    { id: 'x', kind: 'future_kind', text: '', revision: 1, streaming: false, deferred: false, redacted: true, images: 0, tool: null },
    { id: 'd', kind: 'assistant', text: '开头', revision: 1, streaming: false, deferred: true, redacted: false, images: 0, tool: null },
  ]);
});
test('commits before the first page are kept, checked for continuity and applied with it', () => {
  const t = make();
  assert.equal(t.applyUpdate(update(10, 12, { upserts: [item('b', 'k2', '新')] })), 'buffered');
  assert.equal(t.applyUpdate(update(12, 13, { upserts: [item('c', 'k3')], removes: ['a'] })), 'buffered');
  assert.deepEqual([t.rows(), t.appliedSeq], [[], 10], 'nothing is shown or counted yet');
  assert.equal(t.adoptInitial(page([item('a', 'k1'), item('b', 'k2', '旧')])), true);
  assert.deepEqual([t.rows().map((r) => r.text), t.appliedSeq], [['新', 'c'], 13]);
  const broken = make();
  assert.equal(broken.applyUpdate(update(11, 12)), 'gap', 'the first one must follow the snapshot');
  assert.equal(broken.applyUpdate(update(10, 12)), 'buffered');
  assert.equal(broken.applyUpdate(update(13, 14)), 'gap', 'each must follow the one before');
});
test('a commit applies only to its own view and only in order', () => {
  const t = make();
  t.adoptInitial(page([item('a', 'k1')]));
  assert.equal(t.applyUpdate(update(10, 11, { view_id: 'other', upserts: [item('z', 'k9')] })), 'ignored');
  assert.equal(t.applyUpdate(update(10, 11, { source_epoch: 'other', upserts: [item('z', 'k9')] })), 'ignored');
  assert.equal(t.applyUpdate(update(12, 13, { upserts: [item('z', 'k9')] })), 'gap');
  assert.deepEqual([ids(t), t.appliedSeq], [['a'], 10], 'out of order data is not adopted');
  assert.equal(t.applyUpdate(update(10, 14, { upserts: [item('b', 'k0'), item('a', 'k1', '改', { revision: 2 })] })), 'applied');
  assert.deepEqual([ids(t), t.rows()[1].text, t.appliedSeq], [['b', 'a'], '改', 14]);
});
test('an older revision never overwrites a newer one, and a changed order key moves the row', () => {
  const t = make();
  t.adoptInitial(page([item('a', 'k1', 'r3', { revision: 3 }), item('b', 'k2')]));
  t.applyUpdate(update(10, 11, { upserts: [item('a', 'k1', 'r2', { revision: 2 })] }));
  assert.equal(t.rows()[0].text, 'r3');
  t.applyUpdate(update(11, 12, { upserts: [item('a', 'k5', 'r4', { revision: 4 })] }));
  assert.deepEqual([ids(t), t.rows()[1].text], [['b', 'a'], 'r4']);
});
test('an older page fills in history without undoing live changes', () => {
  const t = make();
  t.adoptInitial(page([item('m', 'k5'), item('n', 'k6')], older));
  t.applyUpdate(update(10, 11, { upserts: [item('b', 'k2', '实时', { revision: 7 })], removes: ['c'] }));
  assert.deepEqual(ids(t), ['m', 'n'], 'a live row older than the window waits for its page');
  assert.equal(t.adoptOlder(page([item('z', 'k0')], { view_id: 'other' })), false);
  assert.equal(t.adoptOlder(page([item('a', 'k1'), item('b', 'k2', '旧'), item('c', 'k3'), item('m', 'k5', '旧')], { has_more_before: true, before_cursor: 'c0' })), true);
  assert.deepEqual(t.rows().map((r) => [r.id, r.text]), [['a', 'a'], ['b', '实时'], ['m', 'm'], ['n', 'n']]);
  assert.deepEqual([t.beforeCursor, t.hasOlder, t.appliedSeq], ['c0', true, 11]);
  t.adoptOlder(page([item('0', 'k0')]));
  assert.deepEqual([ids(t)[0], t.hasOlder], ['0', false]);
});
test('an older page before the first page is refused', () => assert.equal(make().adoptOlder(page([item('a', 'k1')])), false));
test('at most the limit is shown: the oldest rows go, the live end stays, and older pages stop', () => {
  const t = make({ limit: 3 });
  t.adoptInitial(page(['1', '2', '3'].map((n) => item(n, `k${n}`)), older));
  assert.deepEqual([t.truncated, t.hasOlder], [false, true]);
  t.applyUpdate(update(10, 11, { upserts: [item('4', 'k4')] }));
  assert.deepEqual([ids(t), t.truncated, t.hasOlder], [['2', '3', '4'], true, false]);
  const s = make({ limit: 3 });
  s.adoptInitial(page([item('8', 'k8'), item('9', 'k9')], older));
  s.adoptOlder(page([item('5', 'k5'), item('6', 'k6'), item('7', 'k7')], { ...older, before_cursor: 'c0' }));
  assert.deepEqual([ids(s), s.truncated, s.hasOlder], [['7', '8', '9'], true, false], 'the newest part of the page that fits');
});
test('the limit is 1500 rows when none is given', () => {
  const t = make();
  t.adoptInitial(page(Array.from({ length: 1501 }, (_, i) => item(`i${i}`, `k${String(i).padStart(5, '0')}`))));
  assert.deepEqual([t.rows().length, t.rows()[0].id, t.truncated], [1500, 'i1', true]);
});
test('a host keeps at most eight conversations: the visible ones first, then in tab order, eligible only, each once', () => {
  const open = Array.from({ length: 12 }, (_, i) => `s${i}`);
  assert.deepEqual(selectConversations({ visible: ['s9', 's3'], open, eligible: both(open.filter((x) => x !== 's1')) }), ['s9', 's3', 's0', 's2', 's4', 's5', 's6', 's7']);
  assert.deepEqual(selectConversations({ visible: ['x', 's0', 's0'], open: ['s0', 's1', 's1'], eligible: both(['s0', 's1']), limit: 1 }), ['s0']);
  assert.deepEqual(selectConversations({ visible: [], open: [], eligible: new Set() }), []);
});

test('deferred skills expose no body, path or request from a preview, stale revision or evicted cache entry', () => {
  const t = make();
  const head = '<skill name="review" location="/s/SKILL.md">\n';
  const raw = head + 'References are relative to /s\n正文\n</skill>\n\n核对';
  const cut = item('s', 'k1', head + 'References are', { kind: 'user', image_count: 2, body_state: 'deferred' });
  t.adoptInitial(page([cut, item('b', 'k2', '大', { body_state: 'deferred' })]));
  const row = () => t.rows()[0];
  assert.equal(t.item('s'), cut);
  assert.deepEqual([row().text, row().skill, row().images, row().deferred], ['/skill:review', { name: 'review' }, 2, true]);
  assert.equal(t.storeBody('s', 1, raw), true);
  assert.deepEqual([row().text, row().skill.body, row().skill.request], ['/skill:review\n\n核对', 'References are relative to /s\n正文', '核对']);
  const current = row();
  assert.equal(row(), current);
  t.applyUpdate(update(10, 11, { upserts: [{ ...cut, revision: 2 }] }));
  assert.deepEqual([row().text, row().skill, row().deferred], ['/skill:review', { name: 'review' }, true]);
  t.storeBody('s', 2, raw);
  t.storeBody('b', 1, 'x'.repeat(8 << 20));
  assert.deepEqual([row().text, row().skill, row().deferred], ['/skill:review', { name: 'review' }, true]);
  const literal = head + 'References are relative to /s';
  t.storeBody('s', 2, literal);
  assert.deepEqual([row().text, row().skill], [literal, undefined], 'malformed complete content is literal');
});

test('only whole users, never observed suffixes or other rows, are projected', () => {
  const t = make(), raw = '<skill name="abc" location="/s">\n正文\n</skill>';
  const others = [{ kind: 'user', content_state: 'observed_suffix' }, { kind: 'assistant' }, { kind: 'tool' }, { kind: 'notice' }, { kind: 'reasoning' }];
  t.adoptInitial(page([item('u', '0', raw, { kind: 'user' }), ...others.map((fields, i) => item('i' + i, String(i + 1), raw, fields))]));
  assert.equal(t.rows()[0].text, '/skill:abc');
  for (const row of t.rows().slice(1)) assert.deepEqual([row.text, row.skill], [raw, undefined]);
});
