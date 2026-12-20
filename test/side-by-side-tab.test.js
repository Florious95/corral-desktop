// 并排打开的纯函数见证（契约：shared:sidebar/sweep 的 Windows 端纯函数模块与菜单文案）。
// 每个用例各自导入模块：模块未落地时逐条报红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMultiWorkspace,
  getLeaves,
  projectLayout,
  saveWorkspaceToStorage,
  loadWorkspaceFromStorage,
} from '../src/lib/workspaceLayout.js';

const load = () => import('../src/lib/sideBySide.js');
const WIDE = Object.freeze({ width: 1200, height: 700 });

const leaf = (uid) => ({ kind: 'leaf', uid });
const split = (first, second) => ({ kind: 'split', axis: 'x', ratio: 0.5, first, second });

/** Two pinned tabs, then tab-a (showing a | x) and tab-b (showing b). */
function fixture(activeTabId = 'tab-a') {
  return createMultiWorkspace({
    tabs: [
      { id: 'tab-p1', pinned: true, root: leaf('s-p1') },
      { id: 'tab-p2', pinned: true, root: leaf('s-p2') },
      { id: 'tab-a', root: split(leaf('a'), leaf('x')), activeUid: 'a' },
      { id: 'tab-b', root: leaf('b') },
    ],
    activeTabId,
  });
}

const tabIds = (state) => state.tabs.map((t) => t.id || t.uid);
const newTabOf = (before, after) => after.tabs.find((t) => !tabIds(before).includes(t.id || t.uid));

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

test('five side-by-side columns fit exactly on a stage 624 wide and 60 high', async () => {
  const { fitsSideBySide } = await load();
  assert.equal(fitsSideBySide({ width: 624, height: 60 }, 5), true);
});

test('five side-by-side columns do not fit when the stage is one pixel narrower or one pixel shorter', async () => {
  const { fitsSideBySide } = await load();
  assert.equal(fitsSideBySide({ width: 623, height: 60 }, 5), false);
  assert.equal(fitsSideBySide({ width: 624, height: 59 }, 5), false);
});

test('a single column needs a stage of at least 120 by 60', async () => {
  const { fitsSideBySide } = await load();
  assert.equal(fitsSideBySide({ width: 120, height: 60 }, 1), true);
  assert.equal(fitsSideBySide({ width: 119, height: 60 }, 1), false);
});

test('two columns need two minimum widths plus one six pixel gap', async () => {
  const { fitsSideBySide } = await load();
  assert.equal(fitsSideBySide({ width: 246, height: 600 }, 2), true);
  assert.equal(fitsSideBySide({ width: 245, height: 600 }, 2), false);
});

test('a column count below one never fits however large the stage is', async () => {
  const { fitsSideBySide } = await load();
  assert.equal(fitsSideBySide({ width: 5000, height: 5000 }, 0), false);
});

test('opening picked sessions side by side inserts one new tab right after the active tab and activates it', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  const after = openSideBySide(before, ['c', 'd', 'e'], WIDE);
  assert.notEqual(after, before);
  assert.equal(after.tabs.length, before.tabs.length + 1);
  const created = newTabOf(before, after);
  assert.ok(created, 'a tab that did not exist before must appear');
  const createdId = created.id || created.uid;
  assert.deepEqual(tabIds(after), ['tab-p1', 'tab-p2', 'tab-a', createdId, 'tab-b']);
  assert.equal(after.activeTabId, createdId);
});

test('the new tab lays the sessions out as one row of equal columns in the given order with focus on the leftmost', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  const uids = ['c', 'd', 'e'];
  const after = openSideBySide(before, uids, WIDE);
  const created = newTabOf(before, after);
  assert.deepEqual(getLeaves(created.root), uids);
  assert.equal(created.activeUid, 'c');
  assert.equal(after.activeUid, 'c');
  assert.deepEqual(getLeaves(after.root), uids);

  const { panes } = projectLayout(created.root, { x: 0, y: 0, w: 1000, h: 600 });
  const rects = uids.map((uid) => panes[uid]);
  for (const r of rects) {
    assert.equal(r.y, 0);
    assert.equal(r.h, 600);
  }
  for (let i = 1; i < rects.length; i += 1) assert.ok(rects[i].x > rects[i - 1].x, 'columns run left to right in pick order');
  const widths = rects.map((r) => r.w);
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `columns must be equal width, got ${widths}`);
});

test('five picked sessions open as five equal columns', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-b');
  const uids = ['c', 'd', 'e', 'f', 'g'];
  const after = openSideBySide(before, uids, { width: 624, height: 60 });
  const created = newTabOf(before, after);
  assert.ok(created);
  assert.deepEqual(getLeaves(created.root), uids);
  const { panes } = projectLayout(created.root, { x: 0, y: 0, w: 624, h: 60 });
  assert.deepEqual(uids.map((uid) => panes[uid].w), [120, 120, 120, 120, 120]);
});

test('a new tab opened from a pinned active tab lands after every pinned tab', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-p1');
  const after = openSideBySide(before, ['c', 'd'], WIDE);
  const created = newTabOf(before, after);
  assert.ok(created);
  const createdId = created.id || created.uid;
  assert.deepEqual(tabIds(after), ['tab-p1', 'tab-p2', createdId, 'tab-a', 'tab-b']);
  assert.equal(after.activeTabId, createdId);
});

test('a new tab opened from the last tab is appended at the end', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-b');
  const after = openSideBySide(before, ['c', 'd'], WIDE);
  const created = newTabOf(before, after);
  assert.ok(created);
  assert.deepEqual(tabIds(after), ['tab-p1', 'tab-p2', 'tab-a', 'tab-b', created.id || created.uid]);
});

test('sessions already shown in other tabs stay where they are', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  const after = openSideBySide(before, ['a', 'b', 'c'], WIDE);
  const created = newTabOf(before, after);
  assert.deepEqual(getLeaves(created.root), ['a', 'b', 'c']);
  const byId = (state, id) => state.tabs.find((t) => (t.id || t.uid) === id);
  for (const id of ['tab-p1', 'tab-p2', 'tab-a', 'tab-b']) {
    assert.deepEqual(byId(after, id).root, byId(before, id).root, `${id} must keep its layout`);
  }
});

test('opening side by side leaves the input state untouched', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  const snapshot = structuredClone(before);
  openSideBySide(before, ['c', 'd', 'e'], WIDE);
  assert.deepEqual(before, snapshot);
});

test('an empty selection is refused by returning the same state object', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  assert.equal(openSideBySide(before, [], WIDE), before);
});

test('a selection that repeats a session is refused by returning the same state object', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  assert.equal(openSideBySide(before, ['c', 'd', 'c'], WIDE), before);
});

test('a selection that does not fit the stage is refused by returning the same state object', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  assert.equal(openSideBySide(before, ['c', 'd', 'e'], { width: 371, height: 600 }), before);
  assert.equal(openSideBySide(before, ['c', 'd', 'e'], { width: 1200, height: 59 }), before);
});

test('a selection that exactly fits the minimum column size is accepted', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  const after = openSideBySide(before, ['c', 'd', 'e'], { width: 372, height: 60 });
  assert.notEqual(after, before);
  assert.equal(after.tabs.length, before.tabs.length + 1);
});

test('the new side-by-side tab survives saving and reloading the workspace', async () => {
  const { openSideBySide } = await load();
  const before = fixture('tab-a');
  const after = openSideBySide(before, ['c', 'd', 'e'], WIDE);
  const created = newTabOf(before, after);
  const createdId = created.id || created.uid;
  const storage = memoryStorage();
  saveWorkspaceToStorage(after, storage);
  const reloaded = loadWorkspaceFromStorage(storage);
  assert.equal(reloaded.activeTabId, createdId);
  assert.deepEqual(tabIds(reloaded), tabIds(after));
  const tab = reloaded.tabs.find((t) => (t.id || t.uid) === createdId);
  assert.deepEqual(getLeaves(tab.root), ['c', 'd', 'e']);
  assert.equal(tab.activeUid, 'c');
});

test('the source contains the contract wording of both picked-rows menu items', () => {
  const root = fileURLToPath(new URL('../src', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(jsx?|mjs)$/.test(name)) files.push(readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  const all = files.join('\n');
  assert.ok(all.includes('在右侧新标签页并排打开（'), 'the fitting item reads 在右侧新标签页并排打开（N）');
  assert.ok(all.includes('窗口太窄，放不下'), 'the too-narrow item reads 窗口太窄，放不下 N 列并排');
  assert.ok(all.includes(' 列并排'), 'the too-narrow item ends with a space then 列并排');
});
