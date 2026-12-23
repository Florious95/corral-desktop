/*
 * TerminalView 的两条必须保留的行为（CLIENT-CONTRACT §1.3/§1.4）：
 *   ① resize 上报做 120ms 合并 —— 服务端每次真 reflow 都补一帧 snapshot，不合并会闪烁重画；
 *   ② 视口滚到顶（line<=0 且上次 >0）触发拉更早历史。
 * 外加只读历史面板的 ANSI 解析。
 *
 * 几何事件用 FakeTerminal；屏幕内容回归使用真实 xterm parser/buffer，不挂 DOM renderer。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Terminal } from '@xterm/xterm/lib/xterm.mjs';

import { TerminalView } from '../src/term/TerminalView.js';
import { setNativeEngineForTests, resetNativeEngineForTests } from '../src/core/nativeCapabilities.js';
import { parseAnsi } from '../src/components/terminal/ansi.js';
import { TERMINAL_FONT_FAMILIES } from '../src/core/settings.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 单元格 8×16px 的假终端。 */
class FakeTerminal {
  constructor(opts) {
    this.opts = opts;
    this.options = { fontFamily: opts.fontFamily, fontSize: opts.fontSize };
    this._core = { _renderService: { dimensions: { css: { cell: { width: 8, height: 16 } } } } };
    this.cols = 80;
    this.rows = 24;
    this.writes = [];
    this.resets = 0;
    this.scrollHandlers = [];
    this.dataHandlers = [];
    this.binaryHandlers = [];
    this.keyHandler = null;
    this.buffer = { active: { type: 'normal', viewportY: 0, getLine: () => null } };
    this.modes = { mouseTrackingMode: 'none' };
    this.textarea = { style: {} };
    this.composition = { style: {} };
    this.element = {
      querySelector: (selector) => {
        if (selector === '.xterm-screen') {
          return { getBoundingClientRect: () => ({ width: this.cols * 8, height: this.rows * 16 }) };
        }
        if (selector === '.composition-view') return this.composition;
        return null;
      },
    };
  }
  open() {}
  onScroll(cb) { this.scrollHandlers.push(cb); return { dispose: () => {} } }
  onData(cb) { this.dataHandlers.push(cb); return { dispose: () => {} } }
  onBinary(cb) { this.binaryHandlers.push(cb); return { dispose: () => {} } }
  attachCustomKeyEventHandler(fn) { this.keyHandler = fn; return true }
  emitScroll(line) { for (const cb of this.scrollHandlers) cb(line) }
  emitData(s) { for (const cb of this.dataHandlers) cb(s) }
  emitBinary(s) { for (const cb of this.binaryHandlers) cb(s) }
  resize(cols, rows) { this.cols = cols; this.rows = rows }
  reset() { this.resets += 1 }
  write(data, callback) { this.writes.push(data); callback?.(); }
  focused = false;
  focus() { this.focused = true }
  blur() { this.focused = false }
  scrollToBottom() {}
  dispose() {}
}

function makeView(overrides = {}) {
  const wheelHandlers = [];
  const container = {
    isConnected: true,
    clientWidth: 800,
    clientHeight: 400,
    addEventListener: (type, fn) => { if (type === 'wheel') wheelHandlers.push(fn) },
    removeEventListener: () => {},
  };
  const calls = { resize: [], history: 0 };
  const view = new TerminalView(container, {
    TerminalCtor: FakeTerminal,
    onResize: (rows, cols) => calls.resize.push([rows, cols]),
    onHistoryBoundary: () => { calls.history += 1 },
    ...overrides,
  });
  return { view, container, calls, wheelHandlers };
}

test('the fallback grid uses the 1.19 row height on both platforms', () => {
  for (const [platform, rows] of [['windows', 17], ['macos', 17]]) {
    setNativeEngineForTests({ platform });
    const { view, container } = makeView();
    try {
      view.term.element = null;
      view.term._core = null;
      container.clientHeight = 260;
      view.fit();
      assert.ok(view.term.opts.lineHeight >= 1, 'xterm rejects a line height below 1');
      assert.equal(view.rows, rows, `${platform} fallback grid: 260 px holds rows of 15`);
    } finally {
      view.dispose();
      resetNativeEngineForTests();
    }
  }
});

test('字体预设 2↔6、3↔4 每次切换都触发终端更新', () => {
  const { view } = makeView({ fontFamily: TERMINAL_FONT_FAMILIES[0], fontSize: 13 });
  const fitCalls = [];
  const fit = view.fit.bind(view);
  view.fit = (opts) => { fitCalls.push(opts); return fit(opts); };
  view.open();
  fitCalls.length = 0;

  for (const [left, right] of [[1, 5], [2, 3]]) {
    for (const family of [left, right, left]) {
      view.updateFont({ fontFamily: TERMINAL_FONT_FAMILIES[family] });
      assert.ok(view.term.options.fontFamily.includes(TERMINAL_FONT_FAMILIES[family]));
      assert.ok(view.term.options.fontFamily.includes("Symbols Nerd Font Mono"));
      assert.equal(view.fontFamily, TERMINAL_FONT_FAMILIES[family]);
      assert.equal(fitCalls.length, 1, `font ${family + 1} should trigger a fit`);
      fitCalls.length = 0;
      view.updateFont({ fontFamily: TERMINAL_FONT_FAMILIES[family] });
      assert.equal(fitCalls.length, 0, 'reapplying the chosen font must not resize for its fallback suffix');
    }
  }
  view.dispose();
});

test('resize 上报合并成一次：连续 fit 只回调最终几何', async () => {
  const { view, container, calls } = makeView();
  view.open();                                  // 800/8=100 列, 400/16=25 行
  assert.deepEqual(view.term.cols, 100);
  assert.deepEqual(view.term.rows, 25);
  assert.deepEqual(calls.resize, [[25, 100]], '首订几何就绪后立即上报');
  calls.resize.length = 0;

  container.clientWidth = 640;                  // 80 列
  view.fit();
  container.clientHeight = 320;                 // 20 行
  view.fit();
  assert.equal(calls.resize.length, 0, '120ms 之内不应上报');

  await sleep(200);
  assert.deepEqual(calls.resize, [[20, 80]], '合并后只上报一次最终 rows/cols');
  view.dispose();
});

test('几何没变不上报', async () => {
  const { view, calls } = makeView();
  view.open();
  await sleep(200);
  calls.resize.length = 0;
  view.fit();
  await sleep(200);
  assert.deepEqual(calls.resize, []);
  view.dispose();
});

test('completed layout flushes only the final grid and cancels the trailing resize timer', async () => {
  const { view, container, calls } = makeView();
  view.open();
  calls.resize.length = 0;
  container.clientWidth = 640;
  view.fit();
  container.clientWidth = 480;
  view.fit({ immediate: true, sync: true });
  assert.deepEqual(calls.resize, [[25, 60]], 'known final geometry does not wait 120ms');
  view.fit(); // ResizeObserver may deliver the already-committed size later.
  await sleep(160);
  assert.deepEqual(calls.resize, [[25, 60]], 'neither old timer nor observer duplicates the wire action');
  assert.equal(view.cols, 60);
  view.dispose();
});

test('a completed layout does not resize a fixed mobile grid', async () => {
  const { view, container, calls } = makeView();
  view.open();
  view.setFixedGrid({ rows: 44, cols: 46 });
  calls.resize.length = 0;
  container.clientWidth = 1600;
  view.fit({ immediate: true, sync: true });
  await sleep(160);
  assert.deepEqual(calls.resize, []);
  assert.equal(view.cols, 46);
  assert.equal(view.rows, 44);
  view.dispose();
});

test('滚到顶触发拉历史；停在顶部不重复触发', () => {
  const { view, calls } = makeView();
  view.open();
  view.term.emitScroll(5);
  assert.equal(calls.history, 0);
  view.term.emitScroll(0);
  assert.equal(calls.history, 1);
  view.term.emitScroll(0);                      // 上次已是 0，不再触发
  assert.equal(calls.history, 1);
  view.dispose();
});

test('顶部上滚滚轮触发拉历史（scrollback=0 时 onScroll 永不触发）', async () => {
  const { view, calls, wheelHandlers } = makeView();
  view.open();
  assert.equal(wheelHandlers.length, 0, '终端内不另设滚轮监听，否则一次滚动算两次');
  assert.deepEqual([view.handleHistoryWheel(50), view.handleHistoryWheel(0), calls.history], [false, false, 0]); // 向下滚：不管
  assert.deepEqual([view.handleHistoryWheel(-50), calls.history], [true, 1]);
  assert.deepEqual([view.handleHistoryWheel(-50), calls.history], [false, 1]); // 400ms 节流内
  await sleep(420);
  assert.deepEqual([view.handleHistoryWheel(-50), calls.history], [true, 2]);
  view.dispose();
});

test('还能本地上滚、备用屏或程序接管鼠标时，上滚滚轮不拉历史，也不占用节流', () => {
  const { view, calls } = makeView();
  view.open();
  const { term } = view;
  term.buffer.active.viewportY = 3;
  assert.equal(view.handleHistoryWheel(-50), false);
  term.buffer.active.viewportY = 0;
  term.buffer.active.type = 'alternate';
  assert.equal(view.handleHistoryWheel(-50), false);
  term.buffer.active.type = 'normal';
  for (const mode of ['x10', 'vt200', 'drag', 'any']) {
    term.modes.mouseTrackingMode = mode;
    assert.equal(view.handleHistoryWheel(-50), false, mode);
  }
  term.modes.mouseTrackingMode = 'none';
  assert.deepEqual([calls.history, view.handleHistoryWheel(-50), calls.history], [0, true, 1]);
  view.dispose();
});

test('D1/W4: silent settled shrink preserves fixed rows without wrapping obsolete cells into them', { timeout: 2000 }, async () => {
  // Skip the DOM renderer, not the installed ANSI parser or its buffer/resize behavior.
  class BufferTerminal extends Terminal { open() {} }
  const { view, container, calls } = makeView({ TerminalCtor: BufferTerminal,
    initialCols: 56, initialRows: 25, cellMetrics: { w: 8, h: 16 } });
  const peer = new Terminal({ cols: 46, rows: 25, scrollback: 0 });
  const line = (term, row) => term.buffer.active.getLine(row).translateToString(true);
  const screen = term => Array.from({ length: 4 }, (_, row) => line(term, row));
  const bytes = new TextEncoder();
  const paint = (method, data) => new Promise(resolve => {
    const parsed = view.term.onWriteParsed(() => { parsed.dispose(); resolve(); });
    view[method](bytes.encode(data));
  });
  const row1 = 'A'.repeat(46);
  const fixedRows = '\x1b[2;1HFIXED-ROW2\x1b[3;1HOLD-ROW3';
  try {
    view.open();
    await paint('writeSnapshot', row1 + 'OVERFLOW' + fixedRows);
    assert.deepEqual(screen(view.term), [row1 + 'OVERFLOW', 'FIXED-ROW2', 'OLD-ROW3', '']);
    // The peer already owns width 46. Its redraw cannot address the stale cols 47–56.
    const redraw = '\x1b[1;1H' + row1 + fixedRows;
    await paint('writeDelta', redraw);
    await new Promise(resolve => peer.write(redraw, resolve));
    container.clientWidth = 46 * 8;
    view.fit({ immediate: true, sync: true });
    assert.deepEqual(calls.resize, [[25, 56], [25, 46]]);
    assert.equal(view.term.cols, 46);
    // Same-size Core resize emits no snapshot. A subsequent delta only addresses row 3.
    const next = '\x1b[3;1H\x1b[2KNEW-ROW3';
    await new Promise(resolve => peer.write(next, resolve));
    await paint('writeDelta', next);
    const silent = screen(view.term);
    const expected = [row1, 'FIXED-ROW2', 'NEW-ROW3', ''];
    assert.deepEqual(screen(peer), expected);
    await paint('writeSnapshot', '\x1b[3;1HFRESH-SNAPSHOT');
    assert.deepEqual(screen(view.term), ['', '', 'FRESH-SNAPSHOT', ''], 'a genuine snapshot still replaces the screen');
    assert.deepEqual(silent, expected, 'neither clearing unchanged rows nor wrapping stale right-edge cells is valid');
  } finally {
    view.dispose();
    peer.dispose();
  }
});

test('D1/W4: a silent shrink and widen preserve the original soft-wrapped logical line', { timeout: 2000 }, async t => {
  class BufferTerminal extends Terminal { open() {} }
  const { view, container, calls } = makeView({ TerminalCtor: BufferTerminal,
    initialCols: 56, initialRows: 25, cellMetrics: { w: 8, h: 16 } });
  const peer = new Terminal({ cols: 56, rows: 25, scrollback: 0 });
  const screen = term => {
    const buffer = term.buffer.active;
    return { rows: Array.from({ length: 3 }, (_, row) => buffer.getLine(row).translateToString(true)),
      secondRowWrapped: buffer.getLine(1).isWrapped };
  };
  const prefix = 'A'.repeat(46);
  const initial = prefix + 'MIDDLE1234TAIL\x1b[3;1HFIXED-ROW3\x1b[4;1H';
  const wide = { rows: [prefix + 'MIDDLE1234', 'TAIL', 'FIXED-ROW3'], secondRowWrapped: true };
  const narrow = { rows: [prefix, 'MIDDLE1234TAIL', 'FIXED-ROW3'], secondRowWrapped: true };
  try {
    view.open();
    assert.equal(view.term.options.scrollback, 0, 'use the shipped local scrollback');
    await new Promise(resolve => {
      const parsed = view.term.onWriteParsed(() => { parsed.dispose(); resolve(); });
      view.writeSnapshot(new TextEncoder().encode(initial));
    });
    await new Promise(resolve => peer.write(initial, resolve));
    assert.deepEqual(screen(view.term), wide, 'real xterm wrapped TAIL before any resize');
    assert.deepEqual(screen(peer), wide);
    assert.equal(view.term.buffer.active.cursorY, 3);
    const reset = t.mock.method(view.term, 'reset');
    const seen = [];
    for (const [cols, expected] of [[46, narrow], [56, wide]]) {
      container.clientWidth = cols * 8;
      view.fit({ immediate: true, sync: true });
      assert.equal(view.term.cols, cols);
      peer.resize(cols, 25);
      assert.deepEqual(screen(peer), expected);
      seen.push(screen(view.term));
    }
    assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]], 'one initial grid report and exactly two settled resizes');
    assert.equal(reset.mock.callCount(), 0, 'both resizes are silent; no reset or snapshot');
    assert.deepEqual(seen, [narrow, wide], 'true wrapped text must not be discarded or move the fixed row');
  } finally {
    view.dispose();
    peer.dispose();
  }
});

function wrappedResizeFixture(t, peerCols) {
  class BufferTerminal extends Terminal { open() {} }
  const { view, container, calls } = makeView({ TerminalCtor: BufferTerminal,
    initialCols: 56, initialRows: 25, cellMetrics: { w: 8, h: 16 } });
  const peer = new Terminal({ cols: peerCols, rows: 25, scrollback: 0 });
  t.after(() => { view.dispose(); peer.dispose(); });
  const encoder = new TextEncoder();
  const paint = (method, text) => new Promise(resolve => {
    const parsed = view.term.onWriteParsed(() => { parsed.dispose(); resolve(); });
    view[method](encoder.encode(text));
  });
  const peerWrite = text => new Promise(resolve => peer.write(text, resolve));
  const resize = cols => {
    container.clientWidth = cols * 8;
    view.fit({ immediate: true, sync: true });
    assert.equal(view.term.cols, cols);
  };
  view.open();
  assert.equal(view.term.options.scrollback, 0, 'use the shipped local scrollback');
  return { view, peer, calls, paint, peerWrite, resize };
}

test('D1/W4: silent shrink keeps the live cursor at the end of a reflowed wrapped line', { timeout: 2000 }, async t => {
  const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 46);
  const initial = 'A'.repeat(46) + 'MIDDLE1234TAIL';
  const cursor = term => [term.buffer.active.cursorX, term.buffer.active.cursorY];
  const row2 = term => term.buffer.active.getLine(1).translateToString(true);
  await paint('writeSnapshot', initial);
  await peerWrite(initial);
  assert.deepEqual(cursor(view.term), [4, 1], 'the live cursor is still right after the wrapped TAIL');
  assert.equal(row2(view.term), 'TAIL');
  assert.equal(view.term.buffer.active.getLine(1).isWrapped, true);
  const reset = t.mock.method(view.term, 'reset');
  resize(46); // no snapshot and no subsequent cursor-positioning control sequence
  const afterShrink = cursor(view.term);
  const expectedCursor = cursor(peer);
  assert.deepEqual(expectedCursor, [14, 1]);
  await paint('writeDelta', '!');
  await peerWrite('!');
  assert.equal(row2(peer), 'MIDDLE1234TAIL!');
  assert.deepEqual(calls.resize, [[25, 56], [25, 46]]);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual({ cursor: afterShrink, row2: row2(view.term) }, { cursor: expectedCursor, row2: row2(peer) },
    'an unaddressed printable must append at the live reflowed cursor, not overwrite earlier cells');
});

test('D1/W4: a silent resize round trip does not lose a wrapped tail beyond narrow two-row capacity', { timeout: 2000 }, async t => {
  const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 56);
  const a = 'A'.repeat(46), b = 'B'.repeat(36);
  const wide = [a + 'MIDDLE1234', b + 'TAIL5678', ''];
  const initial = wide[0] + wide[1] + '\x1b[4;1H';
  const rows = term => Array.from({ length: 3 }, (_, y) => term.buffer.active.getLine(y).translateToString(true));
  await paint('writeSnapshot', initial);
  await peerWrite(initial);
  assert.deepEqual(rows(view.term), wide);
  assert.equal(view.term.buffer.active.getLine(1).isWrapped, true);
  assert.equal(view.term.buffer.active.cursorY, 3);
  const reset = t.mock.method(view.term, 'reset');
  resize(46);
  peer.resize(46, 25);
  assert.deepEqual(rows(peer), [a, 'MIDDLE1234' + b, 'TAIL5678'], 'the logical line is longer than 2×46 cells');
  resize(56);
  peer.resize(56, 25);
  assert.deepEqual(rows(peer), wide);
  assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual(rows(view.term), rows(peer), 'widening restores all wrapped text without requiring a snapshot');
});

test('D1/W4: widening restores a live cursor beyond the stashed wrapped tail', { timeout: 2000 }, async t => {
  const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 56);
  const row2 = 'B'.repeat(36) + 'TAIL5678';
  const initial = 'A'.repeat(46) + 'MIDDLE1234' + row2;
  const cursor = term => [term.buffer.active.cursorX, term.buffer.active.cursorY];
  const line2 = term => term.buffer.active.getLine(1).translateToString(true);
  await paint('writeSnapshot', initial);
  await peerWrite(initial);
  assert.deepEqual(cursor(view.term), [44, 1], 'no cursor repositioning after the wrapped output');
  assert.equal(line2(view.term), row2);
  assert.equal(view.term.buffer.active.getLine(1).isWrapped, true);
  const reset = t.mock.method(view.term, 'reset');
  resize(46);
  resize(56);
  const restored = cursor(view.term);
  assert.equal(line2(view.term), row2, 'the text is back before the next printable tests its cursor');
  assert.deepEqual(cursor(peer), [44, 1]);
  await paint('writeDelta', '!');
  await peerWrite('!');
  assert.equal(line2(peer), row2 + '!');
  assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual({ cursor: restored, row2: line2(view.term) }, { cursor: [44, 1], row2: line2(peer) },
    'recover both the stashed tail and the cursor that was live beyond the narrow screen');
});

test('D1/W4: narrow combining and underline edits each invalidate stale wrapped-tail restoration', { timeout: 2000 }, async t => {
  const b = 'B'.repeat(36);
  const cases = [
    { kind: 'combining', old: 'e\u0301', edit: 'e\u0300', read: cell => cell.getChars(), before: 'e\u0301', after: 'e\u0300' },
    { kind: 'underline', old: '\x1b[4:3mU\x1b[0m', edit: '\x1b[4:2mU\x1b[0m',
      read: cell => cell.getUnderlineStyle(), before: 3, after: 2 }, // curly → double
  ];
  const actual = {}, expected = {};
  for (const { kind, old, edit, read, before, after } of cases) {
    const { view, calls, paint, resize } = wrappedResizeFixture(t, 56);
    const first = () => read(view.term.buffer.active.getLine(0).getCell(0));
    const second = () => view.term.buffer.active.getLine(1).translateToString(true);
    await paint('writeSnapshot', old + 'A'.repeat(45) + 'MIDDLE1234' + b + 'TAIL5678\x1b[4;1H');
    assert.equal(first(), before, kind);
    assert.equal(second(), b + 'TAIL5678');
    assert.equal(view.term.buffer.active.getLine(1).isWrapped, true);
    const reset = t.mock.method(view.term, 'reset');
    resize(46);
    assert.equal(second(), 'MIDDLE1234' + b, 'the old tail is outside the narrow two-row group');
    await paint('writeDelta', '\x1b[1;1H' + edit + '\x1b[4;1H');
    assert.equal(first(), after, `${kind} edit is visible at 46 columns`);
    resize(56);
    assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
    assert.equal(reset.mock.callCount(), 0);
    actual[kind] = { cell: first(), row2: second() };
    expected[kind] = { cell: after, row2: b };
  }
  assert.deepEqual(actual, expected, 'each independent cell edit survives widening and disallows the stale hidden tail');
});

test('D1/W4: explicit narrow CUP away-and-back replaces the stashed cursor in normal and alternate buffers', { timeout: 2000 }, async t => {
  const a = 'A'.repeat(46), b = 'B'.repeat(36), tail = 'TAIL5678';
  const cursor = term => [term.buffer.active.cursorX, term.buffer.active.cursorY];
  const row2 = term => term.buffer.active.getLine(1).translateToString(true);
  const actual = {}, expected = {};
  for (const [mode, enter] of [['normal', ''], ['alternate', '\x1b[?1049h']]) {
    const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 56);
    const initial = enter + a + 'MIDDLE1234' + b + tail;
    await paint('writeSnapshot', initial);
    await peerWrite(initial);
    assert.equal(view.term.buffer.active.type, mode);
    assert.deepEqual(cursor(view.term), [44, 1]);
    const reset = t.mock.method(view.term, 'reset');
    resize(46);
    assert.deepEqual(cursor(view.term), [45, 1], `${mode} cursor was clamped by shrink`);
    await paint('writeDelta', '\x1b[2;1H');
    assert.deepEqual(cursor(view.term), [0, 1]);
    await paint('writeDelta', '\x1b[2;46H');
    assert.deepEqual(cursor(view.term), [45, 1], `${mode} deliberately returned to the same coordinates`);
    resize(56);
    const restored = cursor(view.term);
    assert.equal(row2(view.term), b + tail, 'CUP did not change the wrapped text');
    // Logical cell 46 + 45 (zero-based) maps to column 35 in the second 56-column row.
    await peerWrite('\x1b[2;36H');
    assert.deepEqual(cursor(peer), [35, 1]);
    await paint('writeDelta', '!');
    await peerWrite('!');
    assert.equal(row2(peer), 'B'.repeat(35) + '!' + tail);
    assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
    assert.equal(reset.mock.callCount(), 0);
    actual[mode] = { cursor: restored, row2: row2(view.term) };
    expected[mode] = { cursor: [35, 1], row2: row2(peer) };
  }
  assert.deepEqual(actual, expected, 'cursor movement is a real mutation even when it ends at its clamped coordinates');
});

test('D1/W4: ED2 and an identical narrow redraw cannot resurrect the erased wrapped tail', { timeout: 2000 }, async t => {
  const { view, calls, paint, resize } = wrappedResizeFixture(t, 56);
  const a = 'A'.repeat(46), b = 'B'.repeat(36), visible = a + 'MIDDLE1234' + b;
  const rows = () => Array.from({ length: 3 }, (_, y) => view.term.buffer.active.getLine(y).translateToString(true));
  await paint('writeSnapshot', visible + 'TAIL5678\x1b[4;1H');
  assert.deepEqual(rows(), [a + 'MIDDLE1234', b + 'TAIL5678', '']);
  const reset = t.mock.method(view.term, 'reset');
  resize(46);
  assert.deepEqual(rows(), [a, 'MIDDLE1234' + b, '']);
  await paint('writeDelta', '\x1b[2J\x1b[1;1H' + visible + '\x1b[3;1HFIXED-ROW3\x1b[4;1H');
  assert.deepEqual(rows(), [a, 'MIDDLE1234' + b, 'FIXED-ROW3'], 'the original two rows now happen to look identical');
  resize(56);
  assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual(rows(), [a + 'MIDDLE1234', b, 'FIXED-ROW3'], 'the live clear erased the hidden tail without disturbing the fixed row');
});

const eraseProbeRows = (term, y, count) => Array.from({ length: count }, (_, i) =>
  term.buffer.active.getLine(y + i).translateToString(true));

test('D1/W4: selective ED2 erases the hidden wrapped tail in normal and alternate buffers', { timeout: 2000 }, async t => {
  const a = 'A'.repeat(46), b = 'B'.repeat(36), visible = a + 'MIDDLE1234' + b;
  const initial = visible + 'TAIL5678\x1b[4;1H';
  const erase = '\x1b[?2J', redraw = '\x1b[1;1H' + visible + '\x1b[3;1HFIXED-ROW3\x1b[4;1H';
  const actual = {}, expected = {};
  for (const [mode, enter] of [['normal', ''], ['alternate', '\x1b[?1049h']]) {
    const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 46);
    await paint('writeSnapshot', enter + initial); // default unprotected cells in either buffer
    // Native xterm disables alternate-buffer reflow. Feed identical PTY bytes to a normal
    // narrow peer for the independent erase-then-widen reference in both cases.
    await peerWrite(initial);
    assert.equal(view.term.buffer.active.type, mode);
    assert.deepEqual(eraseProbeRows(view.term, 0, 3), [a + 'MIDDLE1234', b + 'TAIL5678', '']);
    assert.deepEqual(eraseProbeRows(peer, 0, 3), [a, 'MIDDLE1234' + b, 'TAIL5678']);
    const reset = t.mock.method(view.term, 'reset');
    resize(46);
    assert.deepEqual(eraseProbeRows(view.term, 0, 3), [a, 'MIDDLE1234' + b, '']);
    await paint('writeDelta', erase);
    await peerWrite(erase);
    assert.deepEqual(eraseProbeRows(view.term, 0, 3), ['', '', ''], `${mode}: DECSED really erased the group`);
    assert.deepEqual(eraseProbeRows(peer, 0, 3), ['', '', '']);
    await paint('writeDelta', redraw);
    await peerWrite(redraw);
    assert.deepEqual(eraseProbeRows(view.term, 0, 3), [a, 'MIDDLE1234' + b, 'FIXED-ROW3']);
    resize(56);
    peer.resize(56, 25);
    assert.deepEqual(eraseProbeRows(peer, 0, 3), [a + 'MIDDLE1234', b, 'FIXED-ROW3']);
    assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
    assert.equal(reset.mock.callCount(), 0);
    actual[mode] = eraseProbeRows(view.term, 0, 3);
    expected[mode] = eraseProbeRows(peer, 0, 3);
  }
  assert.deepEqual(actual, expected, 'an identical redraw must not revive the tail after selective erase');
});

test('D1/W4: ED0 below, ED1 above and ED3 with no scrollback leave an untouched wrapped tail intact', { timeout: 2000 }, async t => {
  const a = 'A'.repeat(46), b = 'B'.repeat(36), tail = 'TAIL5678';
  const initial = '\x1b[2;1HABOVE\x1b[8;1H' + a + 'MIDDLE1234' + b + tail + '\x1b[20;1HBELOW\x1b[17;1H';
  const cases = [['ED0-below', '\x1b[14;1H\x1b[0J', 'ABOVE', ''],
    ['ED1-above', '\x1b[5;46H\x1b[1J', '', 'BELOW'], ['ED3-no-scrollback', '\x1b[3J', 'ABOVE', 'BELOW']];
  const actual = {}, expected = {};
  for (const [label, erase, above, below] of cases) {
    const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 56);
    await paint('writeSnapshot', initial);
    await peerWrite(initial);
    const reset = t.mock.method(view.term, 'reset');
    resize(46);
    peer.resize(46, 25);
    const visible = [a, 'MIDDLE1234' + b];
    assert.deepEqual(eraseProbeRows(view.term, 7, 2), visible);
    assert.deepEqual(eraseProbeRows(peer, 7, 3), [...visible, tail]);
    await paint('writeDelta', erase);
    await peerWrite(erase);
    assert.deepEqual(eraseProbeRows(view.term, 7, 2), visible, `${label} did not touch the visible group`);
    assert.deepEqual(eraseProbeRows(peer, 7, 3), [...visible, tail], `${label} did not touch the peer's tail either`);
    resize(56);
    peer.resize(56, 25);
    assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
    assert.equal(reset.mock.callCount(), 0);
    const peerRows = eraseProbeRows(peer, 0, 25);
    assert.deepEqual([peerRows[1], peerRows[7], peerRows[8], peerRows[19]], [above, a + 'MIDDLE1234', b + tail, below]);
    actual[label] = eraseProbeRows(view.term, 0, 25);
    expected[label] = peerRows;
  }
  assert.deepEqual(actual, expected, 'an erase away from the wrapped group must preserve its tail at its original rows');
});

const partialEraseA = 'A'.repeat(46), partialEraseB = 'B'.repeat(36), partialEraseTail = 'TAIL5678';
const partialErasePrefix = partialEraseA + 'MIDDLE1234' + partialEraseB;
const partialEraseModes = [['normal', ''], ['alternate', '\x1b[?1049h']];
const protectCells = protect => `\x1b[${protect ? 1 : 0}"q`;

for (const [label, headProtected, tailProtected, redraws] of [
  ['all protected', true, true, [false]],
  ['only tail protected', false, true, [false, true]],
  ['only prefix protected', true, false, [true]],
]) {
  test(`D1/W4: DECSED respects per-cell protection (${label})`, { timeout: 2000 }, async t => {
    const actual = {}, expected = {};
    for (const [mode, enter] of partialEraseModes) for (const redraw of redraws) {
      const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 46);
      const prefix = protectCells(headProtected) + partialErasePrefix;
      const park = protectCells(false) + '\x1b[8;1H';
      const initial = enter + prefix + protectCells(tailProtected) + partialEraseTail + park;
      const narrow = [partialEraseA, 'MIDDLE1234' + partialEraseB];
      await paint('writeSnapshot', initial);
      await peerWrite(initial);
      assert.equal(view.term.buffer.active.type, mode);
      assert.equal(peer.buffer.active.type, mode);
      assert.deepEqual(eraseProbeRows(peer, 0, 3), [...narrow, partialEraseTail]);
      const reset = t.mock.method(view.term, 'reset');
      resize(46);
      assert.deepEqual(eraseProbeRows(view.term, 0, 3), [...narrow, '']);
      await paint('writeDelta', '\x1b[?2J');
      await peerWrite('\x1b[?2J');
      const head = headProtected ? narrow : ['', ''];
      assert.deepEqual(eraseProbeRows(view.term, 0, 2), head);
      assert.deepEqual(eraseProbeRows(peer, 0, 3), [...head, tailProtected ? partialEraseTail : '']);
      if (redraw) {
        const bytes = '\x1b[1;1H' + prefix + park; // same attributes; never redraw the last eight cells
        await paint('writeDelta', bytes);
        await peerWrite(bytes);
        assert.deepEqual(eraseProbeRows(view.term, 0, 2), narrow);
      }
      resize(56);
      peer.resize(56, 25);
      assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
      assert.equal(reset.mock.callCount(), 0);
      // Native alternate does not reflow. Compare the surviving text, not its row breaks.
      const viewport = term => eraseProbeRows(term, 0, 25).join('');
      const key = `${mode}/${redraw ? 'prefix redraw' : 'no redraw'}`;
      expected[key] = (headProtected || redraw ? partialErasePrefix : '') + (tailProtected ? partialEraseTail : '');
      assert.equal(viewport(peer), expected[key], key);
      actual[key] = viewport(view.term);
    }
    assert.deepEqual(actual, expected);
  });
}

for (const [label, modes, erase, repaint, keepTail] of [
  ['ED0 starting at the narrow third continuation row', partialEraseModes.slice(0, 1), '\x1b[5;1H\x1b[0J', '', false],
  ['ED1 ending at the first cell of the wrapped group', partialEraseModes, '\x1b[3;1H\x1b[1J', 'A', true],
]) {
  test(`D1/W4: ${label} affects only the cells in its range`, { timeout: 2000 }, async t => {
    const actual = {}, expected = {};
    for (const [mode, enter] of modes) {
      const { view, peer, calls, paint, peerWrite, resize } = wrappedResizeFixture(t, 56);
      const initial = enter + '\x1b[3;1H' + partialErasePrefix + partialEraseTail + '\x1b[8;1H';
      const wide = [partialEraseA + 'MIDDLE1234', partialEraseB + partialEraseTail, ''];
      await paint('writeSnapshot', initial);
      await peerWrite(initial);
      assert.equal(view.term.buffer.active.type, mode);
      assert.equal(peer.buffer.active.type, mode);
      assert.deepEqual(eraseProbeRows(view.term, 2, 3), wide);
      assert.deepEqual(eraseProbeRows(peer, 2, 3), wide);
      const reset = t.mock.method(view.term, 'reset');
      resize(46);
      peer.resize(46, 25);
      if (!keepTail) assert.equal(eraseProbeRows(peer, 4, 1)[0], partialEraseTail);
      await paint('writeDelta', erase);
      await peerWrite(erase);
      if (keepTail) {
        const first = term => term.buffer.active.getLine(2).getCell(0).getChars();
        assert.equal(first(view.term), '');
        assert.equal(first(peer), '');
      } else assert.equal(eraseProbeRows(peer, 4, 1)[0], '');
      const park = repaint + '\x1b[8;1H'; // repaint only the erased first cell, if any
      await paint('writeDelta', park);
      await peerWrite(park);
      resize(56);
      peer.resize(56, 25);
      assert.deepEqual(calls.resize, [[25, 56], [25, 46], [25, 56]]);
      assert.equal(reset.mock.callCount(), 0);
      expected[mode] = [wide[0], partialEraseB + (keepTail ? partialEraseTail : ''), ''];
      assert.deepEqual(eraseProbeRows(peer, 2, 3), expected[mode]);
      actual[mode] = eraseProbeRows(view.term, 2, 3);
    }
    assert.deepEqual(actual, expected);
  });
}

const decHardScreen = term => Array.from({ length: 12 }, (_, y) => {
  const line = term.buffer.active.getLine(y);
  return { text: line.translateToString(true), isWrapped: line.isWrapped };
});
const decHardRows = (...text) => Array.from({ length: 12 }, (_, y) => ({ text: text[y - 2] ?? '', isWrapped: false }));
const decHardCursor = term => [term.buffer.active.cursorY + 1, term.buffer.active.cursorX + 1];
const decHardMiddle = 'MIDDLE1234' + partialEraseB;

async function decHardFixture(t, mode, enter, unprotected = '') {
  class BufferTerminal extends Terminal { open() {} }
  const { view, container, calls } = makeView({ TerminalCtor: BufferTerminal,
    initialCols: 56, initialRows: 12, cellMetrics: { w: 8, h: 16 } });
  container.clientHeight = 12 * 16;
  // Native alternate has no resize reflow; directly render the identical PTY bytes at 46.
  const peer = new Terminal({ cols: mode === 'normal' ? 56 : 46, rows: 12, scrollback: 0 });
  t.after(() => { view.dispose(); peer.dispose(); });
  const encoder = new TextEncoder();
  const paint = (method, text) => new Promise(resolve => {
    const parsed = view.term.onWriteParsed(() => { parsed.dispose(); resolve(); });
    view[method](encoder.encode(text));
  });
  const peerWrite = text => new Promise(resolve => peer.write(text, resolve));
  const both = async text => { await paint('writeDelta', text); await peerWrite(text); };
  const resize = cols => {
    container.clientWidth = cols * 8;
    view.fit({ immediate: true, sync: true });
    if (peer.cols !== cols) peer.resize(cols, 12);
    assert.equal(view.term.cols, cols);
  };
  view.open();
  assert.equal(view.term.options.scrollback, 0);
  const text = partialErasePrefix + partialEraseTail;
  const initial = enter + '\x1b[3;1H' + protectCells(false) + unprotected + protectCells(true)
    + text.slice(unprotected.length) + protectCells(false) + '\x1b[8;1H';
  await paint('writeSnapshot', initial);
  await peerWrite(initial);
  assert.equal(view.term.buffer.active.type, mode);
  assert.equal(peer.buffer.active.type, mode);
  const reset = t.mock.method(view.term, 'reset');
  resize(46);
  assert.deepEqual(eraseProbeRows(view.term, 2, 2), [partialEraseA, decHardMiddle]);
  assert.deepEqual(decHardScreen(peer).slice(2, 5), [
    { text: partialEraseA, isWrapped: false }, { text: decHardMiddle, isWrapped: true },
    { text: partialEraseTail, isWrapped: true },
  ]);
  return { view, peer, calls, reset, both, resize };
}

test('D1/W4: full DECSCA selective erase keeps three hard rows through a second width cycle', { timeout: 2000 }, async t => {
  const expected = decHardRows(partialEraseA, decHardMiddle, partialEraseTail);
  const actual = {};
  for (const [mode, enter] of partialEraseModes) {
    const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter);
    await both('\x1b[?2J');
    assert.deepEqual(decHardScreen(peer), expected, 'DECSED broke the soft wraps without erasing protected text');
    actual[mode] = [];
    for (const cols of [56, 46, 56]) {
      resize(cols);
      assert.deepEqual(decHardScreen(peer), expected);
      actual[mode].push(decHardScreen(view.term));
    }
    assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
    assert.equal(reset.mock.callCount(), 0);
  }
  assert.deepEqual(actual, { normal: [expected, expected, expected], alternate: [expected, expected, expected] });
});

for (const [label, firstWrite, afterFirst, afterSecond, nextColumn] of [
  ['bare', '!', 'MIDD!E1234', 'MIDD!!1234', 6],
  ['addressed', '\x1b[4;1H!', '!IDDLE1234', '!!DDLE1234', 2],
]) {
  test(`D1/W4: DECSCA hard rows retain cursor and ${label} write coordinates across two width cycles`, { timeout: 2000 }, async t => {
    const expected = {}, actual = {};
    for (const [mode, enter] of partialEraseModes) {
      const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter);
      const capture = term => ({ cursor: decHardCursor(term), screen: decHardScreen(term) });
      const compare = (trace, cursor, middle) => {
        const state = { cursor, screen: decHardRows(partialEraseA, middle, partialEraseTail) };
        assert.deepEqual(capture(peer), state, `${mode}: ${trace}`);
        expected[mode][trace] = state;
        actual[mode][trace] = capture(view.term);
      };
      await both('\x1b[4;5H\x1b[?2J');
      assert.deepEqual(decHardCursor(view.term), [4, 5]);
      assert.deepEqual(decHardCursor(peer), [4, 5]);
      expected[mode] = {}; actual[mode] = {};
      resize(56);
      compare('after widen', [4, 5], decHardMiddle);
      await both(firstWrite);
      compare('after first write', [4, nextColumn], afterFirst + partialEraseB);
      resize(46);
      compare('after second shrink', [4, nextColumn], afterFirst + partialEraseB);
      resize(56);
      compare('after second widen', [4, nextColumn], afterFirst + partialEraseB);
      await both('!');
      compare('after second write', [4, nextColumn + 1], afterSecond + partialEraseB);
      assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
      assert.equal(reset.mock.callCount(), 0);
    }
    assert.deepEqual(actual, expected);
  });
}

test('D1/W4: partial DECSCA selective erase preserves the empty rows and leading blanks before its tail', { timeout: 2000 }, async t => {
  const actual = {}, expected = {};
  for (const [mode, enter] of partialEraseModes) for (const skip of ['', 'TAIL']) {
    const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter, partialErasePrefix + skip);
    const key = `${mode}/${skip ? 'only 5678' : 'whole tail'}`;
    const state = decHardRows('', '', skip ? '    5678' : partialEraseTail);
    await both('\x1b[?2J');
    assert.deepEqual(decHardScreen(peer), state);
    resize(56);
    assert.deepEqual(decHardScreen(peer), state);
    expected[key] = state;
    actual[key] = decHardScreen(view.term);
    assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56]]);
    assert.equal(reset.mock.callCount(), 0);
  }
  assert.deepEqual(actual, expected);
});

function decCells(term, row, cols = term.cols) {
  const line = term.buffer.active.getLine(row - 1);
  return Array.from({ length: cols }, (_, col) => {
    const cell = line.getCell(col);
    return [cell.getChars(), Boolean(cell.isProtected())];
  });
}

function decCellDifferences(term, peer, phase) {
  const diffs = [];
  const actual = decHardScreen(term), expected = decHardScreen(peer);
  for (let row = 1; row <= 12; row++) {
    const a = actual[row - 1], e = expected[row - 1];
    if (a.text !== e.text || a.isWrapped !== e.isWrapped) diffs.push({ phase, row, actual: a, expected: e });
    const ac = decCells(term, row), ec = decCells(peer, row);
    for (let col = 0; col < ac.length; col++) {
      if (ac[col][0] !== ec[col][0] || ac[col][1] !== ec[col][1]) {
        diffs.push({ phase, row, col: col + 1, actual: ac[col], expected: ec[col] });
      }
    }
  }
  return diffs;
}

test('D1/W4: DECSED cannot revive protected tail cells overwritten by live narrow output', { timeout: 2000 }, async t => {
  const diffs = [];
  for (const [mode, enter] of partialEraseModes) for (const write of ['', 'REPLACED', 'R']) {
    const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter);
    const label = `${mode}/${write || 'untouched'}`;
    await both((write ? '\x1b[5;1H' + write : '') + '\x1b[8;1H');
    assert.deepEqual(decHardCursor(view.term), [8, 1]);
    assert.deepEqual(decHardCursor(peer), [8, 1]);
    for (const row of [3, 4]) assert.deepEqual(decCells(view.term, row), decCells(peer, row));
    const before = Array.from(partialEraseTail, (ch, i) => i < write.length ? [write[i], false] : [ch, true]);
    const visible = decCells(view.term, 5, 8);
    assert.deepEqual(decCells(peer, 5, 8), before);
    assert.deepEqual(visible.slice(0, write.length), before.slice(0, write.length), `${label}: writes match before erase`);
    // For the untouched suffix normalize only genuinely hidden empty cells to the peer value.
    const projected = visible.map((cell, i) => i >= write.length && cell[0] === '' && !cell[1] ? before[i] : cell);
    assert.deepEqual(projected, before, `${label}: the visible projection did not change other cells`);
    const after = before.map((cell, i) => i < write.length ? ['', false] : cell);
    await both('\x1b[?2J');
    for (const [phase, cols] of [['erased at 46', 46], ['first widen', 56], ['second shrink', 46], ['second widen', 56]]) {
      if (view.term.cols !== cols) resize(cols);
      assert.deepEqual(decCells(peer, 5, 8), after, `${label}/${phase}`);
      const delta = decCellDifferences(view.term, peer, `${label}/${phase}`);
      if (!write) assert.deepEqual(delta, [], 'the untouched protected tail is the positive control');
      else diffs.push(...delta);
    }
    assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
    assert.equal(reset.mock.callCount(), 0);
  }
  assert.deepEqual(diffs, []);
});

async function decEditFixture(t, initial, peerInitial = initial, peerWidth = 56) {
  class BufferTerminal extends Terminal { open() {} }
  const { view, container, calls } = makeView({ TerminalCtor: BufferTerminal,
    initialCols: 56, initialRows: 12, cellMetrics: { w: 8, h: 16 } });
  container.clientHeight = 12 * 16;
  const peer = new Terminal({ cols: peerWidth, rows: 12, scrollback: 0 });
  t.after(() => { view.dispose(); peer.dispose(); });
  const encoder = new TextEncoder();
  const paint = (method, text) => new Promise(resolve => {
    const parsed = view.term.onWriteParsed(() => { parsed.dispose(); resolve(); });
    view[method](encoder.encode(text));
  });
  const peerWrite = text => new Promise(resolve => peer.write(text, resolve));
  const both = async text => { await paint('writeDelta', text); await peerWrite(text); };
  const resize = cols => {
    container.clientWidth = cols * 8;
    view.fit({ immediate: true, sync: true });
    if (peer.cols !== cols) peer.resize(cols, 12);
    assert.equal(view.term.cols, cols);
  };
  view.open();
  assert.equal(view.term.options.scrollback, 0);
  await paint('writeSnapshot', initial);
  await peerWrite(peerInitial);
  const reset = t.mock.method(view.term, 'reset');
  resize(46);
  return { view, peer, calls, reset, both, resize };
}

test('D1/W4: ?0J cannot restore a hidden tail invalidated by a combining-cell edit', { timeout: 2000 }, async t => {
  const prefix = '\x1b[3;1He\u0301' + 'A'.repeat(45) + decHardMiddle;
  const park = '\x1b[8;1H';
  const initial = prefix + protectCells(true) + partialEraseTail + protectCells(false) + park;
  const diffs = [];
  for (const erase of [false, true]) {
    // A narrow peer seeded with the authoritative visible cells represents an invalidated local stash.
    const { view, peer, calls, reset, both, resize } = await decEditFixture(t, initial, prefix + park, 46);
    assert.deepEqual(decCellDifferences(view.term, peer, 'narrow visible cells'), []);
    await both('\x1b[3;1He\u0300' + park);
    assert.deepEqual(decCells(view.term, 3, 1), [['e\u0300', false]]);
    assert.deepEqual(decCellDifferences(view.term, peer, 'after edit'), []);
    if (erase) await both('\x1b[5;1H\x1b[?0J' + park);
    resize(56);
    assert.deepEqual(decCells(peer, 5, 8), Array.from({ length: 8 }, () => ['', false]));
    assert.equal(decHardScreen(peer).some(row => row.text.includes(partialEraseTail)), false);
    const delta = decCellDifferences(view.term, peer, erase ? 'with ?0J' : 'without ?0J');
    if (erase) diffs.push(...delta);
    else assert.deepEqual(delta, [], 'ordinary widening already respects the edit');
    assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56]]);
    assert.equal(reset.mock.callCount(), 0);
  }
  assert.deepEqual(diffs, []);
});

test('D1/W4: partial ED0 leaves a hard empty row; a later FRESH never rejoins the old group', { timeout: 2000 }, async t => {
  const park = '\x1b[8;1H';
  const { view, peer, calls, reset, both, resize } = await decEditFixture(t, '\x1b[3;1H' + partialErasePrefix + partialEraseTail + park);
  await both('\x1b[4;11H\x1b[0J' + park);
  assert.deepEqual(eraseProbeRows(view.term, 2, 3), [partialEraseA, 'MIDDLE1234', '']);
  assert.deepEqual(eraseProbeRows(peer, 2, 3), [partialEraseA, 'MIDDLE1234', '']);
  resize(56);
  assert.deepEqual(decHardScreen(peer)[3], { text: '', isWrapped: false });
  const diffs = decCellDifferences(view.term, peer, 'widen after ED0');
  await both('\x1b[4;1HFRESH');
  assert.deepEqual(decHardScreen(peer)[3], { text: 'FRESH', isWrapped: false });
  diffs.push(...decCellDifferences(view.term, peer, 'addressed FRESH at 56'));
  resize(46);
  const fresh = term => decHardScreen(term).filter(row => row.text.includes('FRESH'));
  assert.deepEqual(fresh(peer), [{ text: 'FRESH', isWrapped: false }]);
  assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46]]);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual({ diffs, fresh: fresh(view.term) }, { diffs: [], fresh: fresh(peer) });
});

test('D1/W4: an addressed FRESH after partial ED0 cannot truncate the untouched preceding text on a width round trip', { timeout: 2000 }, async t => {
  const park = '\x1b[8;1H';
  const { view, peer, calls, reset, both, resize } = await decEditFixture(t, '\x1b[3;1H' + partialErasePrefix + partialEraseTail + park);
  const row3 = partialEraseA + 'MIDDLE1234';
  await both('\x1b[4;11H\x1b[0J' + park);
  resize(56);
  assert.deepEqual(decHardScreen(peer), decHardRows(row3));
  assert.deepEqual(decCellDifferences(view.term, peer, 'first widen after ED0'), []);
  await both('\x1b[4;1HFRESH');
  assert.deepEqual(decHardScreen(peer), decHardRows(row3, 'FRESH'));
  assert.deepEqual(decCellDifferences(view.term, peer, 'after addressed FRESH'), []);
  resize(46);
  // The native peer may move the hard row down at narrow width; FRESH must not join the previous row.
  const fresh = term => decHardScreen(term).filter(row => row.text.includes('FRESH'));
  assert.deepEqual(fresh(peer), [{ text: 'FRESH', isWrapped: false }]);
  assert.deepEqual(fresh(view.term), fresh(peer));
  resize(56); // no intervening output: MIDDLE1234 was neither erased nor overwritten
  assert.deepEqual(decHardScreen(peer), decHardRows(row3, 'FRESH'));
  assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
  assert.equal(reset.mock.callCount(), 0);
  assert.deepEqual(decCellDifferences(view.term, peer, 'second widen preserves both hard rows'), []);
});

test('D1/W4: DECSED never revives the old protected tail after newer REPLACED output is erased by EL2', { timeout: 2000 }, async t => {
  const blank = Array.from({ length: 8 }, () => ['', false]);
  const diffs = [];
  for (const [mode, enter] of partialEraseModes) {
    const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter);
    await both('\x1b[5;1HREPLACED');
    const replacement = Array.from('REPLACED', ch => [ch, false]);
    assert.deepEqual(decCells(view.term, 5, 8), replacement);
    assert.deepEqual(decCells(peer, 5, 8), replacement);
    await both('\x1b[5;1H\x1b[2K'); // a parsed standalone write, before any DECSED
    assert.deepEqual(decCells(view.term, 5, 8), blank, `${mode}: 2K cleared the new cells and their protection`);
    assert.deepEqual(decCells(peer, 5, 8), blank);
    await both('\x1b[8;1H\x1b[?2J');
    for (const [phase, cols] of [['DECSED at 46', 46], ['first widen', 56], ['second shrink', 46], ['second widen', 56]]) {
      if (view.term.cols !== cols) resize(cols);
      assert.deepEqual(decCells(peer, 5, 8), blank, `${mode}/${phase}`);
      assert.deepEqual(decHardScreen(peer)[4], { text: '', isWrapped: false });
      diffs.push(...decCellDifferences(view.term, peer, `${mode}/${phase}`));
    }
    assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
    assert.equal(reset.mock.callCount(), 0);
  }
  assert.deepEqual(diffs, []);
});

const decShiftTail = Array.from('AIL5678', ch => [ch, true]);
const decShiftBlank = ['', false];
for (const [kind, cases] of [
  ['DCH', [
    ['1P', 'R', 'AIL5678', [...decShiftTail, decShiftBlank, decShiftBlank]],
    ['1P', '', 'AIL5678', [...decShiftTail, decShiftBlank, decShiftBlank]],
    ['8P', 'R', '', Array.from({ length: 9 }, () => decShiftBlank)],
  ]],
  ['ICH', [['1@', 'R', '  AIL5678', [decShiftBlank, decShiftBlank, ...decShiftTail]]]],
]) {
  test(`D1/W4: narrow ${kind} shifts surviving DECSCA cells through DECSED and width round trips`, { timeout: 2000 }, async t => {
    const diffs = [];
    for (const [mode, enter] of partialEraseModes) for (const joined of [true, false]) {
      for (const [op, first, text, expected] of cases) {
        const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter);
        const label = `${mode}/${joined ? 'one write' : 'separate writes'}/${op}/${first || 'no overwrite'}`;
        const steps = [...(first ? ['\x1b[5;1H' + first] : []), '\x1b[5;1H\x1b[' + op, '\x1b[8;1H\x1b[?2J'];
        assert.deepEqual(decCells(peer, 5, 8), Array.from(partialEraseTail, ch => [ch, true]));
        if (joined) await both(steps.join(''));
        else for (const bytes of steps) await both(bytes);
        for (const [phase, cols] of [['after DECSED', 46], ['first widen', 56], ['second shrink', 46], ['second widen', 56]]) {
          if (view.term.cols !== cols) resize(cols);
          assert.deepEqual(decCells(peer, 5, 9), expected, `${label}/${phase}`);
          assert.deepEqual(decHardScreen(peer)[4], { text, isWrapped: false });
          const delta = decCellDifferences(view.term, peer, `${label}/${phase}`);
          if (op === '8P') assert.deepEqual(delta, [], 'deleting all eight cells remains the positive control');
          else diffs.push(...delta);
        }
        assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
        assert.equal(reset.mock.callCount(), 0);
      }
    }
    assert.deepEqual(diffs, []);
  });
}

for (const [name, cases] of [
  ['first-column ICH', [
    { col: 1, op: '1@', write: 'R', tail: ' RAIL5678' },
    { col: 1, op: '1@', write: 'R', tail: '  AIL5678', erase: true, control: true },
    { col: 1, op: '1P', write: 'R', tail: 'AIL5678', control: true },
    { col: 1, op: '1@', write: '', tail: ' TAIL5678', control: true },
  ]],
  ['offset DCH and ICH', [
    { col: 3, op: '2P', write: 'R', tail: 'RA5678' },
    { col: 3, op: '2@', write: 'R', tail: 'RA  IL5678' },
  ]],
]) {
  test(`D1/W4: ${name} keeps the latest unprotected R and the shifted tail on a direct widen`, { timeout: 2000 }, async t => {
    const diffs = [];
    for (const [mode, enter] of partialEraseModes) for (const joined of [true, false]) {
      for (const { col, op, write, tail, erase, control } of cases) {
        const { view, peer, calls, reset, both, resize } = await decHardFixture(t, mode, enter);
        // Native alternate resizes do not reflow. Verify its narrow cells against an
        // independent normal-buffer reference fed the same PTY bytes, then let that reference reflow.
        const widePeer = mode === 'normal' ? peer : new Terminal({ cols: 46, rows: 12, scrollback: 0 });
        const writePeer = bytes => new Promise(resolve => widePeer.write(bytes, resolve));
        if (widePeer !== peer) {
          t.after(() => widePeer.dispose());
          await writePeer('\x1b[3;1H' + protectCells(true) + partialErasePrefix + partialEraseTail + protectCells(false) + '\x1b[8;1H');
        }
        const steps = [...(write ? ['\x1b[5;1H' + write] : []), `\x1b[5;${col}H\x1b[${op}`,
          '\x1b[8;1H' + (erase ? '\x1b[?2J' : '')];
        for (const bytes of joined ? [steps.join('')] : steps) {
          await both(bytes);
          if (widePeer !== peer) await writePeer(bytes);
        }
        const label = `${mode}/${joined ? 'one write' : 'separate writes'}/${col}/${op}/${write || 'no overwrite'}/${erase ? 'DECSED' : 'no erase'}`;
        assert.deepEqual(decCellDifferences(peer, widePeer, `${label}/narrow peer`), []);
        const shifted = Array.from(tail, ch => ch === ' ' ? ['', false] : [ch, ch !== 'R']);
        assert.deepEqual(decCells(widePeer, 5, shifted.length), shifted);
        const expected = erase ? decHardRows(partialEraseA, decHardMiddle, tail)
          : decHardRows(partialEraseA + 'MIDDLE1234', partialEraseB + tail);
        if (!erase) expected[3].isWrapped = true;
        const row = erase ? 5 : 4, start = erase ? 0 : partialEraseB.length;
        for (const [phase, cols] of [['first widen', 56], ['second shrink', 46], ['second widen', 56]]) {
          resize(cols);
          if (widePeer !== peer) widePeer.resize(cols, 12);
          if (cols !== 56) continue; // only compare on-screen at the common delivery width
          assert.deepEqual(decHardScreen(widePeer), expected, `${label}/${phase}`);
          assert.deepEqual(decCells(widePeer, row).slice(start, start + shifted.length), shifted);
          const delta = decCellDifferences(view.term, widePeer, `${label}/${phase}`);
          if (control) assert.deepEqual(delta, [], 'the parallel erase/deletion/no-overwrite control must stay green');
          else diffs.push(...delta);
        }
        assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
        assert.equal(reset.mock.callCount(), 0);
      }
    }
    assert.deepEqual(diffs, []);
  });
}

for (const fixed of [true, false]) {
  test(`D1/W4: shifting an independent ${fixed ? 'protected FIXED-ROW5' : 'EL2-created NEW-ROW5'} cannot edit the preceding wrapped tail`, { timeout: 2000 }, async t => {
    const diffs = [];
    for (const [mode, enter] of partialEraseModes) for (const op of ['', '1@', '1P']) {
      class BufferTerminal extends Terminal { open() {} }
      const { view, container, calls } = makeView({ TerminalCtor: BufferTerminal,
        initialCols: 56, initialRows: 12, cellMetrics: { w: 8, h: 16 } });
      container.clientHeight = 12 * 16;
      // A native normal peer reflows the group at 46; address its same hard-row object,
      // not the numeric row which happens to hold Corral's hard row before widening.
      const peer = new Terminal({ cols: 56, rows: 12, scrollback: 0 });
      t.after(() => { view.dispose(); peer.dispose(); });
      const encoder = new TextEncoder();
      const paint = (method, text) => new Promise(resolve => {
        const parsed = view.term.onWriteParsed(() => { parsed.dispose(); resolve(); });
        view[method](encoder.encode(text));
      });
      const peerWrite = text => new Promise(resolve => peer.write(text, resolve));
      const resize = cols => {
        container.clientWidth = cols * 8;
        view.fit({ immediate: true, sync: true });
        peer.resize(cols, 12);
        assert.equal(view.term.cols, cols);
      };
      const mark = fixed ? 'FIXED-ROW5' : 'NEW-ROW5', park = '\x1b[8;1H';
      const initial = (fixed ? '\x1b[5;1H' + protectCells(true) + mark : '') + '\x1b[3;1H' + protectCells(true)
        + partialErasePrefix + partialEraseTail + protectCells(false) + park;
      const protectedTail = Array.from(partialEraseTail, ch => [ch, true]);
      view.open();
      assert.equal(view.term.options.scrollback, 0);
      await paint('writeSnapshot', enter + initial);
      await peerWrite(initial);
      assert.equal(view.term.buffer.active.type, mode);
      assert.deepEqual(decCellDifferences(view.term, peer, 'initial 56'), []);
      const reset = t.mock.method(view.term, 'reset');
      resize(46);
      assert.deepEqual(decCells(peer, 5, 8), protectedTail, 'native peer reflow put the real tail on row 5');
      if (!fixed) {
        await paint('writeDelta', '\x1b[5;1H\x1b[2K' + mark + park);
        await peerWrite('\x1b[6;1H\x1b[2K' + mark + park);
      }
      const peerRow = decHardScreen(peer).findIndex(row => row.text === mark) + 1;
      assert.equal(peerRow, 6, 'operate on the peer’s same independent object, below its real tail');
      assert.deepEqual(decHardScreen(view.term)[4], { text: mark, isWrapped: false });
      assert.deepEqual(decHardScreen(peer)[peerRow - 1], { text: mark, isWrapped: false });
      const shift = row => `\x1b[${row};1H` + (op ? `\x1b[${op}` : '') + park;
      await paint('writeDelta', shift(5));
      await peerWrite(shift(peerRow));
      const shifted = op === '1@' ? ' ' + mark : op === '1P' ? mark.slice(1) : mark;
      const cells = Array.from(shifted, ch => ch === ' ' ? ['', false] : [ch, fixed]);
      const ownRow = { text: shifted, isWrapped: false };
      assert.deepEqual(decCells(view.term, 5, cells.length), cells);
      assert.deepEqual(decCells(peer, peerRow, cells.length), cells);
      assert.deepEqual(decHardScreen(view.term)[4], ownRow);
      assert.deepEqual(decHardScreen(peer)[peerRow - 1], ownRow);
      const want = decHardRows(partialEraseA + 'MIDDLE1234', partialEraseB + partialEraseTail, shifted);
      want[3].isWrapped = true;
      for (const [phase, cols] of [['first widen', 56], ['second shrink', 46], ['second widen', 56]]) {
        resize(cols);
        if (cols !== 56) continue;
        const label = `${mode}/${op || 'unshifted'}/${phase}`;
        assert.deepEqual(decHardScreen(peer), want, label);
        assert.deepEqual(decCells(peer, 4).slice(36, 44), protectedTail);
        assert.deepEqual(decCells(view.term, 5, cells.length), cells, 'the addressed hard row itself changed as requested');
        const delta = decCellDifferences(view.term, peer, label);
        if (op) diffs.push(...delta);
        else assert.deepEqual(delta, [], 'the same independent row without a shift keeps the tail');
      }
      assert.deepEqual(calls.resize, [[12, 56], [12, 46], [12, 56], [12, 46], [12, 56]]);
      assert.equal(reset.mock.callCount(), 0);
    }
    assert.deepEqual(diffs, []);
  });
}

test('snapshot 清屏重建、delta 追加；快照补回车语义而不改 delta', async () => {
  const { view } = makeView();
  view.open();
  const snap = new Uint8Array([0x41, 0x1b, 0x5b, 0x31, 0x3b, 0x31, 0x48]);
  view.writeSnapshot(snap);
  assert.equal(view.term.resets, 1);
  assert.equal(view.term.writes[0], snap, '整段原样喂给 xterm，不 trim、不按行拆');
  view.writeDelta(new Uint8Array([0x42]));
  await sleep(0);
  assert.equal(view.term.resets, 1);
  assert.equal(view.term.writes.length, 2);
  view.dispose();
});

test('snapshot 裸 LF 隐含 CR，delta 保持原始字节', async () => {
  const { view } = makeView();
  view.open();
  const snap = new Uint8Array([0x41, 0x0a, 0x42]);
  view.writeSnapshot(snap);
  assert.deepEqual([...view.term.writes[0]], [0x41, 0x0d, 0x0a, 0x42]);
  assert.deepEqual([...snap], [0x41, 0x0a, 0x42], 'snapshot source bytes are not mutated');

  const delta = new Uint8Array([0x43, 0x0a]);
  view.writeDelta(delta);
  await sleep(0);
  assert.equal(view.term.writes.length, 2);
  assert.equal(view.term.writes[1], delta, 'delta stays byte-identical');
  view.dispose();
});

test('delta burst is coalesced into one ordered complete xterm write', async () => {
  const { view } = makeView();
  view.open();
  const chunks = [new Uint8Array([0x41]), new Uint8Array([0x42, 0x43]), new Uint8Array([0x44])];
  for (const chunk of chunks) assert.equal(view.writeDelta(chunk), true);
  assert.equal(view.term.writes.length, 0, 'delta burst waits for the scheduler');
  await sleep(0);
  assert.equal(view.term.writes.length, 1);
  assert.deepEqual([...view.term.writes[0]], [0x41, 0x42, 0x43, 0x44]);
  view.dispose();
});

test('macOS input echo skips frame batching while keeping writes single-flight', async () => {
  setNativeEngineForTests({ platform: 'macos' });
  const { view } = makeView();
  const callbacks = [];
  view.term.write = (data, callback) => { view.term.writes.push(data); callbacks.push(callback); };
  try {
    view.open();
    view.term.emitData('a');
    view.writeDelta(new Uint8Array([65]));
    assert.equal(view.term.writes.length, 1, 'the first echo enters xterm immediately');
    view.term.emitData('b');
    view.writeDelta(new Uint8Array([66]));
    assert.equal(view.term.writes.length, 1, 'an unfinished parse still owns the writer');
    callbacks.shift()();
    assert.equal(view.term.writes.length, 2, 'pending input echo follows the completed parse without a frame wait');
    callbacks.shift()();
    view.writeDelta(new Uint8Array([67]));
    assert.equal(view.term.writes.length, 2, 'unsolicited output retains batching');
    await sleep(0);
    assert.deepEqual(view.term.writes.map(d => [...d]), [[65], [66], [67]]);
  } finally {
    view.dispose();
    resetNativeEngineForTests();
  }
});

test('delta backlog overflow requests snapshot recovery instead of silently dropping', async () => {
  const recoveries = [];
  const { view } = makeView({
    maxPendingWriteBytes: 4,
    onWriteBackpressure: (info) => recoveries.push(info),
  });
  view.open();
  assert.equal(view.writeDelta(new Uint8Array([1, 2, 3])), true);
  assert.equal(view.writeDelta(new Uint8Array([4, 5])), false);
  assert.deepEqual(recoveries, [{ queuedBytes: 3, maxPendingBytes: 4 }]);
  await sleep(0);
  assert.equal(view.term.writes.length, 0, 'overflow clears the queued stale deltas only with recovery signalled');

  view.writeSnapshot(new Uint8Array([9]));
  assert.equal(view.term.writes.length, 1);
  assert.deepEqual([...view.term.writes[0]], [9]);
  assert.equal(view.writeDelta(new Uint8Array([10])), true);
  await sleep(0);
  assert.deepEqual([...view.term.writes[1]], [10]);
  view.dispose();
});

test('parseAnsi 只解 SGR，其余 ESC 吞掉', () => {
  const segs = parseAnsi('\x1b[31mred\x1b[0mplain\x1b[2Jgone');
  assert.deepEqual(segs.map((s) => s.text), ['red', 'plaingone']);
  assert.equal(segs[0].fg, '#c0392b');
  assert.equal(segs[1].fg, null);
});

test('parseAnsi 不生成标记，尖括号原样留在片段文本里', () => {
  const segs = parseAnsi('<script> & "x"');
  assert.equal(segs.length, 1);
  assert.equal(segs[0].text, '<script> & "x"');   // React 渲染片段自带转义，不需要预转义
});

test('焦点列实心不闪烁、失焦列空心：cursorBlink:false (UI-SPEC §6.2) + outline inactive + focus/blur', () => {
  const { view } = makeView();
  view.open();
  assert.equal(view.term.opts.cursorBlink, false);
  assert.equal(view.term.opts.cursorStyle, 'block');
  assert.equal(view.term.opts.cursorInactiveStyle, 'outline');
  view.focus();
  assert.equal(view.term.focused, true);
  view.blur();
  assert.equal(view.term.focused, false);
  view.dispose();
});

test('Cursor provider suppresses the parked hardware cursor after every write', () => {
  const { view } = makeView({ hideCursor: true });
  view.open();
  assert.equal(view.term.opts.cursorBlink, false);
  assert.equal(view.term.opts.cursorInactiveStyle, 'none');
  assert.deepEqual([...view.term.writes[0]], [0x1b, 0x5b, 0x3f, 0x32, 0x35, 0x6c]);
  view.writeSnapshot(new Uint8Array([0x41]));
  assert.deepEqual([...view.term.writes[1]], [0x41, 0x1b, 0x5b, 0x3f, 0x32, 0x35, 0x6c]);
  view.dispose();
});

test('Cursor IME anchor follows the visible Add a follow-up row', () => {
  const { view } = makeView({ hideCursor: true });
  let lineText = '→ Add a follow-up';
  view.term.buffer.active.getLine = (index) => index === 5
    ? { translateToString: () => lineText }
    : null;
  view.open();
  assert.equal(view.term.textarea.style.left, '16px');
  assert.equal(view.term.textarea.style.top, '80px');
  assert.equal(view.term.textarea.style.width, '8px');
  assert.equal(view.term.composition.style.left, '16px');
  assert.equal(view.term.composition.style.top, '80px');

  // After the placeholder is replaced, keep the same visible row and follow its end.
  lineText = '→ hello';
  view._syncCursorAnchor();
  assert.equal(view.term.textarea.style.left, '56px');
  assert.equal(view.term.textarea.style.top, '80px');
  view.dispose();
});

test('Cursor IME anchor wins after xterm rewrites helper styles', () => {
  const previousObserver = globalThis.MutationObserver;
  const observers = [];
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() {}
  };
  let view;
  try {
    ({ view } = makeView({ hideCursor: true }));
    view.term.buffer.active.getLine = (index) => index === 5
      ? { translateToString: () => '→ Add a follow-up' }
      : null;
    view.open();
    view.term.textarea.style.top = '414px';
    view.term.composition.style.top = '414px';
    for (const observer of observers) observer.callback();
    assert.equal(view.term.textarea.style.top, '80px');
    assert.equal(view.term.composition.style.top, '80px');
  } finally {
    view?.dispose();
    if (previousObserver) globalThis.MutationObserver = previousObserver;
    else delete globalThis.MutationObserver;
  }
});

test('onData 把按键交给调用方；disableStdin 为 false', () => {
  const got = [];
  const { view } = makeView({ onData: (d) => got.push(d) });
  view.open();
  assert.equal(view.term.opts.disableStdin, false);
  view.term.emitData('x');
  assert.deepEqual(got, ['x']);
  view.dispose();
});

test('onBinary 把 X10 原始二进制 code units 交给调用方', () => {
  const got = [];
  const { view } = makeView({ onBinary: (d) => got.push(d) });
  view.open();
  const report = String.fromCharCode(0x1b, 0x5b, 0x4d, 0x20, 0xc8, 0xc9);
  view.term.emitBinary(report);
  assert.deepEqual(got, [report]);
  view.dispose();
});

test('fit follows changed renderer metrics without DOM measurement or a stale cell cache', () => {
  const { view, calls } = makeView();
  view.term.element.querySelector = () => { throw new Error('fit must not measure DOM'); };
  view.fit({ immediate: true, sync: true });
  assert.equal(view.cols, 100);
  view.term._core._renderService.dimensions.css.cell = { width: 7.5, height: 15 };
  view.fit({ immediate: true, sync: true });
  assert.equal(view.cols, 106);
  assert.equal(view.rows, 26);
  assert.deepEqual(calls.resize.at(-1), [26, 106]);
  view.dispose();
});
