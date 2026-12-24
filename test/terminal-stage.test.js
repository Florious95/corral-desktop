import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture, stageOf, leaf, split, tab, setup } from './stage1-app-fixture.js';
import { R, S, uid, rows, catalog } from './stage1-v2-wire-fixture.js';

test('TabBar component matches UI-SPEC §4.1.1 and advisor requirements', async () => {
  const tabBarJsx = await readFile(new URL('../src/components/chrome/TabBar.jsx', import.meta.url), 'utf8');
  const chromeCss = await readFile(new URL('../src/components/chrome/chrome.css', import.meta.url), 'utf8');

  // TabBar structure
  assert.match(tabBarJsx, /className="tb-tabbar"/);
  assert.match(tabBarJsx, /className="tb-tabs-pinned"/);
  assert.match(tabBarJsx, /className="tb-tabs-scroll"/);
  assert.match(tabBarJsx, /tb-tab-lamp/);
  assert.match(tabBarJsx, /className="tb-tab-close"/);

  // Status indicator lamps (working / idle / unknown - 2026-09-16 顾问审查精进，2026-09-24 静态发光裁定)
  assert.match(tabBarJsx, /const status = agent\?\.state \|\| agent\?\.status \|\| 'unknown';/);
  assert.match(chromeCss, /\.tb-tab-lamp\.is-working\s*\{[^}]*background:\s*(var\(--green\)|#34c759|#22c55e);/);
  assert.match(chromeCss, /\.tb-tab-lamp\.is-working\s*\{[^}]*box-shadow:\s*0 0 6px (var\(--green-ring\)|rgba\(34, 197, 94, 0\.6\));/);
  assert.equal(
    /\.tb-tab-lamp\.is-working\s*\{[^}]*animation:\s*tb-lamp-pulse/.test(chromeCss),
    false,
    '.tb-tab-lamp.is-working must NOT have animation: tb-lamp-pulse (prevents 120Hz GPU render lock)',
  );
  // Colours, contrast and the difference between the two are computed in opaque-surfaces.test.js.
  assert.match(chromeCss, /\.tb-tab-lamp\.is-idle\s*\{[^}]*(?:background|border):[^;]*var\(--/);
  assert.match(chromeCss, /\.tb-tab-lamp\.is-unknown\s*\{[^}]*border:[^;]*var\(--/);

  // Pinned tab style (32px 舒适边距，2026-09-16 裁定)
  assert.match(chromeCss, /\.tb-tab-pinned\s*\{[^}]*width:\s*(32px|28px);/);
});

test('TerminalStage (SplitPanes) guarantees same-parent flattened absolute projection', async () => {
  const splitPanesJsx = await readFile(new URL('../src/components/terminal/SplitPanes.jsx', import.meta.url), 'utf8');
  const terminalCss = await readFile(new URL('../src/components/terminal/terminal.css', import.meta.url), 'utf8');

  // Same-parent single DOM container
  assert.match(splitPanesJsx, /className="splitpanes terminal-stage"/);
  assert.match(splitPanesJsx, /previewUid/);
  // How residents are collected is behaviour: perf-w1-panes.test.js opens a ninth session and checks the first commit.
  assert.match(splitPanesJsx, /key=\{uid\}/);
  assert.match(splitPanesJsx, /className=\{`pane-host\$\{isVisible \? '' : ' is-hidden'\}/);

  // Rectangles, visibility, inertness and the close button are checked on the running App:
  // for Windows in perf-w1-panes.test.js, for macOS in the next test.

  // CSS rules for terminal-stage and pane-host
  assert.match(terminalCss, /\.terminal-stage\s*\{[^}]*position:\s*relative;/);
  assert.match(terminalCss, /\.pane-host\s*\{[^}]*position:\s*absolute;/);
  assert.match(terminalCss, /\.pane-host\.is-hidden\s*\{[^}]*visibility:\s*hidden;/);
  assert.match(terminalCss, /\.terminal-stage\[data-platform="macos"\] > \.pane-host\.is-hidden\s*\{[^}]*content-visibility:\s*hidden;/);
  assert.match(terminalCss, /\.pane-close-btn\s*\{/);
});

test('on macOS a visible pane at the bottom follows the live edge of the stage; every other pane has its projected rectangle', async (t) => {
  const [A, B] = [uid('A'), uid('B')];
  const f = await fixture(t, { platform: 'macos', layout: setup([tab('one', { ...split(leaf(A), leaf(B), 0.5), axis: 'y' }, A), tab('two', leaf(uid('B', S)))]) });
  f.auth('A', [catalog(rows([R]))]);
  f.auth('B', [catalog(rows([R, S]))]);
  await f.catalogVisible(A);
  await f.catalogVisible(uid('B', S));
  const s = stageOf(f);
  const look = () => Object.fromEntries(s.hosts().map((h) => {
    const { position, left, top, width, height, bottom, visibility, pointerEvents } = h.style;
    return [h['data-pane-uid'], { box: [position, left, top, width, height, bottom], shown: [visibility, pointerEvents, h.inert, h['aria-hidden']], closes: s.closes(h) }];
  }));
  const shown = ['visible', 'auto', false, undefined], hidden = ['hidden', 'none', true, 'true'];
  assert.deepEqual(look(), {
    [A]: { box: ['absolute', '0px', '0px', '900px', '247px', undefined], shown, closes: 1 },
    [B]: { box: ['absolute', '0px', '253px', '900px', undefined, 0], shown, closes: 1 },
    [uid('B', S)]: { box: ['absolute', '0px', '0px', '900px', '500px', undefined], shown: hidden, closes: 0 },
  });
  f.bar().onSelectTab('tab-two');
  s.render();
  assert.deepEqual(look()[uid('B', S)], { box: ['absolute', '0px', '0px', '900px', undefined, 0], shown, closes: 0 }, 'a single pane has no close button');
});

test('resident split activation suppresses redundant fit and layout-settled work', async () => {
  const paneJsx = await readFile(new URL('../src/components/terminal/TerminalPane.jsx', import.meta.url), 'utf8');

  assert.match(paneJsx, /host\.closest\('\.is-hidden'\)\) return/);
  // That returning to a tab sends nothing is checked on the running App in perf-w1-panes.test.js.
});

test('App wires TabBar into session header and mounts TerminalStage with am.workspace.v1', async () => {
  const appJsx = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');

  // Session header hosts TabBar
  assert.match(appJsx, /<header className=\{`tb-session-header[\s\S]*?<TabBar[\s\S]*?<\/header>/);

  // SplitPanes receives root, tabs, activeUid, and the transient preview uid
  assert.match(appJsx, /<SplitPanes[\s\S]*?root=\{workspace\.root\}[\s\S]*?tabs=\{workspace\.tabs\}[\s\S]*?activeUid=\{workspace\.activeUid\}[\s\S]*?previewUid=\{workspace\.previewUid\}/);

  // Storage persistence with am.workspace.v1
  assert.match(appJsx, /loadWorkspaceFromStorage/);
  assert.match(appJsx, /saveWorkspaceToStorage\(workspace\)/);

  // Level2 unsubscribe on 'all' or 'fav' (Bug 1 regression guard)
  assert.match(appJsx, /if\s*\(selected === 'all' \|\| selected === 'fav'\)\s*\{[^}]*dm\.unsubscribeLevel2\(\);/);

  // Tab right-click menu and Pane right-click menu (Issue #261 & #295: legacy split-up, split-down, and split-right removed)
  assert.match(appJsx, /menu\.kind === 'tab'/);
  assert.doesNotMatch(appJsx, /key: 'split-right'/);
  assert.doesNotMatch(appJsx, /向右分屏/);
  assert.doesNotMatch(appJsx, /key: 'split-down'/);
  assert.doesNotMatch(appJsx, /向下分屏/);
  assert.doesNotMatch(appJsx, /向上分屏/);
});
