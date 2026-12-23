import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProviderSelection } from '../src/lib/providerSelection.js';
import {
  createMultiWorkspace,
  createWorkspaceTab,
  openSessionInActiveTab,
  smartOpenSession,
  removeSessionFromWorkspace,
  getLeaves,
} from '../src/lib/workspaceLayout.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const source = (path) => readFileSync(join(ROOT, path), 'utf8');

test('agent lifecycle UI is capability-driven and uses typed request state', () => {
  const app = source('App.jsx');
  const dialog = source('components/chrome/NewAgentDialog.jsx');
  const closeDialog = source('components/chrome/CloseAgentDialog.jsx');
  const agents = source('components/sidebar/AgentsList.jsx');
  const dialogSelection = source('lib/providerSelection.js');
  const spaces = source('components/sidebar/SpacesList.jsx');
  const sidebarCss = source('components/sidebar/sidebar.css');
  const pane = source('components/terminal/TerminalPane.jsx');
  assert.match(app, /getAgentLaunchers/);
  assert.match(app, /dm\.createAgent\(/);
  assert.match(app, /dm\.closeSession\(/);
  // Close completion is DeviceManager's two-fact outcome, not a row leaving the list.
  assert.match(app, /onCloseOutcome: \(o\) => onCloseOutcomeRef\.current\?\.\(o\)/);
  assert.doesNotMatch(app, /awaitingListing|agentByKey\.has\(closePending/);
  assert.match(app, /removeSessionFromWorkspace/);
  assert.doesNotMatch(app, /globalThis\.confirm|window\.confirm/);
  assert.match(dialog, /launchers\.map/);
  assert.match(dialog, /supports_bypass/);
  assert.match(dialog, /resolveProviderSelection/);
  assert.match(dialog, /wasOpen/);
  assert.match(dialogSelection, /options\.some/);
  assert.match(dialog, /nad-bypass.*is-disabled/);
  assert.match(dialog, /!bypassSupported/);
  assert.doesNotMatch(dialog, /const PROVIDERS\s*=/);
  assert.match(closeDialog, /onConfirm/);
  assert.doesNotMatch(closeDialog, /window\.confirm|globalThis\.confirm/);
  assert.match(app, /key: 'close'/);
  assert.match(app, /关闭 agent-cli/);
  assert.doesNotMatch(app, /onCloseAgent/);
  assert.doesNotMatch(agents, /XIcon|agents-row-close|onClose/);
  assert.doesNotMatch(spaces, /XIcon|close Agent/i);
  assert.doesNotMatch(sidebarCss, /agents-row-close/);
  assert.match(pane, /hideCursor: agent\.provider === 'cursor'/);
});

test('provider selection survives launcher refreshes and only resets when invalid', () => {
  const launchers = [
    { provider: 'pi' },
    { provider: 'codex' },
    { provider: 'cursor' },
    { provider: 'grok' },
  ];
  let selected = resolveProviderSelection('', launchers, true);
  assert.equal(selected, 'pi');
  for (const provider of ['codex', 'cursor', 'grok']) {
    selected = provider; // the user clicks a tile
    selected = resolveProviderSelection(selected, [...launchers], false); // parent re-render
    assert.equal(selected, provider);
  }
  assert.equal(resolveProviderSelection('missing', launchers, false), 'pi');
});

test('authoritative listing gates lifecycle workspace reconciliation across tabs', () => {
  let state = createMultiWorkspace();
  state = openSessionInActiveTab(state, 'device::first');
  state = createWorkspaceTab(state);
  state = openSessionInActiveTab(state, 'device::second');
  state = { ...state, previewUid: 'device::preview', root: { kind: 'leaf', uid: 'device::preview' }, activeUid: 'device::preview' };

  const before = removeSessionFromWorkspace(state, 'device::created');
  assert.deepEqual(before, state, 'create result alone must not mutate workspace');

  const after = removeSessionFromWorkspace(state, 'device::first');
  assert.deepEqual(getLeaves(after.tabs[0].root), []);
  assert.deepEqual(getLeaves(after.tabs[1].root), ['device::second']);
  assert.equal(after.previewUid, 'device::preview');
});

test('closing the preview uid clears only the transient preview slot', () => {
  let state = createMultiWorkspace();
  state = openSessionInActiveTab(state, 'device::first');
  state = smartOpenSession(state, 'device::preview');
  assert.equal(state.previewUid, 'device::preview');
  const next = removeSessionFromWorkspace(state, 'device::preview');
  assert.equal(next.previewUid, null);
  assert.deepEqual(getLeaves(next.root), ['device::first']);
});
