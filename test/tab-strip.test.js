// Tab order after unpinning, the first blank tab, the saved preview, and rows of sessions open elsewhere.
// Contract: shared:layout/{grouping,tabcycle,tablabel}, win:diff/layout/storage, shared:session/{restorestate,opening}, shared:sidebar/row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import { fixture, leaf, tab, setup } from './stage1-app-fixture.js';
import { R, S, uid, rows, catalog, storage } from './stage1-v2-wire-fixture.js';
import { live, screen } from './live-tree.js';
import { MODES, byClass, has, computed, color, fill, hex, inState, text, toElements, page } from './css-cascade.js';

const A = uid('A'), AS = uid('A', S), T = uid('A', '/tmp/tmux-1000/s1v2\x1f%2');
const ids = (s) => s.tabs.map((x) => x.id);

test('an unpinned tab goes to the end of the row, on both the reducer and the menu', async (t) => {
  const state = setup([tab('p1', leaf('p1'), 'p1', true), tab('p2', leaf('p2'), 'p2', true), tab('r1', leaf('r1')), tab('r2', leaf('r2'))], 'r1');
  const next = w.pinWorkspaceTab(state, 'tab-p1', false);
  assert.deepEqual([ids(next), next.activeTabId, next.tabs.at(-1).pinned], [['tab-p2', 'tab-r1', 'tab-r2', 'tab-p1'], 'tab-r1', false]);
  assert.deepEqual(ids(w.pinWorkspaceTab(next, 'tab-r2', true)), ['tab-p2', 'tab-r2', 'tab-r1', 'tab-p1'], 'pinning still joins the end of the pinned ones');
  const f = await fixture(t, { platform: 'windows', layout: state });
  f.bar().onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 1, clientY: 1 }, f.bar().tabs[0]);
  f.lookup(f.ContextMenu).items.find((x) => x.label.includes('取消固定')).onClick();
  assert.deepEqual(ids(f.dataOf()), ['tab-p2', 'tab-r1', 'tab-r2', 'tab-p1']);
});

const base = () => setup([tab('one', leaf(A)), tab('two', leaf(AS))]);
const reload = (state) => w.deserializeWorkspace(typeof state === 'string' ? state : w.serializeWorkspace(state));
test('the preview is saved with the workspace and comes back on screen', () => {
  const shown = w.smartOpenSession(base(), T);
  assert.equal(shown.previewUid, T);
  const raw = JSON.parse(w.serializeWorkspace(shown));
  assert.equal(raw.previewUid, T);
  assert.ok(!(raw.sessionBindings ?? []).some((b) => Object.values(b).includes(T)), 'not a permanent session');
  const back = reload(shown);
  assert.deepEqual([back.previewUid, back.activeUid, back.root, back.activeTabId], [T, T, leaf(T), 'tab-one']);
  assert.deepEqual(back.tabs.map((x) => x.root), [leaf(A), leaf(AS)], 'the saved layout is untouched');
});
test('without a preview the saved workspace has no such entry, and older ones still load', () => {
  assert.ok(!('previewUid' in JSON.parse(w.serializeWorkspace(base()))));
  const back = reload(base());
  assert.ok(back && !back.previewUid);
  assert.equal(back.activeUid, A);
});
test('a bad saved preview is dropped alone, never the layout', () => {
  const raw = (over, state = base()) => JSON.stringify({ ...JSON.parse(w.serializeWorkspace(state)), ...over });
  const blank = setup([tab('blank', null), tab('two', leaf(AS))], 'blank');
  const cases = { number: raw({ previewUid: 5 }), empty: raw({ previewUid: '' }), null: raw({ previewUid: null }), object: raw({ previewUid: { uid: T } }),
    'open in the current tab': raw({ previewUid: A }), 'open in another tab': raw({ previewUid: AS }), 'current tab is blank': raw({ previewUid: T }, blank) };
  for (const [name, json] of Object.entries(cases)) {
    const back = reload(json);
    assert.ok(back, name);
    assert.ok(!back.previewUid, name);
    assert.equal(back.tabs.length, 2, name);
  }
  assert.equal(reload(raw({ previewUid: T })).previewUid, T, 'a good one is kept');
});
test('the App shows the same preview after a restart, and only a placeholder if its session is gone', async (t) => {
  const mem = storage();
  mem.setItem(w.MULTI_WORKSPACE_STORAGE_KEY, w.serializeWorkspace(w.smartOpenSession(base(), T)));
  const f = await fixture(t, { platform: 'windows', data: mem });
  assert.deepEqual([f.stage().previewUid, f.stage().activeUid, f.bar().tabs.length], [T, T, 2]);
  f.auth('A', [catalog(rows([R, S]))]);
  await f.catalogVisible(A);
  assert.equal(f.bar().tabs.length, 2);
  assert.deepEqual(f.dataOf().tabs.map((x) => x.root), [leaf(A), leaf(AS)]);
});

async function strip(f, props) {
  const { default: TabBar } = await import('../src/components/chrome/TabBar.jsx');
  const noop = () => {};
  const tree = live(TabBar, { agentsByUid: new Map(), onSelectTab: noop, onCloseTab: noop, onCreateTab: noop, onRenameTab: noop, onContextMenu: noop, onPointerDown: noop, ...props });
  f.cleanup.push(() => tree.unmount());
  return byClass(page(toElements(tree.run())), 'tb-tab');
}
test('the first blank tab is a normal tab called Terminal with an idle lamp; so is one added with +', async (t) => {
  const first = w.createMultiWorkspace();
  const added = w.createWorkspaceTab(setup([tab('one', leaf(A))]), {});
  const f = await fixture(t, { platform: 'windows' });
  for (const [name, state, count] of [['first', first, 1], ['added', added, 2]]) {
    const tabs = await strip(f, { tabs: state.tabs, activeTabId: state.activeTabId });
    assert.equal(tabs.length, count, name);
    const blank = tabs.at(-1);
    assert.equal(text(byClass(blank, 'tb-tab-name')[0]).trim(), 'Terminal', name);
    assert.ok(has(byClass(blank, 'tb-tab-lamp')[0], 'is-idle'), name);
    assert.equal(byClass(blank, 'tb-tab-close').length, 1, `${name} can be closed`);
    assert.ok(byClass(blank, 'is-terminal').length, 'terminal icon');
  }
});
test('the first blank tab is selected on screen, closing it makes another, and opening a session fills it', async (t) => {
  const f = await fixture(t, { platform: 'windows', nodes: true, checked: ['A'] });
  const dom = screen(f);
  const tabs = () => byClass(dom(), 'tb-tab');
  assert.deepEqual([tabs().length, has(tabs()[0], 'is-active')], [1, true]);
  byClass(tabs()[0], 'tb-tab-close')[0].props.onClick({ stopPropagation() {}, preventDefault() {} });
  assert.equal(tabs().length, 1);
  f.auth('A', [catalog(rows([R]))]);
  await f.catalogVisible(A);
  assert.deepEqual([tabs().length, f.dataOf().tabs[0].root], [1, leaf(A)]);
});
test('a session open in another tab looks exactly like one that is not open, at rest and hovered; only the shown one stands out', async (t) => {
  const f = await fixture(t, { platform: 'windows', nodes: true, layout: setup([tab('one', leaf(A)), tab('two', leaf(AS))]) });
  f.auth('A', [catalog(rows([R, S, '/tmp/tmux-1000/s1v2\x1f%2']))]);
  await f.catalogVisible(A);
  const dom = screen(f);
  for (const env of MODES) {
    const [shown, elsewhere, closed] = [A, AS, T].map((key) => byClass(dom(env.theme), 'agents-row').find((n) => n.attrs['data-agent-key'] === key));
    const look = (n, s) => inState(n, s, () => {
      const c = computed(n, env);
      return [hex(fill(n, env)), hex(color(c.get('color'))), String(c.get('box-shadow')), String(c.get('font-weight')), String(c.get('opacity'))];
    });
    for (const s of [[], ['hover'], ['hover', 'active']]) {
      assert.deepEqual(look(elsewhere, s), look(closed, s), `${env.mode} ${s}`);
      assert.notDeepEqual(look(shown, s), look(closed, s), `${env.mode} ${s}`);
    }
  }
});
