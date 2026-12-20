// PR-2 双列侧栏的确定性见证，依据 shared:sidebar/twocolumn 的四段契约。
// 纯函数模块按契约在 src/lib/sidebarView.js 公开；每个用例各自加载，模块缺失时逐条报红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));
const load = () => import('../src/lib/sidebarView.js');

/** 契约写明的双列卡宽：窗口宽减 300 的一半向下取整再减 12，上限 274。 */
const twoColumnCard = (w) => Math.min(274, Math.floor((w - 300) / 2) - 12);
/** 契约写明的单列卡宽：窗口宽减 306 与 274 的较小值，下限 174。 */
const singleColumnCard = (w) => Math.min(274, Math.max(174, w - 306));

async function sourceText() {
  const out = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(jsx?|mjs|css)$/.test(entry.name)) out.push(await readFile(path, 'utf8'));
    }
  };
  await walk(srcRoot);
  return out.join('\n');
}

test('the layout reader returns twoColumn only for the exact stored value twoColumn', async () => {
  const { normalizeLayout } = await load();
  assert.equal(normalizeLayout('twoColumn'), 'twoColumn');
  assert.equal(normalizeLayout('singleColumn'), 'singleColumn');
});

test('the layout reader falls back to singleColumn for missing, empty, miscased or foreign values', async () => {
  const { normalizeLayout } = await load();
  for (const value of [undefined, null, '', 'TwoColumn', 'twocolumn', 'two-column', ' twoColumn', 2, true, {}, ['twoColumn']]) {
    assert.equal(normalizeLayout(value), 'singleColumn', `value ${JSON.stringify(value)}`);
  }
});

test('a two column layout at exactly 684 pixels shows two cards of 180 each', async () => {
  const { sidebarColumns } = await load();
  assert.deepEqual(sidebarColumns(684, 'twoColumn'), { columns: 2, cardWidth: 180 });
});

test('a two column layout at 683 pixels falls back to the single column layout', async () => {
  const { sidebarColumns } = await load();
  assert.deepEqual(sidebarColumns(683, 'twoColumn'), { columns: 1, cardWidth: singleColumnCard(683) });
  assert.deepEqual(sidebarColumns(683, 'twoColumn'), sidebarColumns(683, 'singleColumn'));
});

test('the odd pixel at 685 goes to the stage so both cards stay at 180', async () => {
  const { sidebarColumns } = await load();
  assert.deepEqual(sidebarColumns(685, 'twoColumn'), { columns: 2, cardWidth: 180 });
  assert.deepEqual(sidebarColumns(686, 'twoColumn'), { columns: 2, cardWidth: 181 });
});

test('a two column layout at 700 pixels gives cards of 188', async () => {
  const { sidebarColumns } = await load();
  assert.deepEqual(sidebarColumns(700, 'twoColumn'), { columns: 2, cardWidth: 188 });
});

test('the Windows minimum window width of 1100 gives 274 wide cards in both layouts', async () => {
  const { sidebarColumns } = await load();
  assert.deepEqual(sidebarColumns(1100, 'twoColumn'), { columns: 2, cardWidth: 274 });
  assert.deepEqual(sidebarColumns(1100, 'singleColumn'), { columns: 1, cardWidth: 274 });
});

test('two column cards reach the 274 cap at 872 pixels and never grow past it', async () => {
  const { sidebarColumns } = await load();
  assert.equal(sidebarColumns(871, 'twoColumn').cardWidth, 273);
  assert.equal(sidebarColumns(872, 'twoColumn').cardWidth, 274);
  for (const w of [873, 1100, 1400, 1920, 2560, 3840]) {
    assert.deepEqual(sidebarColumns(w, 'twoColumn'), { columns: 2, cardWidth: 274 }, `width ${w}`);
  }
});

test('every two column width from 684 to 1200 gives whole equal cards between 180 and 274 and a stage of at least 300', async () => {
  const { sidebarColumns } = await load();
  for (let w = 684; w <= 1200; w += 1) {
    const { columns, cardWidth } = sidebarColumns(w, 'twoColumn');
    assert.equal(columns, 2, `width ${w}`);
    assert.equal(cardWidth, twoColumnCard(w), `width ${w}`);
    assert.ok(Number.isInteger(cardWidth) && cardWidth >= 180 && cardWidth <= 274, `width ${w}: ${cardWidth}`);
    // 两张卡片各带一道 6 的间隙，再加舞台两侧各 6：四道间隙共 24。
    const stage = w - 2 * cardWidth - 24;
    assert.ok(stage >= 300, `width ${w}: stage ${stage}`);
    if (cardWidth < 274) assert.equal(stage - 300, (w - 684) % 2, `width ${w}: only the odd pixel goes to the stage`);
  }
});

test('the single column card follows the window down to the 174 floor', async () => {
  const { sidebarColumns } = await load();
  assert.deepEqual(sidebarColumns(480, 'singleColumn'), { columns: 1, cardWidth: 174 });
  assert.deepEqual(sidebarColumns(480, 'singleColumn'), { columns: 1, cardWidth: singleColumnCard(480) });
  assert.deepEqual(sidebarColumns(500, 'singleColumn'), { columns: 1, cardWidth: 194 });
  assert.deepEqual(sidebarColumns(580, 'singleColumn'), { columns: 1, cardWidth: 274 });
  for (let w = 400; w <= 1200; w += 7) {
    assert.deepEqual(sidebarColumns(w, 'singleColumn'), { columns: 1, cardWidth: singleColumnCard(w) }, `width ${w}`);
  }
});

test('any layout other than the exact value twoColumn is laid out as a single column even on a wide window', async () => {
  const { sidebarColumns } = await load();
  for (const layout of ['singleColumn', 'TwoColumn', 'twocolumn', '', undefined, null]) {
    assert.deepEqual(sidebarColumns(1100, layout), { columns: 1, cardWidth: 274 }, `layout ${JSON.stringify(layout)}`);
  }
});

test('the column decision is a pure answer that is the same whatever was asked before', async () => {
  const { sidebarColumns } = await load();
  const first = sidebarColumns(700, 'twoColumn');
  sidebarColumns(683, 'twoColumn');
  sidebarColumns(1100, 'singleColumn');
  assert.deepEqual(sidebarColumns(700, 'twoColumn'), first);
});

test('reading the layout and resizing the window never write the saved preference', async () => {
  const writes = [];
  const spy = {
    getItem: () => null,
    setItem: (key, value) => writes.push([key, value]),
    removeItem: (key) => writes.push([key, null]),
    clear: () => writes.push(['*', null]),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: spy, configurable: true, writable: true });
  try {
    const { normalizeLayout, sidebarColumns } = await load();
    normalizeLayout('twoColumn');
    normalizeLayout('bogus');
    for (let w = 600; w <= 1300; w += 13) sidebarColumns(w, 'twoColumn');
    assert.deepEqual(writes, []);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});

test('the app source names the saved layout key and the view options menu labels', async () => {
  const text = await sourceText();
  assert.match(text, /corral\.sidebarLayout/, 'local storage key corral.sidebarLayout');
  assert.match(text, /视图选项/, 'view options button name');
  assert.match(text, /单列/, 'single column menu item');
  assert.match(text, /双列/, 'two column menu item');
  assert.match(text, /\btwoColumn\b/, 'twoColumn value');
  assert.match(text, /\bsingleColumn\b/, 'singleColumn value');
});
