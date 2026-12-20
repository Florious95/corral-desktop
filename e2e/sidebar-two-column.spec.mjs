#!/usr/bin/env node
/**
 * PR-2 双列侧栏 · Windows 端到端脚本（延期执行：等所有者交付 Windows 环境后再跑）。
 *
 * 场景：视图选项场景（shared:sidebar/viewoptions）里的双列部分；契约：shared:sidebar/twocolumn。
 * 驱动方式沿用 scripts/windows-5090-client-e2e-gate.ps1：应用以 WebView2 远程调试端口启动，
 * 本脚本经 CDP 连接，用 Input.dispatchMouseEvent 发真实的左键点击，只读 DOM 与本机存储判定结果。
 * 不读凭据、不发终端输入、不改应用文件。
 *
 * 在 Windows 上执行（PowerShell，仓库根目录，先装好含 PR-1..PR-4 的新版本）：
 *   $dir = "$env:TEMP\corral-e2e-t2"; Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
 *   $env:WEBVIEW2_USER_DATA_FOLDER = "$dir\webview2"            # 一次性配置，本机存储从空开始
 *   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=19752'
 *   Start-Process '<安装目录>\Corral.exe'                          # 保持默认窗口大小（宽不小于 1100）
 *   node e2e/sidebar-two-column.spec.mjs --phase first-run --debug-port 19752 --output "$dir\first-run.json"
 *   # 完全退出应用后，用同样的两个环境变量重新启动，再跑：
 *   node e2e/sidebar-two-column.spec.mjs --phase after-restart --debug-port 19752 --output "$dir\after-restart.json"
 * 两个阶段退出码都为 0 才算通过；回执 JSON 逐条记录每项检查与实测值。
 *
 * 这条脚本不能证明：不同显示器缩放比例下卡片宽度相同；窄于 684 的回落（Windows 最小窗宽 1100，只在苹果端验）；
 * 对勾图形的像素样式（以菜单项内可见的图形判定打勾，截图留人工复核）。
 */
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import WebSocket from 'ws';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const port = Number(arg('--debug-port', '19752'));
const phase = arg('--phase');
const output = arg('--output');
const timeoutMs = Number(arg('--timeout-ms', '15000'));
if (!output || !['first-run', 'after-restart'].includes(phase) || !Number.isInteger(port)) {
  console.error('usage: --phase first-run|after-restart --output <file> [--debug-port 19752] [--timeout-ms 15000]');
  process.exit(2);
}

const KEY = 'corral.sidebarLayout';
const checks = [];
const startedAt = new Date().toISOString();
const check = (id, ok, detail = {}) => {
  checks.push({ id, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${JSON.stringify(detail)}`);
};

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
  send(method, params = {}) {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close() { this.ws.close(); }
}

async function pageTarget() {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && !String(t.url).startsWith('devtools:'));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* 应用还在启动 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no WebView2 page on debug port ${port}`);
}

// 页内只读助手：按可见文字、无障碍名称与几何判定，不依赖实现的类名。
const HELPERS = `(() => {
  // 可见＝有尺寸、未隐藏，且中心点真的命中它（被收起的侧栏裁掉、被菜单遮罩盖住都算不可见）。
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    if (!(r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0)) return false;
    const x = r.left + r.width / 2; const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
    const top = document.elementFromPoint(x, y);
    return !!top && (el.contains(top) || top.contains(el));
  };
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
  const left = () => window.innerWidth * 0.6;
  const leaves = (re) => [...document.querySelectorAll('body *')].filter((e) =>
    vis(e) && e.getBoundingClientRect().x < left() &&
    [...e.childNodes].some((n) => n.nodeType === 3 && re.test(n.textContent.trim())));
  const spacesHeader = () => leaves(/^Spaces$/)[0] || null;
  const agentsHeader = () => leaves(/^(收藏的 Agents|.+ 的 Agents|Agents)$/)[0] || null;
  const card = (h, other) => {
    let best = null;
    for (let el = h; el && el !== document.body; el = el.parentElement) {
      if (other && el.contains(other)) break;
      if (parseFloat(getComputedStyle(el).borderTopLeftRadius) >= 8) return el;
      best = el;
    }
    return best;
  };
  const aria = (label) => [...document.querySelectorAll('[aria-label]')].find((e) => e.getAttribute('aria-label') === label && vis(e)) || null;
  const arrow = (h) => {
    if (!h) return false;
    const hr = h.getBoundingClientRect();
    const scope = h.parentElement?.parentElement || h.parentElement;
    return [...(scope?.querySelectorAll('svg') || [])].some((s) => {
      const r = s.getBoundingClientRect();
      return vis(s) && r.right <= hr.left + 2 && r.bottom > hr.top - 4 && r.top < hr.bottom + 4;
    });
  };
  const agentsContent = () => [...document.querySelectorAll('[data-agent-key]')].some(vis) ||
    leaves(/^(这个空间还没有 Agent|会话由主机发现后会出现在这里)$/).length > 0;
  const spacesContent = () => leaves(/^All Spaces$/).length > 0;
  const menu = () => [...document.querySelectorAll('[role="menuitem"]')].filter(vis).map((e) => ({
    text: e.textContent.trim(), marked: [...e.querySelectorAll('svg')].some(vis), rect: rect(e),
  }));
  const state = () => {
    const s = spacesHeader(); const a = agentsHeader();
    const sc = s && card(s, a); const ac = a && card(a, s);
    return {
      width: window.innerWidth,
      stored: localStorage.getItem(${JSON.stringify(KEY)}),
      agentsOpenStored: localStorage.getItem('corral.agentsOpen'),
      spaces: s && rect(s), agents: a && rect(a), agentsTitle: a && a.textContent.trim(),
      spacesCard: sc && rect(sc), agentsCard: ac && rect(ac),
      sameCard: !!(sc && ac && sc === ac),
      spacesArrow: arrow(s), agentsArrow: arrow(a),
      agentsContent: agentsContent(), spacesContent: spacesContent(),
      viewOptions: aria('视图选项') && rect(aria('视图选项')),
      collapseBtn: aria('折叠侧栏') && rect(aria('折叠侧栏')),
      expandBtn: aria('展开侧栏') && rect(aria('展开侧栏')),
      menu: menu(),
    };
  };
  window.__t2e2e = { state, spacesHeader, agentsHeader, rect, aria };
  return true;
})()`;

let cdp;
async function evaluate(expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}
const state = async () => {
  await evaluate(HELPERS);
  return evaluate('window.__t2e2e.state()');
};
// 条件成立且相邻两次采样的几何完全相同才返回，避开侧栏宽度过渡（约 280 毫秒）中途的尺寸。
const geometry = (s) => JSON.stringify([s.spaces, s.agents, s.spacesCard, s.agentsCard, s.viewOptions]);
async function waitFor(desc, pred) {
  const deadline = Date.now() + timeoutMs;
  let last; let previous = null;
  while (Date.now() < deadline) {
    last = await state();
    if (pred(last) && previous !== null && geometry(last) === previous) return last;
    previous = pred(last) ? geometry(last) : null;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`timeout waiting for ${desc}: ${JSON.stringify(last)}`);
}
async function clickAt(r) {
  const x = r.x + r.w / 2; const y = r.y + r.h / 2;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}
const twoColumns = (s) => !!(s.spaces && s.agents && !s.sameCard && Math.abs(s.agents.y - s.spaces.y) < 12 &&
  s.agentsCard && s.spacesCard && s.agentsCard.x >= s.spacesCard.right);
const singleColumn = (s) => !!(s.spaces && s.agents && s.agents.y > s.spaces.y + 12 && Math.abs(s.agents.x - s.spaces.x) < 8);
async function openMenu() {
  const s = await waitFor('view options button', (v) => v.viewOptions);
  await clickAt(s.viewOptions);
  return waitFor('view options menu', (v) => v.menu.some((m) => m.text.endsWith('单列')) && v.menu.some((m) => m.text.endsWith('双列')));
}
async function choose(label) {
  const s = await openMenu();
  const item = s.menu.find((m) => m.text.endsWith(label));
  await clickAt(item.rect);
  return waitFor('menu closed', (v) => !v.menu.some((m) => m.text.endsWith(label)));
}
const marks = (s) => Object.fromEntries(['单列', '双列'].map((l) => [l, !!s.menu.find((m) => m.text.endsWith(l))?.marked]));

async function firstRun() {
  let s = await waitFor('sidebar headers', (v) => v.spaces && v.agents);
  check('window-at-least-1100', s.width >= 1100, { width: s.width });
  check('view-options-left-of-collapse', s.viewOptions && s.collapseBtn && s.viewOptions.right <= s.collapseBtn.x &&
    Math.abs(s.viewOptions.y - s.collapseBtn.y) < 10, { viewOptions: s.viewOptions, collapse: s.collapseBtn });
  check('default-single-column', singleColumn(s), { spaces: s.spaces, agents: s.agents });
  check('default-preference-absent-or-single', s.stored === null || s.stored === '"singleColumn"', { stored: s.stored });

  s = await openMenu();
  check('menu-lists-single-and-two-column', ['单列', '双列'].every((l) => s.menu.some((m) => m.text.endsWith(l))), { menu: s.menu.map((m) => m.text) });
  check('default-check-on-single-column', marks(s)['单列'] && !marks(s)['双列'], marks(s));
  const before = s.stored;
  await clickAt(s.menu.find((m) => m.text.endsWith('单列')).rect);
  s = await waitFor('menu closed', (v) => !v.menu.length);
  check('choosing-the-checked-item-does-nothing', singleColumn(s) && s.stored === before, { stored: s.stored, before });

  // 单列下先折叠会话分组，用来核对切回单列后折叠状态恢复。
  if (s.agentsContent) {
    await clickAt(s.agents);
    s = await waitFor('agents group folded', (v) => !v.agentsContent);
  }
  check('agents-group-folded-in-single-column', !s.agentsContent && s.agentsArrow, { agentsArrow: s.agentsArrow });
  const foldStored = s.agentsOpenStored;

  s = await choose('双列');
  s = await waitFor('two columns', twoColumns);
  check('two-cards-side-by-side', twoColumns(s), { spacesCard: s.spacesCard, agentsCard: s.agentsCard });
  check('two-cards-equal-width', Math.abs(s.spacesCard.w - s.agentsCard.w) <= 0.5, { spaces: s.spacesCard.w, agents: s.agentsCard.w });
  check('cards-are-274-at-windows-widths', Math.round(s.spacesCard.w) === 274 && Math.round(s.agentsCard.w) === 274, { spaces: s.spacesCard.w, agents: s.agentsCard.w });
  check('six-pixel-canvas-between-cards', Math.abs(s.agentsCard.x - s.spacesCard.right - 6) <= 0.5, { gap: s.agentsCard.x - s.spacesCard.right });
  check('preference-saved-as-two-column', s.stored === '"twoColumn"', { stored: s.stored });
  check('second-card-title', /^(收藏的 Agents|.+ 的 Agents|Agents)$/.test(s.agentsTitle || ''), { title: s.agentsTitle });
  check('both-groups-expanded-without-arrows', s.agentsContent && s.spacesContent && !s.spacesArrow && !s.agentsArrow,
    { agentsContent: s.agentsContent, spacesContent: s.spacesContent, spacesArrow: s.spacesArrow, agentsArrow: s.agentsArrow });

  await clickAt(s.spaces);
  await clickAt(s.agents);
  await new Promise((r) => setTimeout(r, 400));
  s = await state();
  check('headers-do-not-fold-in-two-columns', s.agentsContent && s.spacesContent && s.agentsOpenStored === foldStored,
    { agentsContent: s.agentsContent, spacesContent: s.spacesContent, agentsOpenStored: s.agentsOpenStored, foldStored });

  s = await openMenu();
  check('check-moves-to-two-column', marks(s)['双列'] && !marks(s)['单列'], marks(s));
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  s = await state();
  if (s.menu.length) { // 菜单不响应退出键时点空白处关闭
    await clickAt({ x: s.width - 40, y: 200, w: 1, h: 1 });
    s = await waitFor('menu closed', (v) => !v.menu.length);
  }

  await clickAt(s.collapseBtn);
  s = await waitFor('sidebar collapsed', (v) => !v.spaces && !v.agents);
  check('collapse-hides-both-cards-and-the-menu-button', !s.spaces && !s.agents && !s.viewOptions, { viewOptions: s.viewOptions });
  await clickAt(s.expandBtn);
  s = await waitFor('sidebar expanded', twoColumns);
  check('expand-restores-two-columns', twoColumns(s), { spacesCard: s.spacesCard, agentsCard: s.agentsCard });

  s = await choose('单列');
  s = await waitFor('single column', singleColumn);
  check('back-to-single-column', singleColumn(s) && s.stored === '"singleColumn"', { stored: s.stored });
  check('fold-restored-with-arrows', !s.agentsContent && s.agentsArrow && s.spacesArrow,
    { agentsContent: s.agentsContent, agentsArrow: s.agentsArrow, spacesArrow: s.spacesArrow });

  s = await choose('双列');
  s = await waitFor('two columns before restart', twoColumns);
  check('two-columns-left-for-restart', twoColumns(s) && s.stored === '"twoColumn"', { stored: s.stored });
}

async function afterRestart() {
  let s = await waitFor('sidebar headers', (v) => v.spaces && v.agents);
  check('two-columns-survive-restart', twoColumns(s) && s.stored === '"twoColumn"', { stored: s.stored, spacesCard: s.spacesCard, agentsCard: s.agentsCard });
  s = await openMenu();
  check('check-on-two-column-after-restart', marks(s)['双列'] && !marks(s)['单列'], marks(s));
  await clickAt(s.menu.find((m) => m.text.endsWith('单列')).rect);
  s = await waitFor('single column', singleColumn);
  check('single-column-restores-the-fold-kept-across-restart', singleColumn(s) && !s.agentsContent && s.agentsArrow && s.stored === '"singleColumn"',
    { stored: s.stored, agentsContent: s.agentsContent, agentsArrow: s.agentsArrow });
}

let failure = null;
try {
  cdp = new Cdp(await pageTarget());
  await cdp.open;
  await cdp.send('Runtime.enable');
  if (phase === 'first-run') await firstRun();
  else await afterRestart();
} catch (error) {
  failure = String(error?.stack || error);
  console.error(failure);
} finally {
  cdp?.close();
}
const ok = !failure && checks.length > 0 && checks.every((c) => c.ok);
writeFileSync(output, `${JSON.stringify({ script: 'e2e/sidebar-two-column.spec.mjs', phase, port, startedAt, finishedAt: new Date().toISOString(), ok, failure, checks }, null, 2)}\n`);
process.exit(ok ? 0 : 1);
