#!/usr/bin/env node
/**
 * Windows E2E · PR-3 自下往上（shared:sidebar/viewoptions 场景的方向部分）。
 *
 * 写好待跑：只在所有者交付的 Windows 端到端环境里执行，连接一个已启动的
 * 测试包（独立 WebView2 用户目录、开了调试端口），不碰正式客户端与 9900 端口。
 * 输入只经 CDP 发给页面本身，不驱动宿主机键鼠。
 *
 * 前置（照 scripts/windows-5090-client-e2e-gate.ps1 的隔离方式启动测试包）：
 *   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=19751"
 *   $env:WEBVIEW2_USER_DATA_FOLDER = "<一次性测试目录>\webview2"
 *   启动测试包，等侧栏展开、至少一台设备在线、会话列表出现。
 *
 * 第一段：切到自下往上并核对镜像、贴边、选中保持、无行移动动画与存储值
 *   node e2e/sidebar-bottom-up.spec.mjs --phase switch --debug-port 19751 --output <dir>\pr3-switch.json --allow-test-profile
 * 然后由操作者关闭并用同一测试目录重启测试包，再跑第二段：
 *   node e2e/sidebar-bottom-up.spec.mjs --phase restart --debug-port 19751 --output <dir>\pr3-restart.json --allow-test-profile
 * 第二段核对重启后仍为自下往上，再选回自上而下，核对恢复默认。
 *
 * 退出码：0 通过；1 不通过（回执 verdict 为 FAIL）；2 参数或前置不满足（NOT-RUN）。
 * 不能自动核的部分在文件末尾 MANUAL_STEPS 列出，可用 --print-manual 打印。
 */
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import WebSocket from 'ws';

const MANUAL_STEPS = [
  '在自下往上下让主机新增一条会话：新行出现在会话列表顶端，正在看的行不挪位，列表仍贴住底边。',
  '在自下往上下把可滚动的会话列表滚到中间，再让一条会话状态变化或被关闭：列表与底边的距离不变，不跳离所在位置。',
  '在自下往上下把窗口高度缩小再恢复：两个列表仍在侧栏卡片内、页脚之上，各行都能点中。',
  '在自下往上下收藏、取消收藏一条会话：行带滑动动画移到收藏区（列表底部），切换方向本身则没有行移动动画。',
  '在自下往上的短列表上方空白处右键：不出现行菜单；在某一行上右键，菜单属于指针下的那一行。',
  '选双列后再切换方向：两张卡片里的空间与会话列表一起倒序，方向对单列与双列都生效。',
];

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

if (process.argv.includes('--print-manual')) {
  MANUAL_STEPS.forEach((step, i) => console.log(`${i + 1}. ${step}`));
  process.exit(0);
}

const phase = arg('--phase');
const port = Number(arg('--debug-port', '19751'));
const output = arg('--output');
const timeoutMs = Number(arg('--timeout-ms', '30000'));
const ORDER_KEY = 'corral.sidebarOrder';
const VIEW_OPTIONS = '视图选项';
const TOP_DOWN = '自上而下';
const BOTTOM_UP = '自下往上';

if (!['switch', 'restart'].includes(phase) || !output || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('usage: --phase switch|restart --debug-port <port> --output <file> --allow-test-profile [--timeout-ms <ms>] | --print-manual');
  process.exit(2);
}
if (!process.argv.includes('--allow-test-profile')) {
  console.error('Fail-closed: this script rewrites UI preferences; pass --allow-test-profile only against a disposable test bundle.');
  process.exit(2);
}

const checks = [];
const check = (name, ok, detail = null) => { checks.push({ name, ok: Boolean(ok), detail }); return Boolean(ok); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || 'CDP error'));
        else pending.resolve(message.result);
      }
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
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch { /* 调试端口尚未就绪 */ }
    await sleep(200);
  }
  throw new Error(`no WebView2 page on debug port ${port}`);
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(`page evaluation failed: ${result.exceptionDetails.text || ''}`);
  return result.result?.value;
}

// 页面内的只读快照：按屏幕位置（而非 DOM 次序）读两个列表的可见行。
const SNAPSHOT = `(() => {
  const visible = (node) => {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    const s = getComputedStyle(node);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const rows = (selector, keyAttr) => [...document.querySelectorAll(selector)]
    .filter(visible)
    .map((node) => { const r = node.getBoundingClientRect(); return { key: node.getAttribute(keyAttr), top: r.top, bottom: r.bottom }; })
    .sort((a, b) => a.top - b.top);
  const viewport = document.querySelector('.agents-viewport');
  const vr = viewport && viewport.getBoundingClientRect();
  let stored = null;
  try { stored = localStorage.getItem(${JSON.stringify(ORDER_KEY)}); } catch { stored = 'unreadable'; }
  return {
    sidebarExpanded: visible(document.querySelector('.sidebar')) && !document.querySelector('.app-left.is-collapsed'),
    spaces: rows('.spaces-row', 'data-space-key'),
    agents: rows('.agents-row', 'data-agent-key'),
    selectedSpace: document.querySelector('.spaces-row.is-selected')?.getAttribute('data-space-key') ?? null,
    activeAgent: document.querySelector('.agents-row.is-active')?.getAttribute('data-agent-key') ?? null,
    agentsViewport: viewport ? {
      top: vr.top, bottom: vr.bottom,
      scrollTop: viewport.scrollTop, scrollHeight: viewport.scrollHeight, clientHeight: viewport.clientHeight,
    } : null,
    stored,
  };
})()`;

async function center(cdp, expression) {
  return evaluate(cdp, `(() => {
    const node = ${expression};
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

async function leftClick(cdp, point) {
  const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
}

const VIEW_BUTTON = `document.querySelector('[aria-label=${JSON.stringify(VIEW_OPTIONS)}]')`;
const menuItem = (label) => `[...document.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent.trim() === ${JSON.stringify(label)})`;

async function openViewMenu(cdp) {
  const point = await center(cdp, VIEW_BUTTON);
  if (!check('view-options button is present left of the collapse button', point)) return null;
  await leftClick(cdp, point);
  await sleep(150);
  return evaluate(cdp, `[...document.querySelectorAll('[role="menuitem"]')].map((n) => ({
    label: n.textContent.trim(),
    hasCheckGlyph: Boolean(n.querySelector('svg')),
    disabled: n.disabled === true,
  }))`);
}

async function closeMenu(cdp) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(100);
  const stillOpen = await evaluate(cdp, `document.querySelectorAll('[role="menuitem"]').length`);
  if (stillOpen) {
    // 应用内菜单靠点遮罩关闭；直接点遮罩元素，避免坐标落到菜单本身。
    await evaluate(cdp, `document.querySelector('.cm-overlay')?.click()`);
    await sleep(100);
  }
}

async function choose(cdp, label) {
  const items = await openViewMenu(cdp);
  if (!items) return null;
  const point = await center(cdp, menuItem(label));
  if (!check(`menu offers ${label}`, point, items.map((i) => i.label))) { await closeMenu(cdp); return items; }
  await leftClick(cdp, point);
  return items;
}

const keys = (rows) => rows.map((row) => row.key);
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

function checkMenuOrder(items) {
  const labels = items.map((item) => item.label);
  const td = labels.indexOf(TOP_DOWN);
  const bu = labels.indexOf(BOTTOM_UP);
  const single = labels.indexOf('单列');
  check('menu lists 自上而下 then 自下往上 before the column choices', td >= 0 && bu === td + 1 && (single < 0 || single > bu), labels);
}

function checkMirror(before, after) {
  const s0 = keys(before.spaces);
  const s1 = keys(after.spaces);
  if (s0.length === s1.length) {
    check('spaces list is the exact mirror of the top-down list', JSON.stringify([...s0].reverse()) === JSON.stringify(s1), { topDown: s0, bottomUp: s1 });
  } else {
    check('spaces list shows the same rows in both directions', false, { topDown: s0, bottomUp: s1 });
  }
  check('All Spaces is the bottom row and 收藏 sits right above it', s1.at(-1) === 'all' && s1.at(-2) === 'fav', s1);
  // 可滚动时两侧只露出各自贴边的那一段：自上而下的前 k 行 = 自下往上从底边数起的前 k 行。
  const a0 = keys(before.agents);
  const a1 = [...keys(after.agents)].reverse();
  const k = Math.min(a0.length, a1.length);
  check('sessions list mirrors the top-down list from the edge it rests on', k > 0 && JSON.stringify(a0.slice(0, k)) === JSON.stringify(a1.slice(0, k)), { topDownFromTop: a0.slice(0, k), bottomUpFromBottom: a1.slice(0, k) });
}

function checkRestsOnBottom(snap, label) {
  const vp = snap.agentsViewport;
  if (!check(`${label}: sessions viewport is present`, vp)) return;
  const scrollable = vp.scrollHeight > vp.clientHeight + 1;
  if (scrollable) {
    check(`${label}: a scrollable sessions list rests on its bottom edge`, near(vp.scrollTop + vp.clientHeight, vp.scrollHeight), vp);
  } else if (snap.agents.length) {
    const last = snap.agents.at(-1);
    check(`${label}: a short sessions list sits on the bottom edge with space above`, near(last.bottom, vp.bottom) && snap.agents[0].top >= vp.top - 1, { lastBottom: last.bottom, viewportBottom: vp.bottom });
  }
}

async function phaseSwitch(cdp) {
  let snap = await evaluate(cdp, SNAPSHOT);
  if (!snap.sidebarExpanded) throw new Error('precondition: expand the sidebar before running');
  if (snap.stored === JSON.stringify('bottomUp')) {
    await choose(cdp, TOP_DOWN);
    await sleep(400);
    snap = await evaluate(cdp, SNAPSHOT);
  }
  const before = snap;
  check('precondition: at least one space row and one session row are visible', before.spaces.length > 2 && before.agents.length > 0, { spaces: before.spaces.length, agents: before.agents.length });
  check('top-down baseline starts with All Spaces then 收藏', keys(before.spaces)[0] === 'all' && keys(before.spaces)[1] === 'fav', keys(before.spaces));

  const items = await choose(cdp, BOTTOM_UP);
  if (items) checkMenuOrder(items);
  await evaluate(cdp, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const early = await evaluate(cdp, SNAPSHOT);
  await sleep(400);
  const after = await evaluate(cdp, SNAPSHOT);

  const moved = early.agents.concat(early.spaces).filter((row) => {
    const later = after.agents.concat(after.spaces).find((r) => r.key === row.key);
    return later && !near(row.top, later.top, 0.5);
  });
  check('switching direction reloads in place without row-move animation', moved.length === 0, moved.slice(0, 5));
  checkMirror(before, after);
  checkRestsOnBottom(after, 'after switch');
  check('the selected space is kept', after.selectedSpace === before.selectedSpace, { before: before.selectedSpace, after: after.selectedSpace });
  check('the active session is kept', after.activeAgent === before.activeAgent, { before: before.activeAgent, after: after.activeAgent });
  check('the choice is saved as JSON under corral.sidebarOrder', after.stored === JSON.stringify('bottomUp'), after.stored);

  const reopened = await openViewMenu(cdp);
  if (reopened) {
    const bu = reopened.find((item) => item.label === BOTTOM_UP);
    check('the menu ticks 自下往上 after choosing it', bu?.hasCheckGlyph, reopened);
    const point = await center(cdp, menuItem(BOTTOM_UP));
    if (point) await leftClick(cdp, point);
    await sleep(400);
    const again = await evaluate(cdp, SNAPSHOT);
    check('choosing the ticked 自下往上 again changes nothing', JSON.stringify(keys(again.spaces)) === JSON.stringify(keys(after.spaces))
      && JSON.stringify(keys(again.agents)) === JSON.stringify(keys(after.agents)) && again.stored === after.stored);
    await closeMenu(cdp);
  }
  return { before, after };
}

async function phaseRestart(cdp) {
  const restored = await evaluate(cdp, SNAPSHOT);
  if (!restored.sidebarExpanded) throw new Error('precondition: expand the sidebar before running');
  check('after restart the saved direction is still bottomUp', restored.stored === JSON.stringify('bottomUp'), restored.stored);
  check('after restart All Spaces is still the bottom row with 收藏 above it', keys(restored.spaces).at(-1) === 'all' && keys(restored.spaces).at(-2) === 'fav', keys(restored.spaces));
  checkRestsOnBottom(restored, 'after restart');

  await choose(cdp, TOP_DOWN);
  await sleep(400);
  const back = await evaluate(cdp, SNAPSHOT);
  check('choosing 自上而下 puts All Spaces and 收藏 back on top', keys(back.spaces)[0] === 'all' && keys(back.spaces)[1] === 'fav', keys(back.spaces));
  check('choosing 自上而下 saves topDown', back.stored === JSON.stringify('topDown'), back.stored);
  check('the selected space survives the switch back', back.selectedSpace === restored.selectedSpace);
  check('the active session survives the switch back', back.activeAgent === restored.activeAgent);
  return { restored, back };
}

async function main() {
  const page = await findPage();
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  let snapshots;
  try {
    snapshots = phase === 'switch' ? await phaseSwitch(cdp) : await phaseRestart(cdp);
  } finally {
    cdp.close();
  }
  const failed = checks.filter((c) => !c.ok);
  const receipt = {
    schema: 'corral.windows.e2e.sidebar-bottom-up.v1',
    scenario: 'shared:sidebar/viewoptions (direction part)',
    phase,
    debugPort: port,
    page: { url: page.url || null, title: page.title || null },
    checks,
    snapshots,
    manualSteps: MANUAL_STEPS,
    verdict: failed.length ? 'FAIL' : 'PASS',
    capturedAtUtc: new Date().toISOString(),
  };
  writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  console.log(`${receipt.verdict} · ${checks.length - failed.length}/${checks.length} checks · ${output}`);
  for (const c of failed) console.log(`  FAIL ${c.name}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  writeFileSync(output, `${JSON.stringify({
    schema: 'corral.windows.e2e.sidebar-bottom-up.v1', phase, verdict: 'NOT-RUN', reason: error.message, checks,
    capturedAtUtc: new Date().toISOString(),
  }, null, 2)}\n`, { mode: 0o600 });
  console.error(`NOT-RUN · ${error.message}`);
  process.exitCode = 2;
});
