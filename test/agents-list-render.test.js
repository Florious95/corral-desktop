import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

// Use production Vite SSR pipeline to load and render the real JSX component
const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [react()],
  server: { middlewareMode: true, watch: null, hmr: false },
  logLevel: 'silent',
});
after(() => server.close());

const { default: AgentsList } = await server.ssrLoadModule('/src/components/sidebar/AgentsList.jsx');

test('Issue #268: AgentsList imports from react every React hook it calls and imports none it does not call', async () => {
  const code = await readFile(new URL('../src/components/sidebar/AgentsList.jsx', import.meta.url), 'utf8');
  const REACT_HOOKS = new Set([
    'useState', 'useEffect', 'useLayoutEffect', 'useInsertionEffect', 'useMemo', 'useCallback', 'useRef',
    'useReducer', 'useContext', 'useId', 'useTransition', 'useDeferredValue', 'useSyncExternalStore', 'useImperativeHandle',
  ]);
  const reactImport = code.match(/import\s*\{([^}]*)\}\s*from\s*['"]react['"]/);
  assert.ok(reactImport, 'AgentsList must import its hooks by name from react');
  const imported = new Set(reactImport[1].split(',').map((name) => name.trim()).filter((name) => REACT_HOOKS.has(name)));
  const called = new Set([...code.matchAll(/\b(use[A-Z]\w*)\s*\(/g)].map((m) => m[1]).filter((name) => REACT_HOOKS.has(name)));

  assert.ok(called.size > 0, 'AgentsList must call React hooks');
  for (const hook of called) {
    assert.ok(imported.has(hook), `AgentsList calls ${hook} and must import it from react to avoid ReferenceError on mount`);
  }
  for (const hook of imported) {
    assert.ok(called.has(hook), `AgentsList imports ${hook} from react but never calls it`);
  }
});

test('Issue #268: AgentsList mounts and renders cleanly without throwing ReferenceError', () => {
  const mockAgents = [
    {
      key: 'local::%0',
      title: 'agent-1',
      provider: 'pi',
      state: 'working',
      fav: false,
      spaceName: 'repo',
      deviceName: 'Local',
      deviceLocal: true,
    },
    {
      key: 'local::%1',
      title: 'agent-2',
      provider: 'codex',
      state: 'idle',
      fav: true,
      spaceName: 'repo',
      deviceName: 'Local',
      deviceLocal: true,
    },
  ];

  // Must render without throwing ReferenceError
  let html = '';
  assert.doesNotThrow(() => {
    html = renderToStaticMarkup(
      createElement(AgentsList, {
        agents: mockAgents,
        openKeys: ['local::%0'],
        activeUid: 'local::%0',
        closing: {},
        onOpen: () => {},
        onContextMenu: () => {},
        multiDevice: false,
      }),
    );
  }, 'Rendering AgentsList must not throw ReferenceError: useEffect/useCallback is not defined');

  assert.ok(html.length > 0, 'AgentsList must produce non-empty markup');
  assert.match(html, /class="agents-host"/);
  assert.match(html, /class="agents-track"/);
  assert.match(html, /agent-1/);
  assert.match(html, /agent-2/);
  assert.match(html, /agents-dot is-working/);
  assert.match(html, /agents-dot is-idle/);
});

test('Bottom-up favourite changes slide existing rows via top without reinserting keyed siblings', () => {
  const render = (fav) => {
    const agents = ['a', 'b', 'c'].map((key) => ({ key, title: key, fav: key === 'b' && fav }));
    const html = renderToStaticMarkup(createElement(AgentsList, {
      agents, sidebarOrder: 'bottomUp', openKeys: [],
    }));
    return [...html.matchAll(/data-agent-key="([^"]+)"[^>]*style="top:(\d+)/g)]
      .map(([, key, top]) => [key, Number(top)]);
  };

  const before = render(false);
  const after = render(true);
  // Reordering DOM siblings restarts rowIn in WebView2, losing the top transition.
  assert.deepEqual(after.map(([key]) => key), before.map(([key]) => key));
  assert.deepEqual(Object.fromEntries(before), { a: 68, b: 34, c: 0 });
  assert.deepEqual(Object.fromEntries(after), { a: 34, b: 68, c: 0 });
});

test('Issue #268: AgentsList renders empty state cleanly when agents array is empty', () => {
  let html = '';
  assert.doesNotThrow(() => {
    html = renderToStaticMarkup(
      createElement(AgentsList, {
        agents: [],
        openKeys: [],
        activeUid: null,
        closing: {},
        onOpen: () => {},
        onContextMenu: () => {},
        multiDevice: false,
      }),
    );
  });

  assert.match(html, /class="agents-empty"/);
  assert.match(html, /这个空间还没有 Agent/);
  assert.match(html, /会话由主机发现后会出现在这里/);
});

test('AgentsList: a status outside working/idle/unknown renders as unknown, never as blocked', () => {
  // The Windows status set has no blocked (CLIENT-CONTRACT §0.2); a raw value must not get its own dot or label.
  const html = renderToStaticMarkup(createElement(AgentsList, {
    agents: [{ key: 'local::%9', title: 'raw-blocked', provider: 'codex', state: 'blocked', fav: false, spaceName: 'repo', deviceName: 'Local', deviceLocal: true }],
    openKeys: [], activeUid: null, closing: {}, onOpen: () => {}, onContextMenu: () => {}, multiDevice: false,
  }));
  assert.match(html, /class="agents-dot is-unknown" title="状态未知"/);
  assert.doesNotMatch(html, /is-blocked|等待确认/);
  assert.doesNotMatch(html, /provider-icon[^"]*is-active/);
});
