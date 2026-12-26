// The session list grouped by team (shared:sidebar/teams, shared:sidebar/grouping, shared:sidebar/sweep).
// First the order of the rows, then what the running App shows and how its heading rows behave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { teamRows } from '../src/lib/teamRows.js';
import { orderRows } from '../src/lib/sidebarOrder.js';
import { sortAgents } from '../src/components/sidebar/agentWindow.js';
import { fixture, leaf, tab, setup, agentMenu, pick } from './stage1-app-fixture.js';
import { R, CWD, uid, catalog, storage, until } from './stage1-v2-wire-fixture.js';
import { screen } from './live-tree.js';
import { ENVS, all, byClass, ancestors, accessibleName, text, computed, fill, hex, inState } from './css-cascade.js';

/* ——— order of the rows ——— */

const ag = (key, team, { fav = false, dir = '/w/alpha', name = 'alpha' } = {}) => Object.freeze({ key, title: key, fav, team, spaceKey: dir, spaceName: name });
const starred = (agents, ...keys) => agents.map((a) => Object.freeze({ ...a, fav: keys.includes(a.key) }));
/** Rows as they are read: a session by its key, a heading as [team, directory name, number of sessions]. */
const read = (agents, options) => teamRows(Object.freeze([...agents]), options).map((r) => (r.type === 'team' ? [r.team, r.folder, r.count] : r.key));
const FOUR = Object.freeze([ag('甲', '写作'), ag('乙'), ag('丙', '评审'), ag('丁', '写作')]);
const WRITING = ['写作', null, 2], REVIEW = ['评审', null, 1];

test('sessions without a team come first, then each team under its heading in order of first appearance', () => {
  assert.deepEqual(read(FOUR), ['乙', WRITING, '甲', '丁', REVIEW, '丙']);
});

test('a favourite leads its own group; it neither leaves the group nor moves it', () => {
  assert.deepEqual(read(starred(FOUR, '丁')), ['乙', WRITING, '丁', '甲', REVIEW, '丙']);
  assert.deepEqual(read(starred(FOUR, '丙')), ['乙', WRITING, '甲', '丁', REVIEW, '丙']);
  assert.deepEqual(read(starred([...FOUR, ag('戊')], '戊', '丙')), ['戊', '乙', WRITING, '甲', '丁', REVIEW, '丙']);
});

test('bottom-up reverses the groups and the sessions inside them, but a heading stays above its own sessions', () => {
  const order = 'bottomUp';
  assert.deepEqual(read(FOUR, { order }), [REVIEW, '丙', WRITING, '丁', '甲', '乙']);
  assert.deepEqual(read(starred(FOUR, '丁'), { order }), [REVIEW, '丙', WRITING, '甲', '丁', '乙']);
});

test('one team in two directories is two groups, and only All Spaces names the directory', () => {
  const beta = { dir: '/w/beta', name: 'beta' };
  const agents = [ag('a1', '写作'), ag('b1', '写作', beta), ag('a2', '写作')];
  assert.deepEqual(read(agents, { showFolder: true }), [['写作', 'alpha', 2], 'a1', 'a2', ['写作', 'beta', 1], 'b1']);
  assert.deepEqual(read(agents), [['写作', null, 2], 'a1', 'a2', ['写作', null, 1], 'b1']);
});

test('team names are compared and shown exactly as the host wrote them', () => {
  const names = ['core', 'Core', ' core', 'core ', 'core'];
  assert.deepEqual(read(names.map((team, i) => ag(`s${i}`, team))), [
    ['core', null, 2], 's0', 's4', ['Core', null, 1], 's1', [' core', null, 1], 's2', ['core ', null, 1], 's3',
  ]);
});

test('every row has a key of its own, and a heading keeps its key while its group changes', () => {
  // Pairs that run together when a directory and a team are simply joined, and sessions named like a team or directory.
  const agents = [ag('s1', 'b/c', { dir: '/w/a' }), ag('s2', 'c', { dir: '/w/a/b' }), ag('s3', 'b::c', { dir: '/w/a' }), ag('s4', 'c', { dir: '/w/a::b' }),
    ag('写作', '写作'), ag('/w/alpha', '写作')];
  const rows = teamRows(agents);
  assert.equal(rows.filter((r) => r.type === 'team').length, 5);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, 'no two rows share a key');
  const heading = (list, options) => teamRows(list, options).find((r) => r.type === 'team' && r.team === '写作')?.key;
  assert.ok(heading(FOUR));
  for (const [list, options] of [[starred(FOUR, '丁')], [FOUR, { order: 'bottomUp' }], [FOUR.slice(0, 3)]]) assert.equal(heading(list, options), heading(FOUR));
});

test('without any team, and in the flat Favourites list, the rows are exactly those of today', () => {
  const none = [ag('甲', ''), ag('乙', undefined, { fav: true }), Object.freeze({ key: '丙', fav: false, spaceKey: '/w/beta', spaceName: 'beta' })];
  for (const order of ['topDown', 'bottomUp']) for (const showFolder of [false, true]) {
    for (const [agents, grouped] of [[none, true], [none, false], [starred(FOUR, '丁'), false]]) {
      const today = orderRows(sortAgents(agents), order);
      assert.deepEqual(teamRows(Object.freeze([...agents]), { order, grouped, showFolder }), today.map((agent) => ({ type: 'agent', key: agent.key, agent })));
    }
  }
});

/** [{heading, agents}]: the rows cut at their headings. */
function groupsOf(rows) {
  const groups = [{ heading: null, agents: [] }];
  for (const r of rows) {
    if (r.type === 'team') groups.push({ heading: r, agents: [] });
    else groups.at(-1).agents.push(r.agent);
  }
  return groups.filter((g) => g.heading || g.agents.length);
}
test('however teams, directories and favourites are mixed, each session is listed once, inside its own group', () => {
  let seed = 7;
  const next = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const agents = Array.from({ length: next(14) }, (_, i) => ag(`s${i}`, ['', undefined, 'x', 'y', 'z'][next(5)], { fav: next(3) === 0, dir: ['/w/a', '/w/b'][next(2)] }));
    const at = (a) => agents.indexOf(a);
    const down = teamRows(agents);
    assert.deepEqual(down.filter((r) => r.type === 'agent').map((r) => at(r.agent)).sort((a, b) => a - b), agents.map((_, i) => i));
    const groups = groupsOf(down);
    const named = groups.filter((g) => g.heading);
    for (const { heading, agents: own } of groups) {
      assert.ok(own.every((a) => (heading ? a.team === heading.team && a.spaceKey === own[0].spaceKey : !a.team)), 'a group holds one team of one directory');
      if (heading) assert.equal(heading.count, own.length);
      assert.deepEqual(own, [...own].sort((a, b) => b.fav - a.fav || at(a) - at(b)), 'favourites first, the rest in list order');
    }
    assert.equal(new Set(named.map((g) => JSON.stringify([g.agents[0].spaceKey, g.heading.team]))).size, named.length, 'a group is never split');
    const first = named.map((g) => Math.min(...g.agents.map(at)));
    assert.deepEqual(first, [...first].sort((a, b) => a - b), 'groups follow the list, not the favourites');
    const mirrored = [...named].reverse().concat(groups.filter((g) => !g.heading));
    assert.deepEqual(teamRows(agents, { order: 'bottomUp' }).map((r) => r.team ?? r.key),
      mirrored.flatMap((g) => [...(g.heading ? [g.heading.team] : []), ...g.agents.map((a) => a.key).reverse()]));
  }
});

/* ——— the running App ——— */

const ROW = 34;
const ref = (i) => `${R}${i}`, A = (i) => uid('A', ref(i)), B = (i) => uid('B', ref(i));
/** A session as a host lists it; no `team` field at all when none is given. */
const say = (i, name, team, cwd = CWD) => ({ ref: ref(i), cwd, name, title: '', rows: 24, cols: 80, ...(team === undefined ? {} : { team }) });
const four = () => [say(0, '甲', '写作'), say(1, '乙'), say(2, '丙', '评审'), say(3, '丁', '写作')];
const px = (v) => parseFloat(v ?? 0);

/** The session list as drawn, from top to bottom: a session by its title, a heading as `# what is read out`. */
function look(root) {
  const viewport = byClass(root, 'agents-viewport')[0], track = byClass(root, 'agents-track')[0];
  const offset = px(track.inline['margin-top']) - viewport.props.ref.current.scrollTop;
  const rows = track.children.map((node) => {
    const key = node.attrs['data-agent-key'];
    const heading = all(node, (n) => n.attrs.role === 'heading')[0];
    assert.ok(key || heading, `a row is a session or a heading: ${text(node)}`);
    return { node, key, heading, top: px(node.inline.top), y: px(node.inline.top) + offset, says: key ? text(byClass(node, 'agents-row-title')[0]) : `# ${accessibleName(heading)}` };
  }).sort((a, b) => a.top - b.top);
  rows.forEach((r, i) => assert.equal(r.top, rows[0].top + i * ROW, `${r.says} is on its own line`));
  return { rows, total: px(track.inline.height), viewport, height: px(viewport.inline.height) };
}

async function start(t, { a = [catalog(four())], b, view = 'all', order, tabs } = {}) {
  const first = uid('A', a[0].sessions[0].ref);
  const data = storage();
  if (order) data.setItem('corral.sidebarOrder', JSON.stringify(order));
  const f = await fixture(t, { data, nodes: true, checked: b ? ['A', 'B'] : ['A'], layout: setup(tabs ?? [tab('one', leaf(first))]) });
  const s = { f, a: f.auth('A', a), b: b && f.auth('B', b), dom: screen(f) };
  await f.catalogVisible(first);
  if (b) await f.catalogVisible(uid('B', b[0].sessions[0].ref));
  f.stage().stageRef.current = f.stageEl;
  f.side().onSelect(view);
  s.look = () => look(s.dom());
  s.shown = () => s.look().rows.map((r) => r.says);
  s.row = (says) => {
    const { rows } = s.look();
    const row = rows.find((r) => r.says === says);
    assert.ok(row, `the list shows ${says}; it has ${rows.map((r) => r.says).join(' | ')}`);
    return row;
  };
  /** Until the list reads as `want`; at the deadline the difference is reported. */
  s.becomes = async (want, why) => {
    const end = Date.now() + 1500;
    while (JSON.stringify(s.shown()) !== JSON.stringify(want) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(s.shown(), want, why);
  };
  s.picks = () => f.side().picks.map((key) => f.side().agents.find((x) => x.key === key).title);
  s.open = () => ({ panes: f.paneIds(), preview: f.stage().previewUid, active: f.stage().activeUid });
  s.menu = () => { const menu = f.lookup(f.ContextMenu); return menu.open ? menu.items.map((x) => x.label) : null; };
  return s;
}

/** An event as the browser delivers it: down to the node for the capture handlers, then up again. */
function fire(row, type, init = {}) {
  let stopped = false;
  const target = { closest: () => null };
  const own = {
    setPointerCapture() {}, releasePointerCapture() {}, addEventListener() {}, removeEventListener() {}, toggleAttribute() {},
    getBoundingClientRect: () => ({ left: 0, right: 300, width: 300, top: row.y, bottom: row.y + ROW, height: ROW }),
  };
  const e = { button: 0, pointerId: 1, detail: 1, clientX: 100, clientY: row.y + ROW / 2, target, currentTarget: own, preventDefault() {}, stopPropagation() { stopped = true; }, ...init };
  const path = ancestors(row.node);
  for (const [nodes, name] of [[[...path].reverse(), `on${type}Capture`], [path, `on${type}`]]) for (const n of nodes) if (!stopped) n.props?.[name]?.(e);
}
const click = (row) => { for (const type of ['PointerDown', 'PointerUp', 'Click']) fire(row, type); };
/** Hold the primary button on a row and pass over the given heights; returns what is picked after each. */
function sweep(s, from, ...stops) {
  fire(s.row(from), 'PointerDown');
  const move = (type, y, x = 100) => { s.f.win.emit(type, { pointerId: 1, clientX: x, clientY: y }); s.dom(); };
  const seen = stops.map((says) => { move('pointermove', s.row(says).y + ROW / 2); return s.picks(); });
  move('pointerup', s.row(stops.at(-1)).y + ROW / 2);
  fire(s.row(from), 'Click');
  return seen;
}

const GROUPED = ['乙', '# 写作，2 个会话', '甲', '丁', '# 评审，1 个会话', '丙'];

test('a directory lists its sessions by team, headings and sessions alike on 34 px lines', async (t) => {
  const s = await start(t, { view: CWD });
  assert.deepEqual(s.shown(), GROUPED);
  assert.equal(s.look().total, 6 * ROW);
  const seen = text(s.row(GROUPED[1]).node);
  assert.ok(seen.includes('写作') && seen.includes('2') && !seen.includes('cwd'), `the heading shows the team and the count: ${seen}`);
});

test('All Spaces adds the directory to each heading, named as in the directory list', async (t) => {
  const s = await start(t, {
    a: [catalog(four()), catalog([say(4, '子', '写作', '/w/a/app')], '/w/a/app'), catalog([say(5, '丑', undefined, '/x/cwd2')], '/x/cwd2')],
    b: [catalog([say(0, '卯', '写作', '/w/b/app')], '/w/b/app')],
  });
  const name = (key) => s.f.side().spaces.find((sp) => sp.key === key).name;
  assert.deepEqual([name(CWD), name('/w/a/app'), name('/w/b/app')], ['cwd', 'a/app', 'b/app']);
  assert.deepEqual(s.shown(), ['乙', '丑', '# 写作，cwd，2 个会话', '甲', '丁', '# 评审，cwd，1 个会话', '丙', '# 写作，a/app，1 个会话', '子', '# 写作，b/app，1 个会话', '卯']);
  assert.ok(text(s.row('# 写作，b/app，1 个会话').node).includes('b/app'), 'the directory is shown as well');
  s.f.side().onSelect('/w/a/app');
  assert.deepEqual(s.shown(), ['# 写作，1 个会话', '子']);
});

test('a session without a directory gets a heading without one', async (t) => {
  const s = await start(t, { a: [catalog([say(0, '甲', '写作', '')], '')] });
  assert.deepEqual(s.shown(), ['# 写作，1 个会话', '甲']);
});

test('the same team in the same directory is one group across devices, and each row still names its device', async (t) => {
  // Two spellings of one directory: a WSL path and the Windows path of the same folder.
  const [wsl, windows] = ['/mnt/c/w/app', 'C:\\w\\app'];
  const s = await start(t, { a: [catalog(four().map((x) => ({ ...x, cwd: wsl })), wsl)], b: [catalog([say(7, '戊', '写作', windows)], windows)] });
  assert.equal(s.f.side().spaces.length, 1, 'the directory list has one row for it');
  assert.deepEqual(s.shown(), ['乙', '# 写作，app，3 个会话', '甲', '丁', '戊', '# 评审，app，1 个会话', '丙']);
  const badge = (says) => text(byClass(s.row(says).node, 'agents-badge')[0]);
  assert.deepEqual([badge('甲'), badge('戊')], ['A', 'B']);
});

test('sessions change group in place, and a heading leaves with the last session of its team', async (t) => {
  const s = await start(t, { view: CWD });
  assert.deepEqual(s.shown(), GROUPED);
  const open = s.open();
  s.a.delta({ change: [say(2, '丙', '写作')] });
  await s.becomes(['乙', '# 写作，3 个会话', '甲', '丙', '丁'], '丙 moves over and 评审 is gone');
  s.a.delta({ add: [say(4, '戊', '评审')], change: [say(1, '乙', '评审')] });
  await s.becomes(['# 写作，3 个会话', '甲', '丙', '丁', '# 评审，2 个会话', '乙', '戊'], 'groups follow the order of the listing');
  s.a.delta({ remove: [ref(4)], change: [say(0, '甲', ''), say(1, '乙'), say(2, '丙', ''), say(3, '丁')] });
  await s.becomes(['甲', '乙', '丙', '丁'], 'no team, no heading, the order of before');
  assert.deepEqual(s.open(), open, 'what is on screen stays');
});

test('favourites lead inside their group, and the Favourites view is one flat list', async (t) => {
  const s = await start(t, { view: CWD });
  for (const i of [3, 2]) pick(agentMenu(s.f, A(i)), '收藏').onClick();
  assert.deepEqual(s.shown(), ['乙', '# 写作，2 个会话', '丁', '甲', '# 评审，1 个会话', '丙']);
  s.f.side().onSelect('fav');
  assert.deepEqual(s.shown(), ['丙', '丁']);
});

test('bottom-up puts the sessions without a team at the bottom edge and keeps headings above their sessions', async (t) => {
  const s = await start(t, { view: CWD, order: 'bottomUp' });
  assert.deepEqual(s.shown(), ['# 评审，1 个会话', '丙', '# 写作，2 个会话', '丁', '甲', '乙']);
  const { rows, height } = s.look();
  assert.equal(rows.at(-1).y + ROW, height, 'the list rests on the bottom edge');
});

test('only the listing says which team a session is in, not its name, its title or the directory details', async (t) => {
  const s = await start(t, { a: [catalog([say(0, '评审', '写作'), { ...say(1, '写作-1'), title: '写作' }])], view: CWD });
  s.a.receive('level2_frame', { workspace: CWD, seq: 1, sessions: [{ ref: ref(1), name: '写作-1', status: 'working', team: '别的' }, { ref: ref(0), name: '评审', status: 'idle', team: '' }] });
  await until(() => byClass(s.row('写作-1').node, 'is-working').length, 'the directory details have arrived');
  assert.deepEqual(s.shown(), ['写作-1', '# 写作，1 个会话', '评审']);
});

test('an older host that never names a team keeps the list of today', async (t) => {
  const old = [say(0, '甲'), say(1, '乙'), say(2, '丙'), say(3, '丁')];
  for (const [order, want] of [['topDown', ['甲', '乙', '丙', '丁']], ['bottomUp', ['丁', '丙', '乙', '甲']]]) {
    await t.test(order, async (t2) => {
      const s = await start(t2, { a: [catalog(old)], order });
      for (const view of ['all', CWD]) { s.f.side().onSelect(view); assert.deepEqual(s.shown(), want); assert.equal(s.look().total, 4 * ROW); }
    });
  }
});

test('next to an older host only the sessions of the newer one are grouped', async (t) => {
  const s = await start(t, { a: [catalog([say(0, '甲'), say(1, '乙')])], b: [catalog([say(7, '戊', '评审')])] });
  assert.deepEqual(s.shown(), ['甲', '乙', '# 评审，cwd，1 个会话', '戊']);
});

/** Sixty sessions, two to a team: ninety rows. */
const many = () => [catalog(Array.from({ length: 60 }, (_, i) => say(String(i).padStart(2, '0'), `s${i}`, `t${i >> 1}`)))];
const onScreen = ({ rows, height }) => rows.filter((r) => r.y + ROW > 0 && r.y < height);

test('a long list draws the rows around the visible part only, headings counted like sessions', async (t) => {
  const s = await start(t, { a: many(), view: CWD });
  assert.equal(s.look().total, 90 * ROW);
  for (const top of [0, 40.5 * ROW, 90 * ROW - s.look().height]) {
    const { viewport, height } = s.look();
    viewport.props.ref.current.scrollTop = top;
    viewport.props.onScroll({ currentTarget: viewport.props.ref.current });
    const now = s.look();
    assert.ok(now.rows.length < 40, `${now.rows.length} rows drawn`);
    assert.equal(onScreen(now).length, Math.ceil((top % ROW + height) / ROW), `no gap when scrolled to ${top}`);
  }
  assert.deepEqual(s.shown().slice(-3), ['# t29，2 个会话', 's58', 's59']);
});

test('switching to a tab scrolls its session into view past all the headings above it', async (t) => {
  const s = await start(t, { a: many(), view: CWD, tabs: [tab('one', leaf(A('00'))), tab('two', leaf(A('59')))] });
  assert.ok(!onScreen(s.look()).some((r) => r.says === 's59'));
  s.f.bar().onSelectTab('tab-two');
  s.dom();
  const now = s.look(), row = now.rows.find((r) => r.says === 's59');
  assert.ok(row && row.top === 89 * ROW, 'the last session is on the ninetieth line');
  assert.ok(row.y >= 0 && row.y + ROW <= now.height, `it is fully visible: ${row.y} of ${now.height}`);
});

/* ——— headings are not sessions ——— */

test('a heading does nothing when clicked, right-clicked or dragged', async (t) => {
  const s = await start(t, { view: CWD });
  const before = s.open(), heading = '# 评审，1 个会话';
  click(s.row(heading));
  fire(s.row(heading), 'DoubleClick', { detail: 2 });
  assert.deepEqual([s.open(), s.picks()], [before, []]);
  fire(s.row(heading), 'ContextMenu', { button: 2 });
  assert.equal(s.menu(), null, 'it has no menu of its own');
  assert.notEqual(String(s.row(heading).node.attrs.draggable), 'true');
  const drag = (says, x, y) => {
    fire(s.row(says), 'PointerDown');
    for (const type of ['pointermove', 'pointermove', 'pointerup']) { s.f.win.emit(type, { pointerId: 1, clientX: x, clientY: y }); s.f.flushRaf(); s.dom(); }
  };
  for (const { says, y } of s.look().rows) {
    drag(heading, 100, y + 17);
    assert.deepEqual([s.open(), s.picks()], [before, []], `dragging it to ${says} picks and opens nothing`);
  }
  const across = s.row(heading).y + 17;
  drag(heading, 700, across);
  assert.deepEqual([s.open(), s.picks()], [before, []], 'dragging it onto the stage opens nothing');
  drag('丙', 700, s.row('丙').y + 17);
  assert.notDeepEqual(s.open(), before, 'while a session dragged the same way does open');
});

test('with sessions picked, a heading clears them on click and offers their menu on right click', async (t) => {
  const s = await start(t, { view: CWD });
  const before = s.open(), heading = '# 写作，2 个会话';
  s.f.side().onPicksChange([A(1), A(2)]);
  fire(s.row(heading), 'ContextMenu', { button: 2 });
  assert.deepEqual(s.menu(), ['在右侧新标签页并排打开（2）']);
  s.f.lookup(s.f.ContextMenu).onClose();
  click(s.row(heading));
  assert.deepEqual([s.picks(), s.open()], [[], before]);
});

test('a heading looks the same at rest, under the pointer and pressed, and is as high as a session', async (t) => {
  const s = await start(t, { view: CWD });
  const { node } = s.row('# 写作，2 个会话');
  for (const env of ENVS) {
    const look = () => all(node, () => true).map((n) => { const c = computed(n, env); return [hex(fill(n, env)), c.get('color'), c.get('opacity'), c.get('box-shadow'), c.get('text-decoration')].join(); });
    const rest = look();
    for (const states of [['hover'], ['hover', 'active']]) assert.deepEqual(inState(node, states, look), rest, `${env.label} ${states}`);
  }
  assert.equal(computed(node, ENVS[0]).get('height'), `${ROW}px`);
});

for (const [order, from, to, want] of [['topDown', '乙', '丙', ['乙', '甲', '丁', '丙']], ['bottomUp', '丙', '乙', ['丙', '丁', '甲', '乙']]]) {
  test(`${order}: a sweep over headings picks only the sessions, and they open side by side as listed`, async (t) => {
    const s = await start(t, { view: CWD, order });
    const before = s.open();
    assert.deepEqual(sweep(s, from, to), [want]);
    assert.deepEqual([s.picks(), s.open()], [want, before], 'letting go keeps the picks and opens nothing');
    fire(s.row('# 评审，1 个会话'), 'ContextMenu', { button: 2 });
    pick(s.f.lookup(s.f.ContextMenu).items, '在右侧新标签页并排打开（4）').onClick();
    s.dom();
    const names = Object.fromEntries(four().map((x) => [uid('A', x.ref), x.name]));
    assert.deepEqual(s.f.paneIds().map(([, panes]) => panes.map((key) => names[key])), [['甲'], want]);
  });
}

test('while the pointer rests on a heading the picks end at the last session passed', async (t) => {
  const s = await start(t, { view: CWD });
  assert.deepEqual(sweep(s, '乙', '# 评审，1 个会话', '丙', '# 评审，1 个会话', '# 写作，2 个会话'), [['乙', '甲', '丁'], ['乙', '甲', '丁', '丙'], ['乙', '甲', '丁'], ['乙']]);
  s.f.side().onPicksChange([]);
  assert.deepEqual(sweep(s, '丙', '# 写作，2 个会话', '乙'), [['甲', '丁', '丙'], ['乙', '甲', '丁', '丙']]);
});

test('headings do not use up any of the five picks', async (t) => {
  const s = await start(t, { a: [catalog([say(0, 's0'), ...[1, 2, 3, 4, 5, 6].map((i) => say(i, `s${i}`, `t${(i + 1) >> 1}`))])], view: CWD });
  assert.equal(s.look().rows.filter((r) => !r.key).length, 3, 'three headings on the way');
  assert.deepEqual(sweep(s, 's0', 's6'), [['s0', 's1', 's2', 's3', 's4']]);
  s.f.side().onPicksChange([]);
  assert.deepEqual(sweep(s, 's6', 's0'), [['s2', 's3', 's4', 's5', 's6']]);
});
