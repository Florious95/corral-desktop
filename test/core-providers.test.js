/*
 * provider inference table (UI-SPEC §8.2/§8.4). The tmux session name is the
 * only provider hint available before a level2 subscription exists, so this
 * table decides which icon the sidebar shows for most rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  inferProvider, inferCanonicalProvider, normalizeProvider,
  providerLabel, PROVIDER_LABEL, PROVIDER_ICON_SLUG, CANONICAL_PROVIDERS,
} from '../src/core/providers.js';

const CASES = [
  ['claude', 'claude-code'],
  ['Claude-Code-2', 'claude-code'],
  ['CLAUDE', 'claude-code'],
  ['my claude run', 'claude-code'],
  ['codex', 'codex'],
  ['Codex-review', 'codex'],
  ['openai-cli', 'codex'],
  ['cursor', 'cursor'],
  ['grok-bot', 'grok'],
  ['opencode', 'opencode'],
  ['kimi', 'kimi'],
  ['Kimi-Code', 'kimi'],
  ['zai', 'zai'],
  ['zcode', 'zai'],
  ['z-code', 'zai'],
  ['glm-4', 'zai'],
  ['pi', 'pi'],
  ['pi-2', 'pi'],
  ['my-pi', 'pi'],
  ['bash', null],
  ['', null],
  ['  ', null],
  [undefined, null],
  [null, null],
  [42, null],
];

test('inferProvider: case-insensitive substring table', () => {
  for (const [name, expected] of CASES) {
    assert.equal(inferProvider(name), expected, `inferProvider(${JSON.stringify(name)})`);
  }
});

test('inferProvider: opencode is not misread as codex', () => {
  assert.equal(inferProvider('opencode'), 'opencode');
  assert.equal(inferProvider('OpenCode-main'), 'opencode');
});

test('every inferred key has a label and an icon slug pair', () => {
  const keys = new Set(CASES.map(([, k]) => k).filter(Boolean));
  for (const k of keys) {
    assert.equal(typeof PROVIDER_LABEL[k], 'string', `label for ${k}`);
    const slug = PROVIDER_ICON_SLUG[k];
    assert.ok(slug && typeof slug.active === 'string' && typeof slug.idle === 'string', `slug for ${k}`);
  }
  for (const k of CANONICAL_PROVIDERS.filter((p) => p !== 'unknown')) assert.ok(PROVIDER_LABEL[k] && PROVIDER_ICON_SLUG[k], `label and slug for ${k}`);
  assert.ok(PROVIDER_LABEL.terminal, 'a plain terminal has a name of its own');
  // Both maps cover the same key set (UI-SPEC §8.2 table).
  assert.deepEqual(Object.keys(PROVIDER_LABEL).sort(), Object.keys(PROVIDER_ICON_SLUG).sort());
});

test('providerLabel falls back to the raw session name', () => {
  assert.equal(providerLabel('claude-code'), 'Claude Code');
  assert.equal(providerLabel(null, 'bash'), 'bash');
  assert.equal(providerLabel(undefined), '');
});

test('canonical provider normalization is exact and fail-closed', () => {
  assert.deepEqual(CANONICAL_PROVIDERS, ['claude_code', 'codex', 'copilot', 'grok', 'cursor', 'pi', 'kiro_cli', 'aider', 'goose', 'opencode', 'antigravity', 'terminal', 'unknown']);
  for (const value of ['claude_code', 'claude-code', 'claude', 'codex', 'copilot', 'grok', 'cursor', 'pi', 'kiro_cli', 'aider', 'goose', 'opencode', 'antigravity', 'terminal', 'unknown']) {
    assert.equal(normalizeProvider(value), value === 'claude' || value === 'claude-code' ? 'claude_code' : value);
  }
  for (const value of [undefined, null, '', 'openai', 'codex-test', 'Claude Code']) {
    assert.equal(normalizeProvider(value), 'unknown', `normalizeProvider(${JSON.stringify(value)})`);
  }
  assert.equal(inferCanonicalProvider('claude'), 'claude_code');
  assert.equal(inferCanonicalProvider('codex-test'), 'codex');
  assert.equal(inferCanonicalProvider('pi'), 'pi');
  assert.equal(inferCanonicalProvider('pi-2'), 'pi');
  assert.equal(inferCanonicalProvider('copilot-task'), 'unknown', 'legacy fuzzy names do not invent a canonical provider');
});
