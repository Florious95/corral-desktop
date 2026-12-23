// A snapshot rebuilds the whole screen even after a full-screen program used the alternate one.
// Contract: win:diff/draw/rebuild, win:diff/draw/projection (right edge). Real xterm parser and buffer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Terminal } from '@xterm/xterm/lib/xterm.mjs';
import { TerminalView } from '../src/term/TerminalView.js';
import { loadSheets, matchSelector, el, page } from './css-cascade.js';

class BufferTerminal extends Terminal { open() {} }
const enc = new TextEncoder();
const LINES = Array.from({ length: 24 }, (_, i) => `line ${String(i + 1).padStart(2, '0')} of the snapshot`);
const SNAPSHOT = enc.encode(`${LINES.join('\r\n')}\x1b[7;12H`);
function open(t) {
  const box = { isConnected: true, clientWidth: 640, clientHeight: 360, addEventListener() {}, removeEventListener() {} };
  const view = new TerminalView(box, { TerminalCtor: BufferTerminal, disableWebgl: true, initialCols: 80, initialRows: 24, cellMetrics: { w: 8, h: 15 } });
  view.open();
  t.after(() => view.dispose());
  const settle = () => new Promise((done) => { setTimeout(() => view.term.write('', done), 5); });
  const { term } = view;
  return {
    term,
    async snapshot() { view.writeSnapshot(SNAPSHOT); await settle(); },
    async delta(s) { view.writeDelta(enc.encode(s)); await settle(); },
    state() {
      const b = term.buffer.active;
      return { type: b.type, baseY: b.baseY, cursor: [b.cursorY + 1, b.cursorX + 1], rows: Array.from({ length: 24 }, (_, y) => b.getLine(b.baseY + y).translateToString(true)) };
    },
  };
}
const WANT = { type: 'normal', baseY: 0, cursor: [7, 12], rows: LINES };
const CASES = {
  'never in the alternate screen': 'plain text\r\nmore',
  'still in the alternate screen, cursor on row 20': 'old\r\n\x1b[?1049h\x1b[2J\x1b[20;5Hvim',
  'left the alternate screen again': 'old\x1b[12;30H\x1b[?1049h\x1b[2J\x1b[20;5Hvim\x1b[?1049l',
  'a scroll region, colours and origin mode left on': '\x1b[?1049h\x1b[5;10r\x1b[?6h\x1b[1;31;44m\x1b[4;1Hx',
};
for (const [name, before] of Object.entries(CASES)) {
  test(`snapshot after: ${name}`, async (t) => {
    const s = open(t);
    await s.delta(before);
    await s.snapshot();
    assert.deepEqual(s.state(), WANT);
    const cell = s.term.buffer.active.getLine(0).getCell(0);
    assert.deepEqual([cell.isFgDefault(), cell.isBgDefault(), !!cell.isBold()], [true, true, false]);
    await s.snapshot();
    assert.deepEqual(s.state(), WANT, 'the same again the second time');
  });
}
test('after a rebuild later output is read as usual, including leaving the full-screen program', async (t) => {
  const s = open(t);
  await s.delta('\x1b[?1049h\x1b[20;5Hvim');
  await s.snapshot();
  await s.delta('\x1b[24;1H\x1b[2Kprompt$ ');
  assert.deepEqual([s.state().rows[23], s.state().rows[22], s.state().cursor], ['prompt$ ', LINES[22], [24, 9]]);
  await s.delta('\x1b[?1049h\x1b[Hfull');
  assert.equal(s.state().type, 'alternate');
  await s.delta('\x1b[?1049l');
  assert.deepEqual([s.state().type, s.state().rows[0]], ['normal', LINES[0]]);
});
test('the space right of the last column is less than one cell', () => {
  for (let width = 600; width < 640; width++) {
    const box = { isConnected: true, clientWidth: width, clientHeight: 360, addEventListener() {}, removeEventListener() {} };
    const view = new TerminalView(box, { TerminalCtor: BufferTerminal, disableWebgl: true, cellMetrics: { w: 7.7, h: 15 } });
    view.fit();
    const rest = width - view.term.cols * 7.7;
    assert.ok(rest >= 0 && rest < 7.7, `${width}: ${rest}`);
    view.dispose();
  }
});
