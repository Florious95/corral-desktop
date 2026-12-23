// Which device a session is on. Contract: win:diff/sidebar/badges, win:diff/device/active-filter.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { expand, fixture, hosts, leaf, setup, tab } from './stage1-app-fixture.js';
import { R, catalog, rows, uid } from './stage1-v2-wire-fixture.js';

// Setup Vite SSR pipeline to test real React components
const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [react()],
  server: { middlewareMode: true, watch: null, hmr: false },
  logLevel: 'silent',
});
after(() => server.close());

const { default: SpacesList } = await server.ssrLoadModule('/src/components/sidebar/SpacesList.jsx');
const { default: AgentsList } = await server.ssrLoadModule('/src/components/sidebar/AgentsList.jsx');

const NAME = 'Windows 5090 · 工作站';

test('Issue #312: the badge is the whole device name; without one, the host of its address', async () => {
  const { deviceBadgeText } = await import('../src/lib/deviceBadge.js');
  for (const [name, url, want] of [
    [NAME, 'ws://192.168.31.110:9900/ws', NAME],
    ['  Mac-Mini · WebSocket ', 'ws://10.0.0.5:9900/ws', 'Mac-Mini · WebSocket'],
    ['Local', 'ws://127.0.0.1:9900/ws', 'Local'],
    ['My PC', 'ws://127.0.0.1:9900/ws', 'My PC'],
    ['127.0.0.1:9900', 'ws://127.0.0.1:9900/ws', '127.0.0.1:9900'],
    ['', 'ws://192.168.1.100:9900/ws', '192.168.1.100'],
    ['   ', 'wss://studio.example/ws', 'studio.example'],
    ['', 'not an address', 'Device'],
    [undefined, undefined, 'Device'],
    [null, '', 'Device'],
  ]) assert.equal(deviceBadgeText(name, url), want, `${name} at ${url}`);
});

test('Issue #312: the short names are gone', async () => {
  const badge = await import('../src/lib/deviceBadge.js');
  assert.deepEqual(['formatDeviceBadge', 'getDeviceBadgeTitle'].filter((name) => name in badge), []);
});

test('Issue #312: directory rows never carry a badge', () => {
  const space = (key, name, deviceName) => ({ key, cwd: key, name, count: 3, workingCount: 1, state: 'working', deviceName, deviceLocal: true, deviceUrl: 'ws://127.0.0.1:9900/ws' });
  for (const multiDevice of [false, true]) {
    const html = renderToStaticMarkup(createElement(SpacesList, {
      spaces: [space('/home/user/tmux', 'tmux桌面端', NAME), space('/home/user/repo2', '双基底', NAME)],
      allCount: 5, allWorkingCount: 1, favCount: 0, selected: 'all', onSelect: () => {}, onContextMenu: () => {}, multiDevice,
    }));
    assert.doesNotMatch(html, /badge/);
    assert.ok(!html.includes('5090'));
    assert.match(html, /tmux桌面端/);
    assert.match(html, /双基底/);
  }
});

const agentRows = (multiDevice) => renderToStaticMarkup(createElement(AgentsList, {
  agents: [
    { key: 'local::%0', title: '桌面端leader', provider: 'codex', state: 'working', fav: true, spaceName: 'tmux桌面端', deviceName: 'Local', deviceLocal: true, deviceUrl: 'ws://127.0.0.1:9900/ws' },
    { key: 'remote::%1', title: 'android-runner', provider: 'codex', state: 'idle', fav: false, spaceName: '安卓 APP', deviceName: NAME, deviceLocal: false, deviceUrl: 'ws://192.168.31.110:9900/ws' },
  ],
  openKeys: ['local::%0'], activeUid: 'local::%0', closing: {}, onOpen: () => {}, onContextMenu: () => {}, multiDevice,
}));
test('Issue #312: with one device session rows are left to the session name', () => {
  const html = agentRows(false);
  assert.doesNotMatch(html, /agents-badge/);
  assert.match(html, /桌面端leader/);
  assert.match(html, /android-runner/);
});
test('Issue #312: with several devices each session row shows the whole name, as text and on hover, in one style', () => {
  const badges = [...agentRows(true).matchAll(/<span([^>]*agents-badge[^>]*)>([^<]*)<\/span>/g)]
    .map(([, attrs, label]) => [/class="([^"]*)"/.exec(attrs)[1], /title="([^"]*)"/.exec(attrs)?.[1], label]);
  assert.deepEqual(badges, [['agents-badge', 'Local', 'Local'], ['agents-badge', NAME, NAME]]);
});

test('Issue #312: CSS contract enforces max-width 64px and ellipsis on the session badge, in one colour', async () => {
  const css = await readFile(new URL('../src/components/sidebar/sidebar.css', import.meta.url), 'utf8');
  assert.match(css, /\.agents-badge\s*\{[^}]*max-width:\s*64px;/);
  assert.match(css, /\.agents-badge\s*\{[^}]*text-overflow:\s*ellipsis;/);
  assert.match(css, /\.agents-badge\s*\{[^}]*flex-shrink:\s*0;/);
  assert.doesNotMatch(css, /badge\.is-local/);
  assert.match(css, /\.agents-row-marks:empty\s*\{[^}]*display:\s*none;/);
});

/* Production App */
const badgesOf = (f) => hosts(expand({ type: f.Sidebar, props: f.side() }), (n) => /badge/.test(n.props.className ?? ''))
  .map((n) => [n.children.join(''), n.props.title]);
const listed = async (t, options) => {
  const f = await fixture(t, { layout: setup([tab('one', leaf(uid('A')))]), ...options });
  f.auth('A', [catalog(rows([R]))]);
  await f.catalogVisible(uid('A'));
  return f;
};
test('Issue #312: two checked devices are enough, even while only one of them is connected', async (t) => {
  const f = await listed(t);
  assert.deepEqual(badgesOf(f), [['A', 'A']]);
  f.toggle('B', false);
  assert.deepEqual(badgesOf(f), [], 'one checked device needs no badge');
});
test('Issue #312: a renamed device shows its new whole name', async (t) => {
  const f = await listed(t);
  f.manager().renameDevice('A', NAME);
  f.run();
  await new Promise((done) => setTimeout(done, 150));
  assert.deepEqual(badgesOf(f), [[NAME, NAME]]);
});
