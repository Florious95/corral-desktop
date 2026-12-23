#!/usr/bin/env node
/**
 * E2E · 扫选并排（维基场景 shared:sidebar/sidebyside 前两步）＋ 侧栏起拖时机（win:diff/layout/gesture）。
 *
 * DEFERRED — 写好不跑。只在所有者交付 Windows 端到端环境后，对合入 PR-4 的新版本执行。
 *
 * 前置（全部由所有者 / 编排脚本准备，本脚本不安装、不启动、不清理任何东西）：
 *   1. 安装为可丢弃的测试包（同 scripts/windows-5090-client-e2e-gate.ps1 的隔离方式），
 *      绝不连生产客户端或生产服务端（端口 9900）。
 *   2. 启动前设置 WebView2 调试端口，例如：
 *        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=19752"
 *   3. 测试服务端里有一个空间含 4 条以上会话，已选中它，当前标签页显示的也是它的会话
 *      （侧栏会跟随当前会话换空间，混用几个空间会让列表中途改变）；侧栏展开；窗口为默认尺寸。
 *
 * 运行：
 *   node e2e/sidebar-side-by-side.spec.mjs --debug-port 19752 \
 *        --output "%USERPROFILE%\corral-client-e2e\sidebar-side-by-side.json"
 *
 * 输入方式：只经 CDP 的 Input.dispatchMouseEvent / Input.dispatchKeyEvent 把主键（左键）、右键与 Esc
 * 送进页面，不驱动宿主机键鼠。窄窗用 Emulation.setDeviceMetricsOverride 模拟，结束时恢复。
 * 副作用：在测试包的本机工作区里新建一个并排标签页（随测试包丢弃）；不向会话发送任何输入。
 * 退出码：0 = 全部通过；1 = 有失败；2 = 用法或环境不满足。逐步结果写入 --output。
 */
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import WebSocket from 'ws';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const port = Number(arg('--debug-port'));
const output = arg('--output');
const timeoutMs = Number(arg('--timeout-ms', '30000'));
const narrowWidth = Number(arg('--narrow-width', '560'));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('usage: node e2e/sidebar-side-by-side.spec.mjs --debug-port <port> [--output <file>] [--timeout-ms <ms>] [--narrow-width <px>]');
  process.exit(2);
}

const FIT = (n) => `在右侧新标签页并排打开（${n}）`;
const NARROW = (n) => `窗口太窄，放不下 ${n} 列并排`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 0;
    this.pending = new Map();
    this.open = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      let message;
      try { message = JSON.parse(String(raw)); } catch { return; }
      const pending = message.id && this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'CDP error'));
      else pending.resolve(message.result);
    });
  }
  async send(method, params = {}) {
    await this.open;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws.close(); }
}

async function findPage() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!response.ok) throw new Error(`/json/list returned ${response.status}`);
  const page = (await response.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('no WebView2 page target');
  return page;
}

let cdp;
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(`page evaluation failed: ${result.exceptionDetails.text}`);
  return result.result?.value;
}

/* ——— 页面观测（只读 DOM） ——— */

const readList = () => evaluate(`(() => {
  const vp = document.querySelector('.agents-viewport');
  if (!vp) return null;
  const c = vp.getBoundingClientRect();
  const rows = [...document.querySelectorAll('.agents-row[data-agent-key]')]
    .map((el) => ({ key: el.dataset.agentKey, r: el.getBoundingClientRect() }))
    .filter(({ r }) => r.height > 0 && r.top >= c.top - 1 && r.bottom <= c.bottom + 1)
    .sort((a, b) => a.r.top - b.r.top)
    .map(({ key, r }) => ({ key, x: r.left + Math.min(40, r.width / 3), y: r.top + r.height / 2, top: r.top, bottom: r.bottom }));
  return { column: { left: c.left, right: c.right, top: c.top, bottom: c.bottom }, rows };
})()`);

const readTabs = () => evaluate(`[...document.querySelectorAll('.tb-tab[data-tab-uid]')].map((el) => {
  const r = el.getBoundingClientRect();
  return { id: el.dataset.tabUid, active: el.classList.contains('is-active'), pinned: el.dataset.pinned === 'true', x: r.left + r.width / 2, y: r.top + r.height / 2 };
})`);

const readPanes = () => evaluate(`[...document.querySelectorAll('.pane-host[data-pane-uid]:not(.is-hidden)')]
  .map((el) => { const r = el.getBoundingClientRect(); return { uid: el.dataset.paneUid, left: r.left, top: r.top, width: r.width, height: r.height, active: el.classList.contains('is-active') }; })
  .filter((p) => p.width > 0 && p.height > 0)
  .sort((a, b) => a.left - b.left)`);

const readMenu = () => evaluate(`(() => {
  const m = document.querySelector('.cm');
  if (!m) return null;
  return [...m.querySelectorAll('.cm-item')].map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), disabled: b.disabled, x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
})()`);

const ghostVisible = () => evaluate(`(() => {
  const g = document.querySelector('.tab-drag-ghost');
  if (!g) return false;
  const s = getComputedStyle(g);
  return s.visibility === 'visible' && Number(s.opacity) > 0;
})()`);

const closeMenu = async () => { await evaluate(`document.querySelector('.cm-overlay')?.click(); true`); await sleep(120); };

/* ——— 输入（CDP 页面级，主键 = left） ——— */

const BUTTONS = { none: 0, left: 1, right: 2 };
async function mouse(type, x, y, button = 'none', clickCount = 0) {
  const held = type === 'mouseReleased' ? 0 : (type === 'mousePressed' || type === 'mouseMoved') ? BUTTONS[button] : 0;
  await cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons: held, clickCount });
}
async function glide(from, to, button = 'left', step = 4) {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const n = Math.max(1, Math.ceil(dist / step));
  for (let i = 1; i <= n; i += 1) {
    await mouse('mouseMoved', from.x + ((to.x - from.x) * i) / n, from.y + ((to.y - from.y) * i) / n, button);
    await sleep(8);
  }
}
async function click(x, y) {
  await mouse('mouseMoved', x, y);
  await mouse('mousePressed', x, y, 'left', 1);
  await mouse('mouseReleased', x, y, 'left', 1);
  await sleep(150);
}
async function rightClick(x, y) {
  await mouse('mouseMoved', x, y);
  await mouse('mousePressed', x, y, 'right', 1);
  await mouse('mouseReleased', x, y, 'right', 1);
  await sleep(150);
}
async function pressEscape() {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  }
}
/** Left-press on rows[from], glide down the column through every row to rows[to], release. Returns ghost sightings. */
async function sweep(rows, from, to) {
  const start = rows[from];
  await mouse('mouseMoved', start.x, start.y);
  await mouse('mousePressed', start.x, start.y, 'left', 1);
  let ghost = false;
  let at = start;
  for (let i = from + 1; i <= to; i += 1) {
    await glide(at, rows[i]);
    at = rows[i];
    ghost = ghost || await ghostVisible();
  }
  await mouse('mouseReleased', at.x, at.y, 'left', 1);
  await sleep(150);
  return ghost;
}

/* ——— 断言与收据 ——— */

function check(cond, message) { if (!cond) throw new Error(message); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tabShape = (tabs) => tabs.map((t) => `${t.id}${t.active ? '*' : ''}`);
const paneShape = (panes) => panes.map((p) => p.uid);
const pickedItem = (menu) => (menu || []).find((i) => i.text.startsWith('在右侧新标签页并排打开') || i.text.startsWith('窗口太窄，放不下'));

const results = [];
async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: detail?.skipped ? null : true, detail: detail ?? null });
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
  }
}

async function chooseSpace() {
  const spaces = await evaluate(`[...document.querySelectorAll('.spaces-row[data-space-key]')].map((el) => { const r = el.getBoundingClientRect(); return { key: el.dataset.spaceKey, x: r.left + 40, y: r.top + r.height / 2 }; })`);
  const ordered = [...spaces.filter((s) => s.key !== 'all' && s.key !== 'fav'), ...spaces.filter((s) => s.key === 'all')];
  for (const space of ordered) {
    await click(space.x, space.y);
    await sleep(300);
    const list = await readList();
    if (list && list.rows.length >= 4) return { space: space.key, rows: list.rows.length };
  }
  return null;
}

async function main() {
  const startedAt = new Date().toISOString();
  const page = await findPage();
  cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !(await evaluate(`!!document.querySelector('.agents-viewport')`))) await sleep(250);

  const fixture = await chooseSpace();
  if (!fixture) {
    console.error('environment: no space shows 4 or more sessions; this scenario needs at least 4');
    process.exit(2);
  }
  results.push({ name: 'fixture: a space with at least four sessions is selected', ok: true, detail: fixture });

  await step('gesture: moving right inside the column on the pressed row does not drag; leaving the column to the right does', async () => {
    const { column, rows } = await readList();
    const tabsBefore = tabShape(await readTabs());
    const panesBefore = paneShape(await readPanes());
    const r = rows[0];
    const inside = { x: Math.min(r.x + 20, column.right - 6), y: r.y };
    await mouse('mouseMoved', r.x, r.y);
    await mouse('mousePressed', r.x, r.y, 'left', 1);
    await glide(r, inside);
    await sleep(60);
    const ghostInside = await ghostVisible();
    await glide(inside, { x: column.right + 40, y: r.y });
    await sleep(80);
    const ghostOutside = await ghostVisible();
    await pressEscape();
    await sleep(60);
    const ghostAfterEscape = await ghostVisible();
    await mouse('mouseReleased', column.right + 40, r.y, 'left', 1);
    await sleep(350);
    check(!ghostInside, 'a press that moved 20px inside the list column already started a drag (press-to-drag still active)');
    check(ghostOutside, 'leaving the list column to the right on the pressed row did not start dragging the card out');
    check(!ghostAfterEscape, 'Escape did not cancel the drag-out');
    check(same(tabShape(await readTabs()), tabsBefore), 'a cancelled drag-out changed the tabs');
    check(same(paneShape(await readPanes()), panesBefore), 'a cancelled drag-out changed the stage');
    return { pressed: r.key };
  });

  await step('step 1a: a left-button sweep over three rows picks them, opens nothing and the menu offers exactly one fitting item', async () => {
    const { rows } = await readList();
    const tabsBefore = tabShape(await readTabs());
    const panesBefore = paneShape(await readPanes());
    const ghost = await sweep(rows, 0, 2);
    check(!ghost, 'sweeping down the column showed the drag ghost: the sweep turned into a drag-out');
    check(same(tabShape(await readTabs()), tabsBefore), 'releasing a sweep changed the tabs');
    check(same(paneShape(await readPanes()), panesBefore), 'releasing a sweep opened or moved a session');
    await rightClick(rows[1].x, rows[1].y);
    const menu = await readMenu();
    await closeMenu();
    check(menu && menu.length === 1, `with picks the right-click menu must hold exactly one item, got ${JSON.stringify(menu)}`);
    check(menu[0].text === FIT(3) && !menu[0].disabled, `expected enabled “${FIT(3)}”, got ${JSON.stringify(menu[0])}`);
    return { picked: rows.slice(0, 3).map((x) => x.key) };
  });

  await step('step 1b: clicking a fourth row adds it and clicking the second row removes it, without opening either', async () => {
    const { rows } = await readList();
    const tabsBefore = tabShape(await readTabs());
    const panesBefore = paneShape(await readPanes());
    await click(rows[3].x, rows[3].y);
    await rightClick(rows[0].x, rows[0].y);
    const afterAdd = await readMenu();
    await closeMenu();
    await click(rows[1].x, rows[1].y);
    await rightClick(rows[0].x, rows[0].y);
    const afterRemove = await readMenu();
    await closeMenu();
    check(pickedItem(afterAdd)?.text === FIT(4), `after adding the fourth row expected “${FIT(4)}”, got ${JSON.stringify(afterAdd)}`);
    check(pickedItem(afterRemove)?.text === FIT(3), `after removing the second row expected “${FIT(3)}”, got ${JSON.stringify(afterRemove)}`);
    check(same(tabShape(await readTabs()), tabsBefore), 'toggle clicks changed the tabs');
    check(same(paneShape(await readPanes()), panesBefore), 'toggle clicks opened or switched a session');
    return null;
  });

  await step('step 1c: clicking the blank part of the list clears the picks', async () => {
    const { column, rows } = await readList();
    const last = rows[rows.length - 1];
    if (column.bottom - last.bottom < 12) return { skipped: 'the fixture list fills the viewport; no blank area to click' };
    await click(column.left + 20, last.bottom + 6);
    await rightClick(rows[0].x, rows[0].y);
    const menu = await readMenu();
    await closeMenu();
    check(menu && !pickedItem(menu), `after a blank click the row menu must be the plain session menu, got ${JSON.stringify(menu)}`);
    return { menu: menu.map((i) => i.text) };
  });

  let created = null;
  let original = null;
  await step('step 2a: the single menu item opens the picks side by side in a new tab right of the active tab', async () => {
    const { rows } = await readList();
    const tabsBefore = await readTabs();
    const activeIndex = tabsBefore.findIndex((t) => t.active);
    const pinnedCount = tabsBefore.filter((t) => t.pinned).length;
    original = { id: tabsBefore[activeIndex]?.id, panes: paneShape(await readPanes()) };
    const expected = rows.slice(0, 3).map((x) => x.key);
    await sweep(rows, 0, 2);
    await rightClick(rows[2].x, rows[2].y);
    const menu = await readMenu();
    check(menu && menu.length === 1 && menu[0].text === FIT(3) && !menu[0].disabled, `expected one enabled “${FIT(3)}”, got ${JSON.stringify(menu)}`);
    await click(menu[0].x, menu[0].y);
    await sleep(400);
    const tabsAfter = await readTabs();
    check(tabsAfter.length === tabsBefore.length + 1, `expected one more tab, ${tabsBefore.length} → ${tabsAfter.length}`);
    const fresh = tabsAfter.findIndex((t) => !tabsBefore.some((b) => b.id === t.id));
    check(fresh === Math.max(activeIndex + 1, pinnedCount), `new tab at index ${fresh}, expected ${Math.max(activeIndex + 1, pinnedCount)}`);
    check(tabsAfter[fresh].active, 'the new tab is not the active tab');
    created = tabsAfter[fresh].id;
    const panes = await readPanes();
    check(same(paneShape(panes), expected), `columns ${JSON.stringify(paneShape(panes))} must follow the list order ${JSON.stringify(expected)}`);
    const widths = panes.map((p) => p.width);
    check(Math.max(...widths) - Math.min(...widths) <= 1, `columns must be equal width, got ${widths}`);
    check(panes.every((p) => Math.abs(p.top - panes[0].top) <= 1 && Math.abs(p.height - panes[0].height) <= 1), 'columns must form one row of equal height');
    check(panes[0].active && panes.filter((p) => p.active).length === 1, 'focus must be on the leftmost column only');
    return { tab: created, columns: expected, widths };
  });

  await step('step 2b: after opening, the picks are cleared and the original tab is unchanged', async () => {
    check(created && original?.id, 'step 2a did not produce a tab to compare');
    const { rows } = await readList();
    await rightClick(rows[0].x, rows[0].y);
    const menu = await readMenu();
    await closeMenu();
    check(menu && !pickedItem(menu), `picks must end once the tab is built, got ${JSON.stringify(menu)}`);
    const tabs = await readTabs();
    const back = tabs.find((t) => t.id === original.id);
    await click(back.x, back.y);
    await sleep(300);
    const panes = paneShape(await readPanes());
    const fresh = (await readTabs()).find((t) => t.id === created);
    await click(fresh.x, fresh.y);
    await sleep(300);
    check(same(panes, original.panes), `the original tab changed: ${JSON.stringify(original.panes)} → ${JSON.stringify(panes)}`);
    return null;
  });

  await step('step 2c: narrowing the window while the menu is open greys the item, and clicking it changes nothing', async () => {
    const { rows } = await readList();
    await sweep(rows, 0, 2);
    await rightClick(rows[2].x, rows[2].y);
    const wide = await readMenu();
    check(wide && wide.length === 1 && wide[0].text === FIT(3) && !wide[0].disabled, `expected enabled “${FIT(3)}” before narrowing, got ${JSON.stringify(wide)}`);
    const tabsBefore = tabShape(await readTabs());
    const panesBefore = paneShape(await readPanes());
    const height = await evaluate('window.innerHeight');
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: narrowWidth, height, deviceScaleFactor: 0, mobile: false });
      await sleep(400);
      const narrow = await readMenu();
      check(narrow && narrow.length === 1, `the open menu must stay open with one item after narrowing, got ${JSON.stringify(narrow)}`);
      check(narrow[0].text === NARROW(3) && narrow[0].disabled, `expected grey “${NARROW(3)}”, got ${JSON.stringify(narrow[0])}`);
      await click(narrow[0].x, narrow[0].y);
      await sleep(300);
      if (await readMenu()) await closeMenu();
      check(same(tabShape(await readTabs()), tabsBefore), 'clicking the grey item changed the tabs');
      check(same(paneShape(await readPanes()), panesBefore), 'clicking the grey item changed the stage');
      const { rows: narrowRows } = await readList();
      await rightClick(narrowRows[0].x, narrowRows[0].y);
      const again = await readMenu();
      await closeMenu();
      check(pickedItem(again)?.text === NARROW(3), `the picks must be kept after a refused open, got ${JSON.stringify(again)}`);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await sleep(300);
    }
    return { narrowWidth };
  });

  cdp.close();
  const receipt = { scenario: 'shared:sidebar/sidebyside', gesture: 'win:diff/layout/gesture', startedAt, finishedAt: new Date().toISOString(), debugPort: port, steps: results };
  if (output) writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const r of results) console.log(`${r.ok === true ? 'PASS' : r.ok === null ? 'SKIP' : 'FAIL'}  ${r.name}${r.error ? `\n      ${r.error}` : ''}${r.detail?.skipped ? `\n      ${r.detail.skipped}` : ''}`);
  process.exit(results.some((r) => r.ok === false) ? 1 : 0);
}

main().catch((error) => {
  console.error(`environment: ${error.message}`);
  try { cdp?.close(); } catch { /* ignore */ }
  process.exit(2);
});
