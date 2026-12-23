// One sidebar row per directory, whichever hosts have it.
// Contract: win:diff/sidebar/scope, win:diff/session/tracking, win:diff/session/choice, shared:sidebar/pinning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, leaf, tab, setup, spaceRows, spaceMenu, agentMenu, pick } from './stage1-app-fixture.js';
import { R, S, CWD, OTHER, uid, rows, catalog, storage, until } from './stage1-v2-wire-fixture.js';

const load = () => import('../src/lib/workspaceRows.js');
const session = (deviceId, ref, state = 'idle') => Object.freeze({ uid: `${deviceId}::${ref}`, deviceId, ref, name: ref, state, status: state });
const space = (deviceId, cwd, sessions, aggregateState = 'idle') => Object.freeze({ deviceId, spaceKey: `${deviceId}::${cwd}`, cwd, aggregateState, sessions: Object.freeze(sessions) });
const merge = async (...workspaces) => (await load()).mergeWorkspaceRows(Object.freeze(workspaces));

test('the same directory on two hosts is one row: sessions joined in host order, counts added', async () => {
  const [a1, a2, b1] = [session('A', '1'), session('A', '2', 'working'), session('B', '1', 'working')];
  const got = await merge(space('A', '/w/x', [a1, a2]), space('A', '/w/y', []), space('B', '/w/x', [b1]));
  assert.deepEqual(got.map((r) => r.key), ['/w/x', '/w/y'], 'in order of first appearance');
  const [x] = got;
  assert.deepEqual({ ...x }, {
    key: '/w/x', cwd: '/w/x', name: 'x', sessions: [a1, a2, b1], count: 3, workingCount: 2, state: 'working',
    members: [{ deviceId: 'A', spaceKey: 'A::/w/x' }, { deviceId: 'B', spaceKey: 'B::/w/x' }],
  });
});
test('a drive path and its mounted path are the same directory', async () => {
  const got = await merge(space('A', 'C:\\w\\x', [session('A', '1')]), space('B', '/mnt/c/w/x', [session('B', '1')]));
  assert.deepEqual(got.map((r) => [r.key, r.cwd, r.count]), [['/mnt/c/w/x', '/mnt/c/w/x', 2]]);
  assert.deepEqual(got[0].members.map((m) => m.deviceId), ['A', 'B']);
});
test('a row works if any session works, else idles if any idles, else says what its first host says', async () => {
  const state = async (...members) => (await merge(...members))[0].state;
  const x = (id, states, aggregateState) => ({ ...space(id, '/x', states.map((s, i) => session(id, String(i), s))), aggregateState });
  assert.equal(await state(x('A', ['idle'], 'idle'), x('B', ['working'], 'working')), 'working');
  assert.equal(await state(x('A', ['unknown'], 'working'), x('B', ['idle'], 'idle')), 'idle');
  assert.equal(await state(x('A', ['unknown'], 'done'), x('B', ['unknown'], 'working')), 'done');
  assert.equal(await state(x('A', [], undefined), x('B', [], 'working')), 'unknown');
});
test('names are the last part, made longer only where different directories clash', async () => {
  const names = async (...dirs) => (await merge(...dirs.map(([id, cwd]) => space(id, cwd, [])))).map((r) => r.name);
  assert.deepEqual(await names(['A', '/w/x'], ['B', '/w/x']), ['x'], 'one directory on two hosts is no clash');
  assert.deepEqual(await names(['A', '/a/app'], ['B', '/b/app'], ['B', '/c/web']), ['a/app', 'b/app', 'web']);
  assert.deepEqual(await names(['A', '/']), ['/']);
});
test('a selection becomes a directory: the two lists stay, old host keys and drive paths are read', async () => {
  const { directoryOf } = await load();
  for (const [given, want] of [['all', 'all'], ['fav', 'fav'], ['/w/x', '/w/x'], ['A::/w/x', '/w/x'], ['A::C:\\w\\x', '/mnt/c/w/x'], ['/w/a::b', '/w/a::b'], ['A::/w/a::b', '/w/a::b']]) assert.equal(directoryOf(given), want, given);
});

/* Production App */
const A = uid('A'), AS = uid('A', S), B = uid('B');
const saved = (f) => JSON.parse(f.mem.getItem('corral.selected'));
const dirs = (f) => spaceRows(f).map((r) => r.props['data-space-key']);
const shown = (f) => f.side().agents.filter((a) => !f.side().closing[a.key]).map((a) => a.key).sort();
const stored = (selected) => { const data = storage(); data.setItem('corral.selected', JSON.stringify(selected)); return data; };
/** A has CWD and OTHER, B has CWD. */
async function two(t, { layout = setup([tab('one', null)]), ...options } = {}) {
  const f = await fixture(t, { layout, ...options });
  const a = f.auth('A', [catalog(rows([R])), catalog(rows([S], OTHER), OTHER)]), b = f.auth('B', [catalog(rows([R]))]);
  await f.catalogVisible(A); await f.catalogVisible(B);
  return { f, a, b };
}
const level2 = (wire) => wire.sent.filter((m) => m.type.startsWith('level2_')).map((m) => [m.type.slice(7), m.payload.workspace].filter(Boolean).join(' '));

test('two hosts with the same directory give one row, and choosing it lists the sessions of both', async (t) => {
  const { f } = await two(t);
  assert.deepEqual(dirs(f), ['all', 'fav', CWD, OTHER]);
  assert.equal(f.side().spaces.find((s) => s.key === CWD).count, 2);
  f.side().onSelect(CWD);
  assert.deepEqual([f.side().selected, saved(f), shown(f)], [CWD, CWD, [A, B]]);
  f.side().onSelect(OTHER);
  assert.deepEqual(shown(f), [AS]);
});
test('one pin moves the one row', async (t) => {
  const { f } = await two(t);
  pick(spaceMenu(f, OTHER), '固定').onClick(); f.run();
  assert.deepEqual(dirs(f), ['all', 'fav', OTHER, CWD]);
  assert.deepEqual(JSON.parse(f.mem.getItem('corral.pinnedDirectories')), [OTHER]);
});
test('a selection saved by an older version is read as its directory and saved again that way', async (t) => {
  const { f } = await two(t, { data: stored(`B::${CWD}`) });
  assert.deepEqual([f.side().selected, saved(f), shown(f)], [CWD, CWD, [A, B]]);
});
test('the chosen row stays while any host still has the directory, then falls back to all', async (t) => {
  const { f, a, b } = await two(t);
  f.side().onSelect(CWD);
  a.delta({ remove: [R] });
  await until(() => !shown(f).includes(A), 'one host left');
  assert.deepEqual([f.side().selected, shown(f)], [CWD, [B]]);
  b.delta({ remove: [R] });
  await until(() => f.side().selected === 'all', 'nobody has it');
  assert.equal(saved(f), 'all');
});
test('details are followed once on every host that has the chosen directory, and only there', async (t) => {
  const { f, a, b } = await two(t);
  f.side().onSelect(CWD); f.run();
  assert.deepEqual([level2(a), level2(b)], [[`subscribe ${CWD}`], [`subscribe ${CWD}`]]);
  a.delta({ remove: [R] });
  await until(() => !shown(f).includes(A), 'one host left');
  assert.deepEqual([level2(a).at(-1), level2(b).length], ['unsubscribe', 1], 'the leaver is dropped, the other is not asked again');
  a.delta({ add: rows([R]) });
  await until(() => shown(f).includes(A), 'and is back');
  assert.deepEqual([level2(a).at(-1), level2(b).length], [`subscribe ${CWD}`, 1]);
  f.side().onSelect('all'); f.run();
  assert.deepEqual([level2(a).at(-1), level2(b).at(-1)], ['unsubscribe', 'unsubscribe']);
});
test('a favourite stays with its own session: the same name on the other host has its own star', async (t) => {
  const { f } = await two(t);
  pick(agentMenu(f, A), '收藏').onClick(); f.run();
  f.side().onSelect(CWD);
  assert.deepEqual(f.side().agents.map((x) => [x.key, x.fav]).sort(), [[A, true], [B, false]]);
  assert.ok(JSON.parse(f.mem.getItem('corral.fav'))[0].startsWith(`A::${CWD}::`), 'saved under the host and directory of the session');
});

/** Opens the form from the merged row and creates; returns each host's requests. */
const create = (f, a, b) => {
  f.lookup(f.NewAgentDialog).onCreate({ provider: 'pi', name: 'new', bypass: false }); f.run();
  return [a.of('create_agent'), b.of('create_agent')].map((sent) => sent.map((x) => [x.workspace, x.anchor_ref]));
};
test('a new agent in a merged row goes to the host of the session in use there', async (t) => {
  const { f, a, b } = await two(t, { layout: setup([tab('one', leaf(B))]) });
  f.side().onNewAgent(CWD);
  assert.equal(f.lookup(f.NewAgentDialog).open, true);
  assert.deepEqual(create(f, a, b), [[], [[CWD, R]]]);
});
test('with no session in use there it goes to the first host of the row', async (t) => {
  const { f, a, b } = await two(t, { layout: setup([tab('one', leaf(AS))]) });
  f.side().onNewAgent(CWD);
  assert.deepEqual(create(f, a, b), [[[CWD, R]], []]);
});
test('a first host that is not connected is passed over', async (t) => {
  const { f, a, b } = await two(t);
  a.drop(); f.run();
  f.side().onNewAgent(CWD);
  assert.deepEqual(create(f, a, b), [[], [[CWD, R]]]);
});
test('a host lost while the form is open is never replaced by the other one', async (t) => {
  const { f, a, b } = await two(t, { layout: setup([tab('one', leaf(B))]) });
  f.side().onNewAgent(CWD);
  assert.equal(f.lookup(f.NewAgentDialog).open, true);
  b.drop(); f.run();
  assert.deepEqual(create(f, a, b), [[], []]);
  assert.ok(f.lookup(f.Toast).message);
});
