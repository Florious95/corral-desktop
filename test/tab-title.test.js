// The title a tab gives itself. Contract: shared:layout/tablabel, shared:device/session-label.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import { fixture, leaf, split, tab, setup, expand, hosts } from './stage1-app-fixture.js';
import { R, S, CWD, uid, rows, catalog, storage } from './stage1-v2-wire-fixture.js';

const load = async () => (await import('../src/lib/tabTitle.js')).automaticTabTitle;

test('the session name, then the saved name, then the last part of the directory, then Terminal', async () => {
  const title = await load();
  const all = { name: ' live ', savedName: ' saved ', cwd: ' /w/project ' };
  assert.equal(title(all), 'live');
  assert.equal(title({ ...all, name: '' }), 'saved');
  assert.equal(title({ ...all, name: '  ', savedName: '\t' }), 'project');
  assert.equal(title({ cwd: '/w/project/' }), 'project');
  assert.equal(title({ cwd: '/' }), '/');
  assert.equal(title({ name: '', savedName: '', cwd: ' ' }), 'Terminal');
  assert.equal(title({}), 'Terminal');
});
test('anything that is not text counts as empty', async () => {
  const title = await load();
  for (const bad of [null, undefined, 7, {}, ['x'], true]) {
    assert.equal(title({ name: bad, savedName: 'saved', cwd: '/w/x' }), 'saved', String(bad));
    assert.equal(title({ name: bad, savedName: bad, cwd: '/w/x' }), 'x', String(bad));
    assert.equal(title({ name: bad, savedName: bad, cwd: bad }), 'Terminal', String(bad));
  }
});

/* Production App */
const A = uid('A'), AS = uid('A', S);
const auto = (id, root) => ({ ...tab(id, root), name: null, isCustomTitle: false });
/** [visible title, hover title] of each tab. */
const titles = (f) => hosts(expand({ type: f.TabBar, props: f.bar() }), (n) => n.props['data-tab-uid'])
  .map((n) => [hosts([n], (x) => x.props.className === 'tb-tab-name').flatMap((x) => x.children).join(''), n.props.title]);
const named = (ref, name, title = 'window title') => ({ ...rows([ref])[0], name, title });
async function start(t, layout, sessions, bindings) {
  const data = storage();
  data.setItem(w.MULTI_WORKSPACE_STORAGE_KEY, JSON.stringify({ ...JSON.parse(w.serializeWorkspace(layout)), ...(bindings ? { sessionBindings: bindings } : {}) }));
  const f = await fixture(t, { data });
  if (sessions) { f.auth('A', [catalog(sessions)]); await f.catalogVisible(A); }
  return f;
}

test('a tab with two panes shows the focused session alone, without a number, in both titles', async (t) => {
  const f = await start(t, setup([auto('one', split(leaf(A), leaf(AS)))]), [named(R, 'first'), named(S, 'second')]);
  assert.deepEqual(titles(f), [['first', 'first (A)']]);
});
test('a custom title of a tab with two panes is not changed either', async (t) => {
  const f = await start(t, setup([tab('mine', split(leaf(A), leaf(AS)))], 'mine'), [named(R, 'first'), named(S, 'second')]);
  assert.equal(titles(f)[0][0], 'mine');
});
test('a session that is not listed keeps its saved name', async (t) => {
  const f = await start(t, setup([auto('one', leaf(A))]), null, [{ uid: A, deviceId: 'A', cwd: CWD, name: 'saved name' }]);
  assert.equal(titles(f)[0][0], 'saved name');
});
test('a listed session without a name shows its directory, never the window title', async (t) => {
  const f = await start(t, setup([auto('one', leaf(A))]), [named(R, '')]);
  assert.equal(titles(f)[0][0], 'cwd');
});
test('a session nothing is known about is a Terminal', async (t) => {
  const f = await start(t, setup([auto('one', leaf(A))]));
  assert.equal(titles(f)[0][0], 'Terminal');
});
