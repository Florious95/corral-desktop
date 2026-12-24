import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  SPLIT_GAP_PX,
  MIN_PANE_W,
  MIN_PANE_H,
  projectLayout,
  project,
  getSubtreeMinSize,
  computeSplitRatioFromCoord,
  computeSplitRatioFromDelta,
  updateNodeRatio,
  updateSplitRatio,
  createMultiWorkspace,
  serializeWorkspace,
  deserializeWorkspace,
  dropNode,
} from '../src/lib/workspaceLayout.js';
import * as app from './stage1-app-fixture.js';
import { R, S, uid, rows, catalog } from './stage1-v2-wire-fixture.js';

test('Issue #271: SPLIT_GAP_PX is exactly 6 and projectLayout generates gap-exact geometry and resizers', () => {
  assert.equal(SPLIT_GAP_PX, 6, 'Shared split gap must be exactly 6px');

  const rect = { x: 0, y: 0, w: 1000, h: 600 };
  const singleTree = { kind: 'leaf', uid: 'pane-single' };
  const singleResult = projectLayout(singleTree, rect, SPLIT_GAP_PX);

  // Single pane: no resizers, edge-to-edge
  assert.equal(singleResult.resizers.length, 0);
  assert.deepEqual(singleResult.panes['pane-single'], { x: 0, y: 0, w: 1000, h: 600 });

  // Two horizontal panes (x-axis split):
  const twoPanesTree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'left' },
    second: { kind: 'leaf', uid: 'right' },
  };

  const twoResult = projectLayout(twoPanesTree, rect, SPLIT_GAP_PX);
  assert.equal(twoResult.resizers.length, 1);

  const leftPane = twoResult.panes.left;
  const rightPane = twoResult.panes.right;
  const resizer = twoResult.resizers[0];

  // usable = 1000 - 6 = 994; first = floor(994 * 0.5) = 497; second = 497
  assert.deepEqual(leftPane, { x: 0, y: 0, w: 497, h: 600 });
  assert.deepEqual(resizer.rect, { x: 497, y: 0, w: 6, h: 600 });
  assert.deepEqual(rightPane, { x: 503, y: 0, w: 497, h: 600 });
  assert.equal(resizer.axis, 'x');
  assert.equal(resizer.path, 'root');

  // Verify gap continuity: left.right == resizer.left, resizer.right == right.left
  assert.equal(leftPane.x + leftPane.w, resizer.rect.x);
  assert.equal(resizer.rect.x + resizer.rect.w, rightPane.x);
  assert.equal(rightPane.x + rightPane.w, rect.w);

  // Two vertical panes (y-axis split):
  const vTree = {
    kind: 'split',
    axis: 'y',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'top' },
    second: { kind: 'leaf', uid: 'bottom' },
  };
  const vResult = projectLayout(vTree, rect, SPLIT_GAP_PX);
  assert.equal(vResult.resizers.length, 1);
  const topPane = vResult.panes.top;
  const bottomPane = vResult.panes.bottom;
  const vResizer = vResult.resizers[0];

  // usable = 600 - 6 = 594; first = floor(594 * 0.5) = 297; second = 297
  assert.deepEqual(topPane, { x: 0, y: 0, w: 1000, h: 297 });
  assert.deepEqual(vResizer.rect, { x: 0, y: 297, w: 1000, h: 6 });
  assert.deepEqual(bottomPane, { x: 0, y: 303, w: 1000, h: 297 });
  assert.equal(vResizer.axis, 'y');
});

test('Issue #272: updateNodeRatio and updateSplitRatio update specific split ratios without mutating unrelated nodes', () => {
  // Tree: left | (top / bottom)
  const tree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'left' },
    second: {
      kind: 'split',
      axis: 'y',
      ratio: 0.5,
      first: { kind: 'leaf', uid: 'top' },
      second: { kind: 'leaf', uid: 'bottom' },
    },
  };

  // 1. Update root ratio
  const updatedRoot = updateNodeRatio(tree, [], 0.65);
  assert.equal(updatedRoot.ratio, 0.65);
  assert.equal(updatedRoot.second.ratio, 0.5, 'Child split ratio must remain unchanged');

  // 2. Update child split ratio
  const updatedChild = updateNodeRatio(tree, ['second'], 0.35);
  assert.equal(updatedChild.ratio, 0.5, 'Root ratio must remain unchanged');
  assert.equal(updatedChild.second.ratio, 0.35);

  // 3. updateSplitRatio updates active tab root and state.root cleanly
  let mw = createMultiWorkspace({
    tabs: [
      { id: 'tab-1', uid: 'tab-1', root: tree, activeUid: 'left' },
      { id: 'tab-2', uid: 'tab-2', root: { kind: 'leaf', uid: 'other' }, activeUid: 'other' },
    ],
    activeTabId: 'tab-1',
  });

  mw = updateSplitRatio(mw, { tabId: 'tab-1', path: 'root', ratio: 0.72 });
  const activeTab = mw.tabs.find((t) => t.id === 'tab-1');
  assert.equal(activeTab.root.ratio, 0.72);
  assert.equal(mw.root.ratio, 0.72);

  // tab-2 must not be affected
  const otherTab = mw.tabs.find((t) => t.id === 'tab-2');
  assert.equal(otherTab.root.kind, 'leaf');
});

test('Issue #272: customized split ratios survive serialization and persistence round-trip', () => {
  const tree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.68,
    first: { kind: 'leaf', uid: 'pane-a' },
    second: { kind: 'leaf', uid: 'pane-b' },
  };

  const mw = createMultiWorkspace({
    tabs: [{ id: 'tab-1', uid: 'tab-1', root: tree, activeUid: 'pane-a' }],
    activeTabId: 'tab-1',
  });

  const serialized = serializeWorkspace(mw);
  const deserialized = deserializeWorkspace(serialized);

  assert.equal(deserialized.root.ratio, 0.68, 'Ratio must survive serialization');
  const restoredTab = deserialized.tabs.find((t) => t.id === 'tab-1');
  assert.equal(restoredTab.root.ratio, 0.68, 'Tab root ratio must survive serialization');
});

test('Issue #271 & #272: SplitPanes component and terminal.css source contracts', async () => {
  const [splitPanesJsx, terminalCss, appJsx, tokensCss] = await Promise.all([
    readFile(new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/terminal/terminal.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/styles/tokens.css', import.meta.url), 'utf8'),
  ]);

  // 1. SplitPanes declares 6px gap and renders resizer handles
  assert.match(splitPanesJsx, /SPLIT_GAP_PX/);
  assert.match(splitPanesJsx, /className=\{`split-resizer/);
  assert.match(splitPanesJsx, /role="separator"/);
  assert.match(splitPanesJsx, /data-axis=\{r\.axis\}/);
  assert.match(splitPanesJsx, /setPointerCapture/);
  assert.match(splitPanesJsx, /releasePointerCapture/);

  // 2. CSS declares split-resizer with col-resize and row-resize and a 6px dimension (literal or the 6px gutter token)
  assert.match(terminalCss, /\.split-resizer\[data-axis="x"\]\s*\{[^}]*cursor:\s*col-resize;[^}]*width:\s*(?:6px|var\(--card-gutter\));/);
  assert.match(terminalCss, /\.split-resizer\[data-axis="y"\]\s*\{[^}]*cursor:\s*row-resize;[^}]*height:\s*(?:6px|var\(--card-gutter\));/);
  if (/var\(--card-gutter\)/.test(terminalCss)) assert.match(tokensCss, /--card-gutter:\s*6px;/);
  // a hover state reveals the divider (hairline and grip)
  assert.match(terminalCss, /\.split-resizer(?:\[[^\]]*\])?(?::hover|:is\([^)]*:hover[^)]*\))/);

  // 3. App passes onSplitResize callback to SplitPanes with cross-tab fence
  assert.match(appJsx, /handleSplitResize/);
  assert.match(appJsx, /updateSplitRatio/);
  assert.match(appJsx, /onSplitResize=\{handleSplitResize\}/);
  assert.match(appJsx, /if\s*\(tabId\s*&&\s*prev\.activeTabId\s*&&\s*tabId\s*!==\s*prev\.activeTabId\)\s*\{\s*return\s*prev;\s*\}/);
});

test('PR #274 精修 1: handleResizerPointerMove 零强制重排 (Layout Thrashing 消除)', async () => {
  const splitPanesJsx = await readFile(
    new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url),
    'utf8'
  );

  // 提取 handleResizerPointerMove 函数体
  const moveMatch = splitPanesJsx.match(/const handleResizerPointerMove = useCallback\([\s\S]*?\}, \[[^\]]*\]\);/);
  assert.ok(moveMatch, 'handleResizerPointerMove must exist');
  const moveBody = moveMatch[0];

  // 严禁在 pointermove 过程中调用 getBoundingClientRect()
  assert.doesNotMatch(
    moveBody,
    /getBoundingClientRect/,
    'handleResizerPointerMove must NEVER call getBoundingClientRect() (zero forced reflow)'
  );

  // pointerdown 一次性缓存 stageLeft / stageTop
  assert.match(
    splitPanesJsx,
    /stageLeft:\s*stageRect\.left,\s*stageTop:\s*stageRect\.top/,
    'handleResizerPointerDown must cache stageLeft and stageTop once'
  );
});

test('PR #274 精修 2: getSubtreeMinSize 递归叶子下限保护三列及垂直嵌套不被压瘪', () => {
  // 1. 三列横向嵌套：A | (B | C)
  const threeColsTree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'col-A' },
    second: {
      kind: 'split',
      axis: 'x',
      ratio: 0.5,
      first: { kind: 'leaf', uid: 'col-B' },
      second: { kind: 'leaf', uid: 'col-C' },
    },
  };

  // 单叶宽度必须 >= 120px
  assert.equal(getSubtreeMinSize(threeColsTree.first, 'x', 6), 120);

  // 内层包含 2 片叶子，总最小宽度 = 120 + 6 + 120 = 246px
  const secondMinW = getSubtreeMinSize(threeColsTree.second, 'x', 6);
  assert.equal(secondMinW, 246);

  // projectLayout 携带 minFirst 和 minSecond
  const layout = projectLayout(threeColsTree, { x: 0, y: 0, w: 1000, h: 600 }, 6);
  assert.equal(layout.resizers.length, 2);
  const outerResizer = layout.resizers[0];
  assert.equal(outerResizer.minFirst, 120);
  assert.equal(outerResizer.minSecond, 246);

  // 当把外层 resizer 拖至极限 (maxFirst = 1000 - 6 - 246 = 748) 时，内层两叶均保持 >= 120px
  const squeezedTree = {
    ...threeColsTree,
    ratio: 748 / (1000 - 6),
  };
  const squeezedLayout = projectLayout(squeezedTree, { x: 0, y: 0, w: 1000, h: 600 }, 6);
  assert.ok(squeezedLayout.panes['col-A'].w >= 120, 'Col A >= 120px');
  assert.ok(squeezedLayout.panes['col-B'].w >= 120, 'Col B >= 120px (never 57px!)');
  assert.ok(squeezedLayout.panes['col-C'].w >= 120, 'Col C >= 120px (never 58px!)');

  // 2. 垂直嵌套：A | (B / C)
  const verticalNestedTree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'left' },
    second: {
      kind: 'split',
      axis: 'y',
      ratio: 0.5,
      first: { kind: 'leaf', uid: 'top' },
      second: { kind: 'leaf', uid: 'bottom' },
    },
  };

  const vSubtreeMinH = getSubtreeMinSize(verticalNestedTree.second, 'y', 6);
  assert.equal(vSubtreeMinH, 60 + 6 + 60, 'Vertical two-leaf subtree min height = 126px');

  const vLayout = projectLayout(verticalNestedTree, { x: 0, y: 0, w: 1000, h: 600 }, 6);
  const innerResizer = vLayout.resizers.find((r) => r.axis === 'y');
  assert.ok(innerResizer);
  assert.equal(innerResizer.minFirst, 60);
  assert.equal(innerResizer.minSecond, 60);
});

test('PR #274 精修 3 & 4: 跨 Tab 误写阻断与 Escape 键即时取消拖拽', async () => {
  const splitPanesJsx = await readFile(
    new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url),
    'utf8'
  );

  // 1. 跨 Tab 锁定与检测
  assert.match(splitPanesJsx, /startTabId\s*=\s*activeTabId/);
  assert.match(splitPanesJsx, /resizerDragRef\.current\.startTabId\s*!==\s*activeTabId/);
  assert.match(splitPanesJsx, /startTabId\s*&&\s*currentActiveId\s*&&\s*startTabId\s*!==\s*currentActiveId/);

  // 2. 支持 Escape 键即时取消拖拽
  assert.match(splitPanesJsx, /e\.key\s*===\s*'Escape'/);
  assert.match(splitPanesJsx, /cancelDrag\(\)/);
  assert.match(splitPanesJsx, /window\.addEventListener\('keydown',\s*handleKeyDown,\s*true\)/);
});

test('PR #274 终极微调 1: pointerup 松手终态坐标参与最后一次计算', async () => {
  const splitPanesJsx = await readFile(
    new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url),
    'utf8'
  );

  // 提取 handleResizerPointerUp 函数体
  const upMatch = splitPanesJsx.match(/const handleResizerPointerUp = useCallback\([\s\S]*?\}, \[[^\]]*\]\);/);
  assert.ok(upMatch, 'handleResizerPointerUp must exist');
  const upBody = upMatch[0];

  // pointerup 必须读取事件自身的 clientX / clientY 并参与最终计算
  assert.match(
    upBody,
    /clientCoord\s*=\s*isX\s*\?\s*e\.clientX\s*:\s*e\.clientY/,
    'handleResizerPointerUp must read e.clientX / e.clientY from release event'
  );
  assert.match(
    upBody,
    /computeSplitRatioFromDelta\s*\(\s*drag\.resizer,\s*clientCoord,\s*drag\.startCoord,\s*drag\.startFirstPx,\s*drag\.startRatio,\s*SPLIT_GAP_PX\s*\)/,
    'handleResizerPointerUp must compute finalRatio from release coordinates before submitting'
  );
});

test('PR #274 终极微调 2: 1200px 舞台拖至极限严格 >= 120px (零 119px 舍入误差)', () => {
  // 模拟 1200px 舞台两分屏，极限拖拽至最左侧
  const stageRect = { x: 0, y: 0, w: 1200, h: 600 };
  const tree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'pane-left' },
    second: { kind: 'leaf', uid: 'pane-right' },
  };

  const initialLayout = projectLayout(tree, stageRect, 6);
  const resizer = initialLayout.resizers[0];
  assert.ok(resizer);

  // 1. 模拟指针拖拽到极端左侧 (clientX = 50, stageLeft = 0)
  const ratioAtLeftLimit = computeSplitRatioFromCoord(resizer, 50, 0, 6);
  // 可用宽度 1200 - 6 = 1194; 门限 120px
  // 120 / 1194 = 0.1005025... 四舍五入会变成 0.1005 (1194 * 0.1005 = 119.997 -> floor 119px)
  // computeSplitRatioFromCoord 必须向上取整为 0.1006，确保 Math.floor 结果严格 >= 120
  assert.ok(ratioAtLeftLimit >= 120 / (1200 - 6), 'Ratio must be at least 120 / 1194');
  const computedFirstSize = Math.floor((1200 - 6) * ratioAtLeftLimit);
  assert.ok(computedFirstSize >= 120, `computedFirstSize (${computedFirstSize}) must be strictly >= 120px`);

  // 2. 将此极限 ratio 代入 projectLayout，验证最终渲染像素绝对不出现 119px
  const limitTree = { ...tree, ratio: ratioAtLeftLimit };
  const limitLayout = projectLayout(limitTree, stageRect, 6);
  assert.ok(
    limitLayout.panes['pane-left'].w >= 120,
    `pane-left width (${limitLayout.panes['pane-left'].w}) must be strictly >= 120px (never 119px!)`
  );
  assert.ok(
    limitLayout.panes['pane-right'].w >= 120,
    `pane-right width (${limitLayout.panes['pane-right'].w}) must be strictly >= 120px`
  );

  // 3. 模拟即便传入历史遗留的 0.1005 欠切比例，projectLayout 内部兜底依然强制恢复至 >= 120px
  const legacyUnderflowTree = { ...tree, ratio: 0.1005 };
  const legacyLayout = projectLayout(legacyUnderflowTree, stageRect, 6);
  assert.ok(
    legacyLayout.panes['pane-left'].w >= 120,
    `Legacy underflow ratio 0.1005 must be clamped to >= 120px by projectLayout (got ${legacyLayout.panes['pane-left'].w})`
  );
  assert.ok(
    legacyLayout.panes['pane-right'].w >= 120,
    `pane-right must remain >= 120px (got ${legacyLayout.panes['pane-right'].w})`
  );
});

test('PR #274 终极攻坚 1: 原地点击与轴向正交移动零漂移保护（R4 终审 1）', async () => {
  const splitPanesJsx = await readFile(
    new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url),
    'utf8'
  );

  // 1. pointerdown 记录轴向起点坐标与第一块像素宽度
  assert.match(splitPanesJsx, /startX\s*=\s*e\.clientX/);
  assert.match(splitPanesJsx, /startY\s*=\s*e\.clientY/);
  assert.match(splitPanesJsx, /startCoord\s*=\s*isX\s*\?\s*startX\s*:\s*startY/);
  assert.match(splitPanesJsx, /startFirstPx\s*=\s*isX\s*\?\s*\(resizer\.rect\.x\s*-\s*resizer\.parentRect\.x\)/);

  // 2. pointerup 仅在整数像素产生真实改变 (changed === true && finalRatio !== startRatio) 时才提交
  assert.match(
    splitPanesJsx,
    /if\s*\(changed\s*&&\s*finalRatio\s*!==\s*startRatio\s*&&\s*onSplitResize\)/
  );

  // 3. 算法验证：模拟在 6px 手柄左边缘 0.5px 处按下，沿垂直方向移动 20px（水平位移严格为 0）
  const stageRect = { x: 0, y: 0, w: 1000, h: 600 };
  const tree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'pane-left' },
    second: { kind: 'leaf', uid: 'pane-right' },
  };
  const layout = projectLayout(tree, stageRect, 6);
  const resizer = layout.resizers[0];
  assert.ok(resizer);

  // 手柄 x = 497..503, 按在 497.5px 处
  const pressX = resizer.rect.x + 0.5;
  const startFirstPx = resizer.rect.x - resizer.parentRect.x; // 497
  assert.equal(startFirstPx, 497);

  // 只在 Y 轴移动 20px，X 轴 currentX 仍为 pressX（delta = 0）
  const orthoMove = computeSplitRatioFromDelta(resizer, pressX, pressX, startFirstPx, 0.5, 6);
  assert.equal(orthoMove.changed, false, 'Perpendicular move must report changed: false');
  assert.equal(orthoMove.ratio, 0.5, 'Perpendicular move must strictly preserve 0.5 (zero 0.4982 drift)');
  assert.equal(orthoMove.firstPx, 497);

  // 真实水平移动 10px
  const realMove = computeSplitRatioFromDelta(resizer, pressX + 10, pressX, startFirstPx, 0.5, 6);
  assert.equal(realMove.changed, true);
  assert.equal(realMove.firstPx, 507);
  assert.notEqual(realMove.ratio, 0.5);
  // 验证反算投影为精确 507px
  assert.equal(Math.floor((1000 - 6) * realMove.ratio), 507);
});

for (const [label, disturb, after] of [
  ['窗口 Resize', (f) => f.win.emit('resize'), 0.5],
  ['舞台尺寸突变', (f) => { f.stageEl.clientWidth = 800; f.measure(f.stageEl); }, 0.5],
  ['外部 root 突变', (f) => f.stage().onSplitResize({ tabId: 'tab-one', path: 'root', ratio: 0.3, startRoot: f.stage().root }), 0.3],
  ['切换标签再切回', (f, s) => { f.bar().onSelectTab('tab-two'); s.render(); f.bar().onSelectTab('tab-one'); }, 0.5],
  ['打开预览再回到标签', (f, s) => { f.side().onOpenAgent(uid('B', S)); s.render(); assert.equal(f.stage().previewUid, uid('B', S)); f.bar().onSelectTab('tab-one'); }, 0.5],
  ['舞台报告相同尺寸（不取消）', (f) => f.measure(f.stageEl), null],
]) {
  test(`PR #274 终极攻坚 2 & R4 终审 2: ${label}${after === null ? '' : '即时清理活动手势与预览（取消过期预览）'}`, async (t) => {
    const [A, B] = [uid('A'), uid('B')];
    const f = await app.fixture(t, { layout: app.setup([app.tab('one', app.split(app.leaf(A), app.leaf(B), 0.5), A), app.tab('two', app.leaf(A))]) });
    f.auth('A', [catalog(rows([R]))]);
    f.auth('B', [catalog(rows([R, S]))]);
    await f.catalogVisible(A);
    await f.catalogVisible(uid('B', S));
    const s = app.stageOf(f);
    const left = () => parseFloat(s.sep().style.left);
    const [start, idle] = [left(), s.sep().className];
    const saved = () => f.dataOf().tabs[0].root.ratio;
    s.sep().onPointerDown(app.evt(start, 180));
    s.render();
    s.sep().onPointerMove(app.evt(start + 108, 180));
    f.flushRaf();
    s.render();
    assert.equal(left(), start + 108, 'the preview follows the pointer');
    assert.notEqual(s.sep().className, idle, 'the held divider looks held');

    disturb(f, s);
    s.render();
    if (after === null) {
      assert.equal(left(), start + 108, 'the same size again leaves the drag alone');
      s.sep().onPointerUp(app.evt(start + 108, 180));
      s.render();
      assert.notEqual(saved(), 0.5);
      return;
    }
    const expected = projectLayout(f.stage().root, { x: 0, y: 0, w: f.stageEl.clientWidth, h: 500 }, SPLIT_GAP_PX).resizers[0].rect.x;
    assert.equal(left(), expected, 'back on the real layout');
    assert.equal(s.sep().className, idle);
    if (after !== 0.5) {
      // The real root changed: not one commit may still show the preview of the old one.
      assert.deepEqual([...new Set(s.seps().map((x) => parseFloat(x.style.left)))], [expected]);
      assert.deepEqual([...new Set(s.seps().map((x) => x.className))], [idle]);
    }
    s.sep().onPointerMove(app.evt(start + 150, 180));
    f.flushRaf();
    s.sep().onPointerUp(app.evt(start + 150, 180));
    s.render();
    assert.equal(left(), expected, 'the abandoned gesture moves nothing more');
    assert.equal(saved(), after, 'and saves nothing');
  });
}

test('PR #274 终极攻坚 3: 拖拽期间根树漂移保护（Root Drift Guard）', () => {
  const initialRoot = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'pane-1' },
    second: { kind: 'leaf', uid: 'pane-2' },
  };

  const ws = createMultiWorkspace({
    tabs: [{ id: 'tab-1', uid: 'tab-1', root: initialRoot, activeUid: 'pane-1' }],
    activeTabId: 'tab-1',
  });

  const tabRoot = ws.tabs[0].root;
  assert.ok(tabRoot);

  // 1. 根树一致时，允许安全更新
  const normalUpdated = updateSplitRatio(ws, {
    tabId: 'tab-1',
    path: 'root',
    ratio: 0.65,
    startRoot: tabRoot,
  });
  assert.equal(normalUpdated.root.ratio, 0.65);

  // 2. 根树被外部改变（如关闭分屏或新分屏）产生漂移时，坚决拒绝污染新树
  const driftedRoot = {
    kind: 'split',
    axis: 'y',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'pane-1' },
    second: { kind: 'leaf', uid: 'pane-3' },
  };
  const wsWithDriftedTree = {
    ...ws,
    tabs: [{ id: 'tab-1', uid: 'tab-1', root: driftedRoot, activeUid: 'pane-1' }],
    root: driftedRoot,
  };

  const rejectedUpdate = updateSplitRatio(wsWithDriftedTree, {
    tabId: 'tab-1',
    path: 'root',
    ratio: 0.72,
    startRoot: tabRoot, // 试图用旧树手势写入新树
  });

  // 必须完全原样返回，新树未受任何污染
  assert.equal(rejectedUpdate, wsWithDriftedTree);
  assert.equal(rejectedUpdate.root.ratio, 0.5);
});

test('PR #274 R5 终审 1: 拖拽手柄拉出后移回初始坐标，预览即刻复原回起点状态', async () => {
  const splitPanesJsx = await readFile(
    new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url),
    'utf8'
  );

  // 1. handleResizerPointerMove 不因为 changed === false 提前拦截回退到起点的预览更新
  assert.match(
    splitPanesJsx,
    /if\s*\(firstPx\s*===\s*drag\.currentFirstPx\)\s*return;/
  );

  // 2. 移回起点 (firstPx === drag.startFirstPx) 时，将预览恢复为 baseRoot
  assert.match(
    splitPanesJsx,
    /const updated = \(firstPx === drag\.startFirstPx\)\s*\?\s*drag\.baseRoot\s*:\s*updateNodeRatio/
  );
});

test('PR #274 R5 终审 2: 狭窄舞台空间不足时零位移/微小手势严格保留原始 ratio (零 0.3279 截断)', () => {
  // 构造三列极端狭窄舞台：总宽度仅 300px，而三列叶子最小尺寸需求为 120 + 6 + 120 + 6 + 120 = 378px
  const narrowRect = { x: 0, y: 0, w: 300, h: 600 };
  const tree = {
    kind: 'split',
    axis: 'x',
    ratio: 0.5,
    first: { kind: 'leaf', uid: 'col-A' },
    second: {
      kind: 'split',
      axis: 'x',
      ratio: 0.5,
      first: { kind: 'leaf', uid: 'col-B' },
      second: { kind: 'leaf', uid: 'col-C' },
    },
  };

  const layout = projectLayout(tree, narrowRect, 6);
  const outerResizer = layout.resizers[0];
  assert.ok(outerResizer);
  // minFirst = 120, minSecond = 246 -> sumMin = 366 > usable (294)
  assert.ok(outerResizer.parentRect.w - 6 < outerResizer.minFirst + outerResizer.minSecond);

  // 在零位移或微小移动时计算 ratio
  const startFirstPx = outerResizer.rect.x - outerResizer.parentRect.x;
  const zeroMove = computeSplitRatioFromDelta(outerResizer, 100, 100, startFirstPx, 0.5, 6);

  // 绝不能被截断计算为 120 / 366 = 0.3279！必须严格保留 0.5，且 changed 为 false
  assert.equal(zeroMove.ratio, 0.5, 'Must preserve original ratio 0.5 in narrow stage (never 0.3279!)');
  assert.equal(zeroMove.changed, false, 'Changed must be false so no resize action is committed');
});

// ——— S01-A: native SplitLayout geometry (structural minimum, gutter-aware projection and inverse) ———

const leaf = (uid) => ({ kind: 'leaf', uid });
const split = (axis, ratio, first, second) => ({ kind: 'split', axis, ratio, first, second });

test('S01-A: three columns dropped into a row share the room within 1px at every stage width', () => {
  // Exactly as splitSessionInActiveTab builds it from the sidebar: B dropped right of A, then C right of B.
  const tree = dropNode(dropNode(leaf('A'), 'B', 'A', 'right'), 'C', 'B', 'right');
  assert.equal(tree.ratio, 1 / 3);
  assert.equal(tree.second.ratio, 1 / 2);
  assert.deepEqual([tree.first.uid, tree.second.first.uid, tree.second.second.uid], ['A', 'B', 'C']);

  // The plan's fixture: 900 wide gives 296 | 296 | 296 (previously 298 | 295 | 295).
  const at900 = projectLayout(tree, { x: 0, y: 0, w: 900, h: 600 }, SPLIT_GAP_PX).panes;
  assert.deepEqual([at900.A, at900.B, at900.C].map((p) => [p.x, p.w]), [[0, 296], [302, 296], [604, 296]]);

  for (let w = 800; w <= 1400; w++) {
    const p = projectLayout(tree, { x: 0, y: 0, w, h: 600 }, SPLIT_GAP_PX).panes;
    const widths = [p.A.w, p.B.w, p.C.w];
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `width ${w}: ${widths.join('/')}`);
    assert.equal(p.B.x, p.A.x + p.A.w + 6, `width ${w}: A→B gutter`);
    assert.equal(p.C.x, p.B.x + p.B.w + 6, `width ${w}: B→C gutter`);
    assert.equal(p.C.x + p.C.w, w, `width ${w}: right edge`);
  }

  // Four equal columns from the same rebalance (ratios 1/4, 1/3, 1/2) stay within 1px too.
  const four = dropNode(tree, 'D', 'C', 'right');
  for (const w of [900, 1001, 1234]) {
    const p = projectLayout(four, { x: 0, y: 0, w, h: 600 }, SPLIT_GAP_PX).panes;
    const widths = ['A', 'B', 'C', 'D'].map((uid) => p[uid].w);
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `four columns at ${w}: ${widths.join('/')}`);
  }
});

test('S01-A: structural minimum is independent of child ratios', () => {
  const inner = split('x', 0.25, leaf('B'), leaf('C'));
  const tree = split('x', 0.2, leaf('A'), inner);
  assert.equal(getSubtreeMinSize(inner, 'x'), 246, '120 + 6 + 120, not ceil(120 / .25) + 6');
  assert.equal(getSubtreeMinSize(tree, 'x'), 372, '3 × 120 + 2 × 6');
  assert.equal(getSubtreeMinSize(split('x', 0.9, leaf('A'), inner), 'x'), 372, 'same structure, same minimum');
  // Cross axis: the larger child; same axis on y: sums with gaps, whatever the ratios.
  assert.equal(getSubtreeMinSize(split('x', 0.5, leaf('A'), split('y', 0.25, leaf('B'), leaf('C'))), 'y'), 126);
  assert.equal(getSubtreeMinSize(split('y', 0.1, leaf('A'), split('y', 0.8, leaf('B'), leaf('C'))), 'y'), 192);

  // At exactly the structural minimum every leaf gets 120 regardless of the persisted ratios.
  const tight = projectLayout(tree, { x: 0, y: 0, w: 372, h: 200 }, SPLIT_GAP_PX);
  assert.deepEqual(['A', 'B', 'C'].map((uid) => [tight.panes[uid].x, tight.panes[uid].w]), [[0, 120], [126, 120], [252, 120]]);
  assert.deepEqual(tight.resizers.map((r) => [r.minFirst, r.minSecond]), [[120, 246], [120, 120]]);

  // Below the structural minimum nothing is invented or dropped: the leaves still tile the stage.
  const narrow = projectLayout(tree, { x: 0, y: 0, w: 300, h: 200 }, SPLIT_GAP_PX).panes;
  assert.deepEqual(Object.keys(narrow).sort(), ['A', 'B', 'C']);
  assert.equal(narrow.A.w + 6 + narrow.B.w + 6 + narrow.C.w, 300);
});

test('S01-A: outer divider shrinks A|(B|C) to its structural floor, not a ratio-inflated one', () => {
  const tree = split('x', 1 / 3, leaf('A'), split('x', 0.25, leaf('B'), leaf('C')));
  const rect = { x: 0, y: 0, w: 1000, h: 600 };
  const outer = projectLayout(tree, rect, SPLIT_GAP_PX).resizers.find((r) => r.path === 'root');
  assert.equal(outer.minSecond, 246, 'previously ceil(120 / .25) + 6 = 486');
  assert.equal(outer.secondGutters, 6);

  const startFirstPx = outer.rect.x - outer.parentRect.x;
  const dragged = computeSplitRatioFromDelta(outer, 5000, 0, startFirstPx, tree.ratio, SPLIT_GAP_PX);
  assert.equal(dragged.firstPx, 1000 - 6 - 246);
  const p = projectLayout(updateNodeRatio(tree, [], dragged.ratio), rect, SPLIT_GAP_PX).panes;
  const rightSubtree = p.C.x + p.C.w - p.B.x;
  assert.ok(rightSubtree >= 246 && rightSubtree <= 247, `right subtree ${rightSubtree} within 1px of 246`);
  assert.ok(p.B.w >= 120 && p.C.w >= 120, `B ${p.B.w}, C ${p.C.w}`);
});

test('S01-A guard: divider release, reprojection and restart land on the same pixel', () => {
  const rect = { x: 0, y: 0, w: 1180, h: 640 };
  const trees = [
    split('x', 0.5, leaf('A'), leaf('B')),
    split('x', 1 / 3, leaf('A'), split('x', 0.5, leaf('B'), leaf('C'))),
    split('x', 0.5, split('x', 0.5, leaf('A'), leaf('B')), leaf('C')),
    split('x', 0.4, leaf('A'), split('y', 0.5, leaf('B'), split('x', 0.5, leaf('C'), leaf('D')))),
  ];
  for (const tree of trees) {
    for (const resizer of projectLayout(tree, rect, SPLIT_GAP_PX).resizers) {
      const isX = resizer.axis === 'x';
      const startFirstPx = isX ? resizer.rect.x - resizer.parentRect.x : resizer.rect.y - resizer.parentRect.y;
      const parts = resizer.path === 'root' ? [] : resizer.path.slice(5).split('.');
      for (const delta of [-37, -1, 1, 23, 101]) {
        const { ratio, firstPx, changed } = computeSplitRatioFromDelta(resizer, 500 + delta, 500, startFirstPx, resizer.ratio, SPLIT_GAP_PX);
        if (!changed) continue;
        const moved = updateNodeRatio(tree, parts, ratio);
        const restored = deserializeWorkspace(serializeWorkspace(createMultiWorkspace({
          tabs: [{ id: 'tab-1', uid: 'tab-1', root: moved, activeUid: 'A' }],
          activeTabId: 'tab-1',
        }))).root;
        for (const root of [moved, restored]) {
          const again = projectLayout(root, rect, SPLIT_GAP_PX).resizers.find((r) => r.path === resizer.path);
          const landed = isX ? again.rect.x - again.parentRect.x : again.rect.y - again.parentRect.y;
          assert.equal(landed, firstPx, `${resizer.path} by ${delta}: landed ${landed}, released ${firstPx}`);
        }
      }
      const still = computeSplitRatioFromDelta(resizer, 500, 500, startFirstPx, resizer.ratio, SPLIT_GAP_PX);
      assert.deepEqual(still, { ratio: resizer.ratio, firstPx: startFirstPx, changed: false });
    }
  }
});
