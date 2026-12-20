// PR-3 自下往上：shared:sidebar/bottomup 在 Windows 端的纯函数契约。
// 每个用例各自动态导入被测模块，模块缺失时逐条失败，便于在基线上确认红测。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sortAgents } from '../src/components/sidebar/agentWindow.js';

const load = () => import('../src/lib/sidebarOrder.js');
const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));

/* ——— 读值归一 ——— */

test('the exact stored value bottomUp reads back as bottom-up', async () => {
  const { normalizeOrder } = await load();
  assert.equal(normalizeOrder('bottomUp'), 'bottomUp');
});

test('the exact stored value topDown reads back as top-down', async () => {
  const { normalizeOrder } = await load();
  assert.equal(normalizeOrder('topDown'), 'topDown');
});

test('a missing or empty stored direction falls back to top-down', async () => {
  const { normalizeOrder } = await load();
  for (const value of [undefined, null, '']) {
    assert.equal(normalizeOrder(value), 'topDown', `value ${String(value)} must read as top-down`);
  }
});

test('a stored direction whose letter case differs from bottomUp falls back to top-down', async () => {
  const { normalizeOrder } = await load();
  for (const value of ['BottomUp', 'bottomup', 'BOTTOMUP', 'Bottomup']) {
    assert.equal(normalizeOrder(value), 'topDown', `value ${value} must read as top-down`);
  }
});

test('a stored direction that only resembles bottomUp falls back to top-down', async () => {
  const { normalizeOrder } = await load();
  for (const value of [' bottomUp', 'bottomUp ', '"bottomUp"', 'bottom-up', 'bottomUp\n']) {
    assert.equal(normalizeOrder(value), 'topDown', `value ${JSON.stringify(value)} must read as top-down`);
  }
});

test('a stored direction of any non-string type falls back to top-down without throwing', async () => {
  const { normalizeOrder } = await load();
  for (const value of [0, 1, true, false, {}, ['bottomUp'], { value: 'bottomUp' }, Symbol('bottomUp'), Number.NaN]) {
    assert.doesNotThrow(() => normalizeOrder(value));
    assert.equal(normalizeOrder(value), 'topDown');
  }
});

/* ——— 按方向排列 ——— */

test('the bottom-up direction returns the rows in exactly reversed order', async () => {
  const { orderRows } = await load();
  assert.deepEqual(orderRows(['a', 'b', 'c'], 'bottomUp'), ['c', 'b', 'a']);
});

test('arranging rows bottom-up leaves the array that was passed in untouched', async () => {
  const { orderRows } = await load();
  const rows = ['a', 'b', 'c'];
  const result = orderRows(rows, 'bottomUp');
  assert.deepEqual(rows, ['a', 'b', 'c']);
  assert.notEqual(result, rows, 'a new array is returned');
});

test('arranging a frozen array bottom-up does not throw because nothing is written to it', async () => {
  const { orderRows } = await load();
  const rows = Object.freeze(['a', 'b', 'c', 'd']);
  assert.deepEqual(orderRows(rows, 'bottomUp'), ['d', 'c', 'b', 'a']);
});

test('the top-down direction keeps the row order but still returns a new array', async () => {
  const { orderRows } = await load();
  const rows = Object.freeze(['a', 'b', 'c']);
  const result = orderRows(rows, 'topDown');
  assert.deepEqual(result, ['a', 'b', 'c']);
  assert.notEqual(result, rows, 'a new array is returned for top-down as well');
});

test('arranging rows keeps every row object by identity and keeps duplicates', async () => {
  const { orderRows } = await load();
  const a = { key: 'a' };
  const b = { key: 'b' };
  const result = orderRows([a, b, b], 'bottomUp');
  assert.equal(result.length, 3);
  assert.equal(result[0], b);
  assert.equal(result[1], b);
  assert.equal(result[2], a);
});

test('an empty or single-row list arranged in either direction is returned as an equal new array', async () => {
  const { orderRows } = await load();
  for (const order of ['topDown', 'bottomUp']) {
    const empty = [];
    const one = ['only'];
    assert.deepEqual(orderRows(empty, order), []);
    assert.notEqual(orderRows(empty, order), empty);
    assert.deepEqual(orderRows(one, order), ['only']);
    assert.notEqual(orderRows(one, order), one);
  }
});

test('bottom-up is an exact mirror, so arranging bottom-up twice restores the top-down order', async () => {
  const { orderRows } = await load();
  const rows = ['all', 'fav', 'repo-a', 'repo-b', 'repo-c'];
  assert.deepEqual(orderRows(orderRows(rows, 'bottomUp'), 'bottomUp'), rows);
});

test('bottom-up puts All Spaces at the very bottom of the spaces list with favourites just above it', async () => {
  const { orderRows } = await load();
  const spaces = ['all', 'fav', 'repo-a', 'repo-b'];
  const result = orderRows(spaces, 'bottomUp');
  assert.deepEqual(result, ['repo-b', 'repo-a', 'fav', 'all']);
  assert.equal(result.at(-1), 'all');
  assert.equal(result.at(-2), 'fav');
});

test('bottom-up moves favourite sessions from the top of the sessions list to its bottom', async () => {
  const { orderRows } = await load();
  const agents = [
    { key: 'k1', fav: false },
    { key: 'k2', fav: true },
    { key: 'k3', fav: false },
    { key: 'k4', fav: true },
  ];
  const topDown = sortAgents(agents).map((agent) => agent.key);
  const bottomUp = orderRows(sortAgents(agents), 'bottomUp').map((agent) => agent.key);
  assert.deepEqual(topDown.slice(0, 2).sort(), ['k2', 'k4'], 'favourites lead the top-down list');
  assert.deepEqual(bottomUp.slice(-2).sort(), ['k2', 'k4'], 'favourites close the bottom-up list');
  assert.deepEqual(bottomUp, [...topDown].reverse());
});

/* ——— 保持底距 ——— */

test('keeping the bottom distance after 68 more pixels of content moves scrollTop from 100 to 168', async () => {
  const { keepBottomDistance } = await load();
  assert.equal(keepBottomDistance({ scrollTop: 100, scrollHeight: 1000, clientHeight: 300 }, 1068), 168);
});

test('keeping the bottom distance when the content height did not change leaves scrollTop as it was', async () => {
  const { keepBottomDistance } = await load();
  assert.equal(keepBottomDistance({ scrollTop: 240, scrollHeight: 1000, clientHeight: 300 }, 1000), 240);
});

test('keeping the bottom distance when rows were removed moves scrollTop up by the removed height', async () => {
  const { keepBottomDistance } = await load();
  // 底距 1000 - 600 - 300 = 100；新总高 800 时 scrollTop = 800 - 300 - 100 = 400。
  assert.equal(keepBottomDistance({ scrollTop: 600, scrollHeight: 1000, clientHeight: 300 }, 800), 400);
});

test('a list resting on its bottom edge stays on the bottom edge when content grows', async () => {
  const { keepBottomDistance } = await load();
  assert.equal(keepBottomDistance({ scrollTop: 700, scrollHeight: 1000, clientHeight: 300 }, 1340), 1040);
});

test('the kept scroll position is clamped to zero when the content shrank below the old distance', async () => {
  const { keepBottomDistance } = await load();
  // 底距 700；新总高 500 时算得 500 - 300 - 700 = -500，取 0。
  assert.equal(keepBottomDistance({ scrollTop: 0, scrollHeight: 1000, clientHeight: 300 }, 500), 0);
});

test('the kept scroll position is clamped to the new content height minus the viewport height', async () => {
  const { keepBottomDistance } = await load();
  // 更新前已越过底边：底距 1000 - 800 - 300 = -100，算得 1000 - 300 + 100 = 800，取上限 700。
  assert.equal(keepBottomDistance({ scrollTop: 800, scrollHeight: 1000, clientHeight: 300 }, 1000), 700);
});

test('keeping the bottom distance reads its input without writing to it and is repeatable', async () => {
  const { keepBottomDistance } = await load();
  const before = Object.freeze({ scrollTop: 100, scrollHeight: 1000, clientHeight: 300 });
  const first = keepBottomDistance(before, 1068);
  const second = keepBottomDistance(before, 1068);
  assert.equal(first, second);
  assert.deepEqual(before, { scrollTop: 100, scrollHeight: 1000, clientHeight: 300 });
});

/* ——— 本机存储键接线 ——— */

async function sourceFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(path));
    else if (/\.(jsx?|mjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

test('the application source stores the sidebar direction under the local storage key corral.sidebarOrder', async () => {
  const files = await sourceFiles(srcRoot);
  const holders = [];
  for (const file of files) {
    if ((await readFile(file, 'utf8')).includes('corral.sidebarOrder')) holders.push(file);
  }
  assert.ok(holders.length > 0, 'some file under src/ must name the corral.sidebarOrder key');
});
