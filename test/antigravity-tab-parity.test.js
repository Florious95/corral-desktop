/*
 * Antigravity display and Tab provider marks, matched to CorralNative PR-9 (c1ea1bf):
 * canonical recognition without a launch entry, the Variant 2 asset, Tab mark placement
 * and strength (working || blocked), and the native colours for monochrome marks and
 * letter badges in Light and Dark.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_PROVIDERS, DEFAULT_LAUNCHERS, PROVIDER_ICON_SLUG,
  inferCanonicalProvider, inferProvider, normalizeProvider, providerLabel,
} from '../src/core/providers.js';
import { normalizeSessionStatus, providerOf } from '../src/core/devices.js';

const root = new URL('..', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  plugins: [react()],
  server: { middlewareMode: true, watch: null, hmr: false },
  logLevel: 'silent',
});
after(() => server.close());
const { default: ProviderIcon } = await server.ssrLoadModule('/src/components/sidebar/ProviderIcon.jsx');
const { default: TabBar } = await server.ssrLoadModule('/src/components/chrome/TabBar.jsx');
const { default: NewAgentDialog } = await server.ssrLoadModule('/src/components/chrome/NewAgentDialog.jsx');

/** Drawn as an idle mark: not flagged active and not forced to full strength. The exact strength is computed in opaque-surfaces.test.js. */
const isIdleMark = (html) => /class="provider-icon is-monochrome"/.test(html) && !/class="provider-icon is-monochrome"[^>]*opacity:1[;"]/.test(html);
const icon = (props) => renderToStaticMarkup(createElement(ProviderIcon, props));

/** One rendered Tab's markup, by its data-tab-uid. */
function tabHtml(html, key) {
  const start = html.indexOf(`data-tab-uid="${key}"`);
  assert.ok(start >= 0, `Tab ${key} must render`);
  const next = html.indexOf('data-tab-uid="', start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

function renderTabs(tabs, agents) {
  return renderToStaticMarkup(createElement(TabBar, {
    tabs,
    activeTabId: tabs[0]?.id ?? null,
    agentsByUid: new Map(agents.map((agent) => [agent.key, agent])),
  }));
}

/** An agent as App builds it: its state is the DTO status after the client's closed-set normalisation. */
const agent = (key, provider, dtoStatus) => {
  const state = normalizeSessionStatus({ status: dtoStatus });
  return { key, title: key, provider, state, status: state, deviceName: 'WSL' };
};

test('antigravity is a canonical provider with its own label and icon slug', () => {
  assert.ok(CANONICAL_PROVIDERS.includes('antigravity'));
  assert.equal(normalizeProvider('antigravity'), 'antigravity');
  assert.equal(normalizeProvider(' Antigravity '), 'antigravity');
  assert.equal(providerLabel('antigravity'), 'Antigravity');
  assert.deepEqual(PROVIDER_ICON_SLUG.antigravity, { active: 'antigravity', idle: 'antigravity' });
  // The daemon's DTO is authoritative.
  assert.equal(providerOf('my task', 'antigravity'), 'antigravity');
});

test('antigravity is never guessed from names or near-miss DTO values', () => {
  for (const name of ['antigravity', 'agy', 'agy-task', 'antigravity-cli']) {
    assert.equal(inferProvider(name), null, `inferProvider(${name})`);
    assert.equal(inferCanonicalProvider(name), 'unknown', `inferCanonicalProvider(${name})`);
    assert.equal(providerOf(name, undefined), 'unknown', `providerOf(${name}) without a DTO`);
  }
  for (const value of ['agy', 'antigravity-cli', 'google-antigravity']) {
    assert.equal(normalizeProvider(value), 'unknown', `normalizeProvider(${value})`);
  }
});

test('the Antigravity asset is Variant 2 byte for byte', async () => {
  const bytes = await readFile(new URL('src/assets/provider_icon_antigravity.svg', root));
  assert.equal(bytes.length, 411);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '36b0bcbc2734add6243f44a90215b870c7911e6958a0ab038f2d0b0ab21482fd');
  assert.match(bytes.toString(), /viewBox="22\.5 22\.833 134\.334 134\.334"/);
});

test('ProviderIcon draws Antigravity as a text-coloured mask, full when active and idle-faded otherwise', () => {
  const active = icon({ provider: 'antigravity', size: 18, active: true });
  assert.match(active, /^<span role="img" aria-label="Antigravity" class="provider-icon is-monochrome is-active"/);
  // The mask is the Variant 2 asset itself (Vite inlines it as a data URI).
  const mask = active.match(/mask-image:url\(&quot;(.*?)&quot;\)/);
  assert.ok(mask, 'mask-image must reference the asset');
  const maskSvg = decodeURIComponent(mask[1].replaceAll('&#x27;', "'"));
  assert.match(maskSvg, /viewBox='22\.5 22\.833 134\.334 134\.334'/);
  assert.ok(maskSvg.includes("d='M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125"));
  assert.match(active, /background-color:var\(--text\)/);
  assert.match(active, /width:18px;height:18px/);
  assert.match(active, /opacity:1/);
  assert.doesNotMatch(active, /<img\b|filter:/, 'no image + invert filter path');

  const idle = icon({ provider: 'antigravity', size: 18, active: false });
  assert.match(idle, /class="provider-icon is-monochrome"/);
  assert.ok(isIdleMark(idle));
});

test('every monochrome provider uses the same text-coloured mask; brand-coloured assets stay images', () => {
  for (const provider of ['codex', 'cursor', 'pi', 'grok', 'antigravity']) {
    const html = icon({ provider, size: 18, active: true });
    assert.match(html, /^<span role="img"/, provider);
    assert.match(html, /background-color:var\(--text\);mask-image:url\(/, provider);
  }
  for (const provider of ['claude_code', 'copilot']) {
    const html = icon({ provider, size: 18, active: true });
    assert.match(html, /<img\b/, provider);
    assert.doesNotMatch(html, /mask-image|is-monochrome/, provider);
  }
});

test('theme tokens give the native mark colours and idle opacities in Light and Dark', async () => {
  const tokens = await read('src/styles/tokens.css');
  const sidebarCss = await read('src/components/sidebar/sidebar.css');
  const light = tokens.slice(0, tokens.indexOf("[data-theme='dark'] {"));
  const dark = tokens.slice(tokens.indexOf("[data-theme='dark'] {"), tokens.indexOf('@media (prefers-color-scheme: dark)'));
  const systemDark = tokens.slice(tokens.indexOf('@media (prefers-color-scheme: dark)'));

  assert.match(light, /--ink-800:\s*#3a3835;/i);
  assert.match(light, /--text:\s*var\(--ink-800\);/);
  assert.match(light, /--provider-icon-idle-opacity:\s*0?\.75;/);
  for (const block of [dark, systemDark]) {
    assert.match(block, /--text:\s*#E5E7EB;/i);
    assert.match(block, /--provider-icon-idle-opacity:\s*0?\.65;/);
  }
  assert.doesNotMatch(sidebarCss, /invert\(/, 'an invert filter would flip the --text mask colour in Dark');
});

test('letter badges use the native fallback tints: opencode, secondary when active, muted when idle', async () => {
  assert.match(icon({ provider: 'opencode', active: true }), /border:1\.5px solid var\(--tint-opencode\);color:var\(--tint-opencode\)/);
  for (const provider of ['aider', 'goose', 'kiro_cli', 'unknown']) {
    assert.match(icon({ provider, active: true }), /border:1\.5px solid var\(--text-secondary\);color:var\(--text-secondary\)/, provider);
    assert.match(icon({ provider, active: false }), /border:1\.5px solid var\(--text-muted\);color:var\(--text-muted\)/, provider);
  }
  const tokens = await read('src/styles/tokens.css');
  const dark = tokens.slice(tokens.indexOf("[data-theme='dark'] {"));
  assert.match(tokens, /--tint-opencode:\s*#7a8a6e;/i);
  assert.match(dark, /--text-secondary:\s*#B7C0CD;/i);
  assert.match(dark, /--text-muted:\s*#9DAABB;/i);
});

test('New Agent never offers Antigravity, and never invents launchers a host did not advertise', () => {
  const render = (launchers) => renderToStaticMarkup(createElement(NewAgentDialog, {
    open: true, spaceName: 'proj', launchers, onCreate() {}, onCancel() {},
  }));
  const mixed = render([
    { provider: 'claude_code', display_name: 'Claude Code', supports_bypass: true },
    { provider: 'antigravity', display_name: 'Antigravity', supports_bypass: false },
    { provider: ' Antigravity ', display_name: 'Antigravity CLI', supports_bypass: false },
  ]);
  assert.match(mixed, /Claude Code/);
  assert.doesNotMatch(mixed, /Antigravity/);

  // A host that only advertises Antigravity offers nothing: the defaults must not stand in for
  // launchers it never advertised, so there are no cards and nothing can be submitted.
  const only = render([{ provider: 'antigravity', display_name: 'Antigravity', supports_bypass: false }]);
  assert.doesNotMatch(only, /Antigravity/);
  assert.equal((only.match(/nad-tile"/g) || []).length, 0);
  assert.match(only, /class="nad-empty" role="status"/);
  assert.match(only, /<button type="submit" class="chr-btn-reset chr-btn chr-btn-primary" disabled="">/);
  for (const launcher of DEFAULT_LAUNCHERS) assert.doesNotMatch(only, new RegExp(`>${launcher.display_name}<`));

  // Only a host that advertises nothing at all gets the default list, which never includes Antigravity.
  const none = render([]);
  assert.equal((none.match(/class="chr-btn-reset nad-tile"/g) || []).length, DEFAULT_LAUNCHERS.length);
  assert.doesNotMatch(none, /Antigravity/);
  assert.ok(!DEFAULT_LAUNCHERS.some((launcher) => launcher.provider === 'antigravity'));
});

test('ordinary Tabs draw [dot][15px mark][title][close]; only working is full strength', () => {
  // Native active is working || blocked; the Windows status set has no blocked (CLIENT-CONTRACT §0.2).
  assert.equal(normalizeSessionStatus({ status: 'blocked' }), 'unknown');
  const html = renderTabs(
    [
      { id: 'w', uid: 'd::w', activeUid: 'd::w', pinned: false },
      { id: 'b', uid: 'd::b', activeUid: 'd::b', pinned: false },
      { id: 'i', uid: 'd::i', activeUid: 'd::i', pinned: false },
    ],
    [agent('d::w', 'antigravity', 'working'), agent('d::b', 'antigravity', 'blocked'), agent('d::i', 'antigravity', 'idle')],
  );
  const working = tabHtml(html, 'w');
  const order = ['tb-tab-lamp', 'tb-tab-icon', 'tb-tab-name', 'tb-tab-close'].map((cls) => working.indexOf(cls));
  assert.ok(order.every((at) => at >= 0), `all parts present: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'order is dot, mark, title, close');
  assert.match(working, /aria-label="Antigravity"/);
  assert.match(working, /width:15px;height:15px/);
  assert.match(working, /class="provider-icon is-monochrome is-active"[^>]*opacity:1/);

  // A blocked DTO arrives as unknown, so the mark stays idle like the lamp.
  const blocked = tabHtml(html, 'b');
  assert.match(blocked, /tb-tab-lamp is-unknown/);
  assert.match(blocked, /class="provider-icon is-monochrome"/);
  assert.ok(isIdleMark(blocked));

  const idle = tabHtml(html, 'i');
  assert.match(idle, /class="provider-icon is-monochrome"/);
  assert.ok(isIdleMark(idle));
});

test('a split Tab shows its focused session mark, active while any pane works', () => {
  const html = renderTabs(
    [{
      id: 's', pinned: false, activeUid: 'd::a',
      root: { kind: 'split', first: { kind: 'leaf', uid: 'd::a' }, second: { kind: 'leaf', uid: 'd::c' } },
    }],
    [agent('d::a', 'antigravity', 'idle'), agent('d::c', 'codex', 'working')],
  );
  const split = tabHtml(html, 's');
  assert.match(split, /aria-label="Antigravity"/);
  assert.doesNotMatch(split, /aria-label="Codex"/);
  assert.match(split, /is-active/);
});

test('pinned Tabs draw [dot][15px mark] with the real active state', () => {
  const html = renderTabs(
    [
      { id: 'p1', uid: 'd::p1', activeUid: 'd::p1', pinned: true },
      { id: 'p2', uid: 'd::p2', activeUid: 'd::p2', pinned: true },
    ],
    [agent('d::p1', 'antigravity', 'working'), agent('d::p2', 'antigravity', 'idle')],
  );
  const working = tabHtml(html, 'p1');
  assert.match(working, /tb-tab tb-tab-pinned/);
  assert.ok(working.indexOf('tb-tab-lamp') < working.indexOf('tb-tab-icon'), 'dot before mark');
  assert.match(working, /class="provider-icon is-monochrome is-active"[^>]*width:15px;height:15px/);
  assert.doesNotMatch(working, /tb-tab-name|tb-tab-close/);
  assert.ok(isIdleMark(tabHtml(html, 'p2')));
});

test('Tabs without a session provider show the terminal glyph, not a letter', () => {
  const html = renderTabs(
    [
      { id: 'blank', uid: 'tab-blank', pinned: false, isBlank: true },
      { id: 'pin', uid: 'd::gone', activeUid: 'd::gone', pinned: true },
    ],
    [],
  );
  for (const key of ['blank', 'pin']) {
    const tab = tabHtml(html, key);
    assert.match(tab, /<span class="tb-tab-icon is-terminal" role="img" aria-label="终端"><svg width="15" height="15"/, key);
    assert.doesNotMatch(tab, /tb-tab-initial|provider-icon/, key);
  }
});

test('Tab CSS: native spacing, pinned leading, and the mark hidden below a 96px Tab', async () => {
  const css = await read('src/components/chrome/chrome.css');
  assert.match(css, /\.tb-tab:not\(\.tb-tab-pinned\)\s*\{[^}]*container-type:\s*inline-size;/);
  // 96px frame − 2×8px padding − 2×1px border = 78px content box, which is what the container query measures.
  assert.match(css, /\.tb-tab\s*\{[^}]*padding:\s*0 8px;[^}]*gap:\s*6px;[^}]*border:\s*1px solid transparent;[^}]*box-sizing:\s*border-box;/);
  assert.match(css, /@container \(width < 78px\)\s*\{\s*\.tb-tab:not\(\.tb-tab-pinned\) \.tb-tab-icon\s*\{\s*display:\s*none;/);
  assert.match(css, /\.tb-tab:not\(\.tb-tab-pinned\) \.tb-tab-icon\s*\{\s*margin-right:\s*-1px;/);
  assert.match(css, /\.tb-tab-pinned\s*\{[^}]*padding:\s*0 0 0 2px;[^}]*justify-content:\s*flex-start;[^}]*gap:\s*3px;/);
  assert.match(css, /\.tb-tab-icon\.is-terminal\s*\{\s*color:\s*var\(--text-muted\);/);
  assert.doesNotMatch(css, /\.tb-tab-initial/);
});
