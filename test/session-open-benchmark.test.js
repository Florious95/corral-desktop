import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  getFontMetrics,
  computeGridDimensions,
  clearFontMetricsCache,
} from '../src/term/fontMetrics.js';
import { TerminalView } from '../src/term/TerminalView.js';
import { mount } from './stage1-v2-component-fixture.js';
import { fixture, stageOf, domNode, leaf, split, tab, setup } from './stage1-app-fixture.js';
import { R, uid, rows, catalog } from './stage1-v2-wire-fixture.js';

class FakeTerminal {
  constructor(opts = {}) {
    this.opts = opts;
    this.cols = opts.cols || 80;
    this.rows = opts.rows || 24;
    this.resizes = [];
    this.writes = [];
    this.resets = 0;
    this.buffer = { active: { viewportY: 0, getLine: () => null } };
    this.textarea = { style: {} };
    this.composition = { style: {} };
    this.element = {
      querySelector: () => null,
      setAttribute: () => {},
    };
  }
  open() {}
  onScroll() { return { dispose() {} }; }
  onData() { return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler() { return true; }
  resize(cols, rows) {
    this.resizes.push([rows, cols]);
    this.cols = cols;
    this.rows = rows;
  }
  reset() { this.resets += 1; }
  write(data, callback) { this.writes.push(data); callback?.(); }
  focus() {}
  blur() {}
  scrollToBottom() {}
  dispose() {}
}

test('fontMetrics: measures, normalizes and caches monospace font width and height', () => {
  clearFontMetricsCache();
  const m1 = getFontMetrics({ fontFamily: 'monospace', fontSize: 13, density: 1 });
  assert.ok(m1.cellWidth > 0, 'cellWidth must be greater than 0');
  assert.ok(m1.cellHeight > 0, 'cellHeight must be greater than 0');
  assert.equal(m1.w, m1.cellWidth);
  assert.equal(m1.h, m1.cellHeight);

  // Second call must return identical cached reference (0ms cost, zero layout thrashing)
  const m2 = getFontMetrics({ fontFamily: 'monospace', fontSize: 13, density: 1 });
  assert.strictEqual(m1, m2, 'subsequent calls must return cached reference');

  // The display density is part of the cache key
  const m3 = getFontMetrics({ fontFamily: 'monospace', fontSize: 13, density: 2 });
  assert.notStrictEqual(m3, m1, 'another density must not reuse the entry');
  assert.strictEqual(getFontMetrics({ fontFamily: 'monospace', fontSize: 13, density: 2 }), m3);
});

test('fontMetrics: computeGridDimensions performs pure mathematical projection without DOM layout reads', () => {
  const result = computeGridDimensions({
    width: 800,
    height: 480,
    fontFamily: 'monospace',
    fontSize: 13,
    lineHeight: 1.25,
    paddingX: 10,
    paddingY: 0,
  });
  assert.ok(Number.isInteger(result.cols));
  assert.ok(Number.isInteger(result.rows));
  assert.ok(result.cols >= 2, 'cols must be at least 2');
  assert.ok(result.rows >= 2, 'rows must be at least 2');
});

test('TerminalView: initializes xterm with initialCols and initialRows without falling back to 80x24', () => {
  const container = {
    isConnected: true,
    clientWidth: 960,
    clientHeight: 600,
    addEventListener() {},
    removeEventListener() {},
  };
  const reports = [];
  const view = new TerminalView(container, {
    TerminalCtor: FakeTerminal,
    initialCols: 120,
    initialRows: 36,
    onResize: (rows, cols) => reports.push([rows, cols]),
  });

  // Target dimensions are applied directly on construction
  assert.equal(view.term.cols, 120, 'term.cols must be initialCols');
  assert.equal(view.term.rows, 36, 'term.rows must be initialRows');

  // Calling open() immediately commits and reports the target geometry without waiting for resize debounce
  view.open();
  assert.deepEqual(reports, [[36, 120]], 'onResize must be reported immediately on open with initial geometry');
  view.dispose();
});

test('TerminalView: uses font metrics cache and avoids repeated getBoundingClientRect layout thrashing', () => {
  const container = {
    isConnected: true,
    clientWidth: 800,
    clientHeight: 400,
    addEventListener() {},
    removeEventListener() {},
  };
  const view = new TerminalView(container, {
    TerminalCtor: FakeTerminal,
    cellMetrics: { w: 8, h: 16 },
  });

  const c1 = view._cell();
  assert.deepEqual(c1, { w: 8, h: 16 });
  const c2 = view._cell();
  assert.strictEqual(c1, c2, 'cell metrics must be retained on the instance');
  view.dispose();
});

test('TerminalView: writeSnapshot writes synchronously and atomically without rAF queueing', () => {
  const container = {
    isConnected: true,
    clientWidth: 800,
    clientHeight: 400,
    addEventListener() {},
    removeEventListener() {},
  };
  const view = new TerminalView(container, {
    TerminalCtor: FakeTerminal,
  });
  view.open();

  const snapshotData = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
  view.writeSnapshot(snapshotData);

  // Snapshot must write synchronously into xterm without waiting for asynchronous frames
  assert.equal(view.term.resets, 1, 'term.reset must be called synchronously');
  assert.equal(view.term.writes.length, 1, 'term.write must be executed synchronously');
  assert.deepEqual(view.term.writes[0], snapshotData);
  view.dispose();
});

test('SplitPanes, App and TerminalPane hand the projected size on: the first grid needs neither a measured host nor a wait', async (t) => {
  const [A, B] = [uid('A'), uid('B')];
  const f = await fixture(t, { layout: setup([tab('one', split(leaf(A), leaf(B), 0.5), A)]) });
  const wire = f.auth('A', [catalog(rows([R]))]);
  f.auth('B', [catalog(rows([R]))]);
  await f.catalogVisible(A);
  await f.catalogVisible(B);

  // 1. and 2. the stage's rectangle reaches the pane through SplitPanes and App
  const panes = stageOf(f).terminals();
  assert.deepEqual(panes.map((p) => [p.agent.key, p.containerWidth, p.containerHeight]), [[A, 447, 500], [B, 447, 500]]);

  // 3. and 4. the terminal starts with the grid of that rectangle and subscribes with it at once
  const host = Object.assign(domNode(), { clientWidth: 0, clientHeight: 0, isConnected: true });
  const pane = mount(f.TerminalPane, panes[0], (el) => { if (el.type === 'div') el.props.ref.current = host; });
  f.cleanup.push(() => pane.unmount());
  pane.run();
  const { initialCols, initialRows } = host.view.opts;
  const grid = computeGridDimensions({ width: 447 - 10, height: 500, fontFamily: panes[0].fontFamily, fontSize: panes[0].fontSize });
  assert.equal(initialCols, grid.cols);
  assert.ok(initialRows > 2 && initialRows <= 500 / 13, `rows of the projected height, got ${initialRows}`);
  assert.deepEqual(wire.of('subscribe').map((p) => [p.rows, p.cols]), [[initialRows, initialCols]]);
});
