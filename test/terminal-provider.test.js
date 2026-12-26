// Plain terminals (shared:sidebar/terminal): the provider value, its glyph, the launch card and the session row.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LAUNCHERS, inferCanonicalProvider, inferProvider, normalizeProvider, providerLabel } from '../src/core/providers.js';
import { providerOf } from '../src/core/devices.js';
import { fixture, leaf, tab, setup } from './stage1-app-fixture.js';
import { R, S, CWD, uid, rows, catalog, until } from './stage1-v2-wire-fixture.js';
import { screen } from './live-tree.js';
import { all, byClass, accessibleName, text } from './css-cascade.js';

const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [react()],
  server: { middlewareMode: true, watch: null, hmr: false },
  logLevel: 'silent',
});
after(() => server.close());
const { default: ProviderIcon } = await server.ssrLoadModule('/src/components/sidebar/ProviderIcon.jsx');
const { default: TabBar } = await server.ssrLoadModule('/src/components/chrome/TabBar.jsx');
const icon = (props) => renderToStaticMarkup(createElement(ProviderIcon, { size: 18, ...props }));

/* ——— the provider value ——— */

test('terminal is a provider of its own, whatever the session is called', () => {
  for (const value of ['terminal', ' Terminal ', 'TERMINAL']) assert.equal(normalizeProvider(value), 'terminal', value);
  assert.equal(providerLabel('terminal'), '纯终端');
  for (const name of ['pi', 'pi-worker', 'codex', 'claude-code-2', '']) assert.equal(providerOf(name, 'terminal'), 'terminal', name);
});

test('nothing else is taken for a terminal: near misses stay unknown and names are never read that way', () => {
  for (const value of ['term', 'terminals', 'terminal-cli', 'shell', 'bash', 'tty', '终端', '纯终端']) assert.equal(normalizeProvider(value), 'unknown', value);
  for (const name of ['terminal', 'my terminal', 'bash', '终端']) {
    assert.deepEqual([inferProvider(name), inferCanonicalProvider(name), providerOf(name, undefined), providerOf(name, 'unknown')], [null, 'unknown', 'unknown', 'unknown'], name);
  }
  assert.ok(!DEFAULT_LAUNCHERS.some((l) => l.provider === 'terminal'), 'a card is never made up for a host that did not offer one');
});

/* ——— the glyph ——— */

const MASK = /mask-image:url\(&quot;(.*?)&quot;\)/;
/** The strokes of an SVG as {points, width, cap, join, fill}, in units of a 24-wide square. */
function strokes(svg) {
  const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1], m[2] ?? m[3]]));
  const arc = (cx, cy, r, from) => Array.from({ length: 9 }, (_, i) => { const a = ((from + i * 11.25) * Math.PI) / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; });
  const out = [], stack = [{}];
  let box;
  for (const [, close, tag, body, empty] of svg.replace(/<\?[^]*?\?>|<!--[^]*?-->/g, '').matchAll(/<(\/?)([\w:]+)([^>]*?)(\/?)>/g)) {
    if (close) { stack.pop(); continue; }
    const own = attrs(body);
    const a = { ...stack.at(-1), ...own };
    assert.ok(!own.transform && !own.style && !own.class, `this reader needs plain attributes on <${tag}>`);
    const n = (k) => Number(own[k] ?? 0);
    let points;
    if (tag === 'svg') box = (own.viewBox ?? `0 0 ${own.width} ${own.height}`).split(/[\s,]+/).map(Number);
    else if (tag === 'rect') {
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map(n), r = Number(own.rx ?? own.ry ?? 0);
      points = [...arc(x + w - r, y + r, r, -90), ...arc(x + w - r, y + h - r, r, 0), ...arc(x + r, y + h - r, r, 90), ...arc(x + r, y + r, r, 180)];
      points.push(points[0]);
    } else if (tag === 'line') points = [[n('x1'), n('y1')], [n('x2'), n('y2')]];
    else if (tag === 'polyline') { const v = own.points.trim().split(/[\s,]+/).map(Number); points = v.flatMap((x, i) => (i % 2 ? [] : [[x, v[i + 1]]])); }
    else if (tag === 'path') {
      const words = own.d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g);
      let cmd, at = [0, 0], run;
      for (let i = 0; i < words.length;) {
        if (/[a-zA-Z]/.test(words[i])) cmd = words[i++];
        const rel = cmd === cmd.toLowerCase() ? at : [0, 0], take = () => Number(words[i++]);
        switch (cmd.toUpperCase()) {
          case 'M': at = [rel[0] + take(), rel[1] + take()]; run = [at]; out.push({ points: run, a }); cmd = cmd === 'M' ? 'L' : 'l'; continue;
          case 'L': at = [rel[0] + take(), rel[1] + take()]; break;
          case 'H': at = [rel[0] + take(), at[1]]; break;
          case 'V': at = [at[0], rel[1] + take()]; break;
          case 'Z': at = run[0]; break;
          case 'A': {
            // Quarter circles only, which is all a rounded rectangle needs.
            const [r, , , large, clockwise] = [take(), take(), take(), take(), take()], end = [rel[0] + take(), rel[1] + take()];
            assert.ok(!large && Math.abs(Math.abs(end[0] - at[0]) - r) < 0.01 && Math.abs(Math.abs(end[1] - at[1]) - r) < 0.01, 'a quarter circle');
            const c = ((end[0] - at[0]) * (end[1] - at[1]) > 0) === !!clockwise ? [at[0], end[1]] : [end[0], at[1]];
            const p = at;
            for (let k = 1; k < 9; k++) { const q = (k * Math.PI) / 16; run.push([0, 1].map((j) => c[j] + (p[j] - c[j]) * Math.cos(q) + (end[j] - c[j]) * Math.sin(q))); }
            at = end;
            break;
          }
          default: assert.fail(`this reader does not know the path command ${cmd}`);
        }
        run.push(at);
      }
    }
    if (points) out.push({ points, a });
    if (!empty) stack.push(a);
  }
  const k = 24 / box[2];
  assert.equal(box[2], box[3], 'a square canvas');
  return out.map(({ points, a }) => ({
    points: points.map(([x, y]) => [(x - box[0]) * k, (y - box[1]) * k]),
    width: Number(a['stroke-width'] ?? 1) * k, cap: a['stroke-linecap'], join: a['stroke-linejoin'], fill: a.fill, stroke: a.stroke,
  }));
}
/** The farthest any point of one set of lines is from the other set. */
function apart(a, b) {
  const segments = (lines) => lines.flatMap((p) => p.slice(1).map((q, i) => [p[i], q]));
  const dense = (lines) => segments(lines).flatMap(([p, q]) => Array.from({ length: 21 }, (_, i) => [0, 1].map((j) => p[j] + ((q[j] - p[j]) * i) / 20)));
  const near = ([x, y], [[ax, ay], [bx, by]]) => {
    const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(x - ax - t * dx, y - ay - t * dy);
  };
  const far = (from, to) => Math.max(...dense(from).map((p) => Math.min(...segments(to).map((s) => near(p, s)))));
  return Math.max(far(a, b), far(b, a));
}
const GLYPH = `<svg viewBox="0 0 24 24"><rect x="1.95" y="3.45" width="20.1" height="17.1" rx="3.8"/><polyline points="6.5,8.7 9.9,12 6.5,15.3"/><line x1="12.3" y1="15.3" x2="17.2" y2="15.3"/></svg>`;

test('the terminal glyph is the one of the phone: a rounded frame, a prompt and a cursor, all strokes', () => {
  const url = icon({ provider: 'terminal' }).match(MASK)?.[1];
  assert.ok(url, `terminal is drawn from an image, not as a letter: ${icon({ provider: 'terminal' })}`);
  const data = url.replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
  assert.match(data, /^data:image\/svg\+xml/);
  const body = data.slice(data.indexOf(',') + 1);
  const drawn = strokes(/;base64,/.test(data) ? Buffer.from(body, 'base64').toString() : decodeURIComponent(body));
  const distance = apart(drawn.map((s) => s.points), strokes(GLYPH).map((s) => s.points));
  assert.ok(distance < 0.06, `every line is where the phone draws it; the farthest is ${distance.toFixed(2)} off`);
  for (const s of drawn) {
    assert.ok(Math.abs(s.width - 1.9) < 0.01, `line width ${s.width}`);
    assert.deepEqual([s.cap, s.join, s.fill], ['round', 'round', 'none']);
    assert.ok(s.stroke && s.stroke !== 'none', 'the strokes are painted');
  }
});

test('the glyph is coloured, faded and named like every other one-colour mark', () => {
  const bare = (provider, label, active) => icon({ provider, active }).replace(MASK, 'MASK').replace(`aria-label="${label}"`, 'LABEL');
  for (const active of [true, false]) assert.equal(bare('terminal', '纯终端', active), bare('codex', 'Codex', active));
  assert.notEqual(icon({ provider: 'terminal' }).match(MASK)?.[1], icon({ provider: 'codex' }).match(MASK)[1]);
});

test('unknown tools keep their letter, and a tab without a session keeps its own terminal picture', () => {
  for (const provider of ['unknown', 'kiro_cli', 'bash', null]) assert.doesNotMatch(icon({ provider }), /mask-image|纯终端/, String(provider));
  const bar = (tabs, agents) => renderToStaticMarkup(createElement(TabBar, { tabs, activeTabId: null, agentsByUid: new Map(agents.map((a) => [a.key, a])) }));
  const blank = bar([{ id: 'blank', uid: 'tab-blank', pinned: false, isBlank: true }], []);
  assert.match(blank, /role="img" aria-label="终端"/);
  const session = bar([{ id: 's', uid: 'A::s', activeUid: 'A::s', pinned: false }], [{ key: 'A::s', title: 'pi', provider: 'terminal', state: 'unknown', status: 'unknown', deviceName: 'A' }]);
  assert.match(session, /role="img" aria-label="纯终端"/, 'the tab of a plain terminal shows the glyph of its row');
  assert.doesNotMatch(session, /aria-label="终端"/);
});

/* ——— the running App ——— */

const EIGHT = [['claude_code', 'Claude Code'], ['codex', 'Codex'], ['cursor', 'Cursor'], ['grok', 'Grok'], ['pi', 'Pi'], ['antigravity', 'Antigravity'], ['copilot', 'Copilot'], ['terminal', '命令行']]
  .map(([provider, display_name]) => ({ provider, display_name, naming: 'cli', supports_bypass: provider !== 'terminal', supports_args: provider !== 'terminal' }));
async function start(t, sessions) {
  const f = await fixture(t, { nodes: true, checked: ['A'], layout: setup([tab('one', leaf(uid('A')))]) });
  const a = f.auth('A', [catalog(sessions)], EIGHT);
  await f.catalogVisible(uid('A'));
  return { f, a, dom: screen(f) };
}

test('the form lists all eight launchers as advertised, and a plain terminal is asked for like any other', async (t) => {
  const { f, a, dom } = await start(t, rows([R]));
  f.side().onNewAgent(f.side().spaces[0].key);
  const tiles = () => byClass(dom(), 'nad-tile');
  assert.deepEqual(tiles().map(text).map((x) => x.replace(/^[A-Z]?(?=命令行)/, '')), EIGHT.map((l) => l.display_name));
  assert.equal(all(tiles().at(-1), (n) => n.attrs.role === 'img').map(accessibleName).join(), '纯终端', 'the last card shows the glyph');
  const bypass = () => all(dom(), (n) => n.attrs.role === 'switch')[0];
  bypass().props.onClick();
  assert.equal(bypass().attrs['aria-checked'], 'true');
  tiles().at(-1).props.onClick();
  assert.ok('disabled' in bypass().attrs && bypass().attrs['aria-checked'] === 'false', 'no bypass');
  assert.equal(all(dom(), (n) => n.tag === 'input' && accessibleName(n) === '补充参数').length, 0, 'no argument line');
  const submit = () => all(dom(), (n) => n.attrs.type === 'submit')[0];
  assert.ok('disabled' in submit().attrs, 'a name is still needed');
  all(dom(), (n) => n.attrs.id === 'new-agent-name')[0].props.onChange({ target: { value: 'shell' } });
  assert.ok(!('disabled' in submit().attrs));
  all(dom(), (n) => n.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.deepEqual(a.of('create_agent').map(({ req_id, ...p }) => p), [{ workspace: CWD, anchor_ref: R, provider: 'terminal', name: 'shell', bypass: false }]);
});

test('a plain terminal is a session of unknown state, and turns into a tool and back as its host says', async (t) => {
  const plain = (more) => ({ ...rows([S])[0], name: 'pi', provider: 'terminal', ...more });
  const { f, a, dom } = await start(t, [{ ...rows([R])[0], provider: 'codex', status: 'working' }, plain({ status: 'unknown' })]);
  const row = () => all(dom(), (n) => n.attrs['data-agent-key'] === uid('A', S))[0];
  const seen = () => [byClass(row(), 'agents-dot')[0].attrs.title, all(row(), (n) => n.attrs.role === 'img').map(accessibleName).join(), f.side().allWorkingCount];
  assert.deepEqual(seen(), ['状态未知', '纯终端', 1]);
  a.delta({ change: [plain({ provider: 'cursor', status: 'working' })] });
  await until(() => seen()[0] === '运行中', 'the tool started in it');
  assert.deepEqual(seen(), ['运行中', 'Cursor', 2]);
  a.delta({ change: [plain({ status: 'unknown' })] });
  await until(() => seen()[0] === '状态未知', 'the tool ended');
  assert.deepEqual(seen(), ['状态未知', '纯终端', 1]);
});
