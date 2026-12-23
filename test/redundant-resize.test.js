import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const source = (path) => readFileSync(join(ROOT, '..', path), 'utf8');

/** The App must let TerminalPane's settled grid subscribe be the sole wire action. */
test('App does not wire TerminalPane onResize to a second network resize', () => {
  const app = source('src/App.jsx');
  const paneStart = app.indexOf('<TerminalPane');
  const paneEnd = app.indexOf('/>', paneStart);
  assert.notEqual(paneStart, -1, 'App must render TerminalPane');
  assert.notEqual(paneEnd, -1, 'TerminalPane JSX must be closed');
  const pane = app.slice(paneStart, paneEnd + 2);
  assert.doesNotMatch(pane, /\bonResize\s*=/);
  assert.doesNotMatch(pane, /\bdm\.resize\s*\(/);

  const terminalPane = source('src/components/terminal/TerminalPane.jsx');
  assert.match(terminalPane, /onResizeRef\.current\?\.\(rows, cols\)/);
  assert.match(terminalPane, /clientRef\.current\?\.subscribe\(target, act\.rows, act\.cols/);
  assert.match(terminalPane, /lastSubscribe/);
  assert.match(terminalPane, /skipped: 'same_geometry'/);
});

test('TerminalPane requests a same-grid snapshot when delta writes overflow', () => {
  const terminalPane = source('src/components/terminal/TerminalPane.jsx');
  assert.match(terminalPane, /onWriteBackpressure:/);
  assert.match(terminalPane, /onWriteBackpressure: \(\) => resubscribe\('write_backpressure'\)/);
  assert.match(terminalPane, /const resubscribe = \(reason\) => \{\s*const grid = gate\.grid;\s*if \(grid\) sendIfNeeded\(\{ type: 'subscribe', rows: grid\.rows, cols: grid\.cols \}, reason, \{ force: true \}\);/);
  const listenerAttach = terminalPane.indexOf('const off = attach ? attach(handleBinary) : null;');
  const open = terminalPane.indexOf('view.open();');
  assert.ok(listenerAttach >= 0 && listenerAttach < open, 'binary frame listener attaches before initial subscribe');
});
