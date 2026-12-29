// Pointer shapes, rest/hover/press, keyboard focus and disabled looks, judged on final values.
// Contract: win:diff/chrome/pointer, win:diff/chrome/feedback, shared:chrome/deviceitems, shared:sidebar/footer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixture, leaf, tab, setup, evt, agentMenu, pickClose } from './stage1-app-fixture.js';
import { R, S, uid, rows, catalog } from './stage1-v2-wire-fixture.js';
import { live, screen, inApp } from './live-tree.js';
import { choice } from './conversation-app-fixture.js';
import {
  MODES, ENVS, all, byClass, has, el, ancestors, accessibleName, computed, color, contrast, over, fill, hex, distance, inState, shadows,
  splitTop, transitionMs, toElements, text,
} from './css-cascade.js';

const A = uid('A'), AS = uid('A', S);
const LAUNCHERS = ['pi', 'codex'].map((provider) => ({ provider, display_name: provider, naming: 'cli', supports_bypass: true }));
async function app(t) {
  const f = await fixture(t, { platform: 'windows', nodes: true, layout: setup([tab('one', leaf(A)), tab('two', leaf(AS))]) });
  f.auth('A', [catalog(rows([R, S]))], LAUNCHERS);
  await f.catalogVisible(A);
  return Object.assign(f, { dom: screen(f) });
}
/** Runs `use` with its own App and tears that down again, so one test can look at several. */
async function each(t, use) {
  const ends = [];
  try { await use(await app({ mock: t.mock, after: (fn) => ends.push(fn) })); } finally { for (const end of ends) await end(); }
}
const named = (name) => (dom) => all(dom, (n) => (n.tag === 'button' || n.attrs.role) && accessibleName(n) === name)[0];
const first = (cls, test = () => true) => (dom) => byClass(dom, cls).filter(test)[0];
const role = (r, attrs) => (dom) => all(dom, (n) => n.attrs.role === r && Object.entries(attrs).every(([k, v]) => n.attrs[k] === v))[0];
const settings = (f) => f.side().onOpenSettings();
const devices = (f) => f.side().onToggleDevices();
const none = () => {};
/** One of every kind of control the contract lists: [what, how to reach it, where it is]. */
const CONTROLS = [
  ['theme choice', settings, role('radio', { 'aria-checked': 'false' })],
  ['open mode choice', settings, (dom) => { const c = choice(dom, '新建 Agent 的打开方式'); assert.ok(c, 'the open mode choice is on screen'); return c.node('图形界面'); }],
  ['font preset', settings, (dom) => all(dom, (n) => n.tag === 'button' && n.attrs['aria-pressed'] === 'false')[0]],
  ['size step', settings, named('增大字号')],
  ['settings close', settings, named('关闭设置')],
  ['settings done', settings, named('完成')],
  ['dialog cancel', (f) => f.side().onNewAgent(f.side().spaces[0].key), named('取消')],
  ['launcher tile', (f) => f.side().onNewAgent(f.side().spaces[0].key), first('nad-tile', (n) => n.attrs['aria-pressed'] !== 'true')],
  ['dialog danger', (f) => pickClose(agentMenu(f, A)).onClick(), first('cad-danger')],
  ['directory row', none, first('spaces-row', (n) => !has(n, 'is-selected'))],
  ['session row', none, first('agents-row', (n) => !has(n, 'is-active'))],
  ['group head', none, first('sidebar-group-btn')],
  ['devices button', none, first('sidebar-devices')],
  ['settings button', none, first('sidebar-settings-btn')],
  ['view options', none, named('视图选项')],
  ['sidebar toggle', none, first('tb-sidebar-toggle')],
  ['tab', none, first('tb-tab', (n) => !has(n, 'is-active'))],
  ['tab close', none, first('tb-tab-close')],
  ['new tab', none, first('tb-tab-add')],
  ['all devices row', devices, first('dp-row')],
  ['device row', devices, (dom) => byClass(dom, 'dp-row')[1]],
  ['device action', devices, first('dp-action-btn')],
  ['add device', devices, first('dp-add', (n) => !has(n, 'dp-pair'))],
  ['menu item', (f) => agentMenu(f, A), first('cm-item')],
];
const historyBtn = readFileSync(new URL('../src/components/terminal/TerminalPane.jsx', import.meta.url), 'utf8').match(/className="([^"]*\bterminalpane-history-btn\b[^"]*)"/)[1];
const historyDom = (theme) => inApp([el('div', { class: 'terminalpane-history' }, [
  el('div', { class: 'terminalpane-history-head' }, [el('button', { class: historyBtn }, ['更早'])]),
  el('pre', { class: 'terminalpane-history-body' }, ['x']),
])], theme);

/** Colour of the glyphs as seen: ancestors' opacity included. */
function seen(node, env) {
  const back = fill(node, env);
  const own = computed(node, env);
  const svg = node.tag === 'svg' ? node : null;
  const words = svg ? '' : text(node).trim();
  const c = !words && svg ? color(computed(svg, env).resolve(svg.attrs.stroke ?? 'currentcolor'), computed(svg, env).get('color')) : color(own.get('color'));
  const alpha = ancestors(node).reduce((a, n) => a * Number(computed(n, env).get('opacity') ?? 1), c[3]);
  return { back, ink: over([...c.slice(0, 3), alpha], back), words, alpha };
}
const STATES = { rest: [], hover: ['hover'], press: ['hover', 'active'] };

function assertStates(what, node, env) {
  const at = Object.fromEntries(Object.entries(STATES).map(([k, s]) => [k, inState(node, s, () => fill(node, env))]));
  const show = Object.entries(at).map(([k, c]) => `${k} ${hex(c)}`).join(', ');
  const [hover, press, between] = [distance(at.rest, at.hover), distance(at.rest, at.press), distance(at.hover, at.press)];
  assert.ok(hover >= 2 && between >= 2, `${env.mode} ${what}: ${show}`);
  assert.ok(press > hover, `${env.mode} ${what}: pressing must stand out more than hovering: ${show}`);
  const moves = (s) => inState(node, s, () => { const c = computed(node, env); return ['transform', 'scale', 'translate', 'rotate'].map((p) => (c.get(p) ?? 'none').replace(/^(scale\(1\)|1)$/, 'none')).join(); });
  assert.equal(moves(STATES.hover), moves([]), `${env.mode} ${what}: hover moves it`);
  assert.equal(moves(STATES.press), moves([]), `${env.mode} ${what}: pressing moves it`);
}
for (const [what, open, find] of [...CONTROLS, ['history button', null, first('terminalpane-history-btn')]]) {
  test(`${what}: rest, hover and press have three different fills, press the strongest, and nothing moves`, async (t) => {
    const f = open ? await app(t) : null;
    open?.(f);
    for (const env of MODES) {
      const node = find(f ? f.dom(env.theme) : historyDom(env.theme));
      assert.ok(node, `${what} is on screen`);
      assertStates(what, node, env);
    }
  });
  test(`${what}: the fill changes within 0.12 s, and at once with reduced motion`, async (t) => {
    const f = open ? await app(t) : null;
    open?.(f);
    const env = MODES[0], node = find(f ? f.dom('light') : historyDom('light'));
    const ms = transitionMs(node, 'background-color', env);
    assert.ok(ms > 0 && ms <= 120, `${ms} ms`);
    assert.ok(transitionMs(node, 'background-color', { ...env, reducedMotion: true }) <= 1);
  });
}
test('text on every control reaches 4.5 and icons reach 3, at rest, hovered and pressed', async (t) => {
  const failures = new Set();
  for (const [what, open, find] of CONTROLS) {
    await each(t, (f) => {
      open(f);
      for (const env of MODES) {
        const node = find(f.dom(env.theme));
        const parts = all(node, (n) => n.tag === 'svg' || n.children.some((x) => typeof x === 'string' && x.trim()));
        for (const [state, s] of Object.entries(STATES)) inState(node, s, () => {
          for (const part of parts) {
            const { back, ink, words, alpha } = seen(part, env);
            if (alpha === 0) continue; // not shown in this state
            // A provider's letter badge is a mark, held to 3 like the images (chrome/surfaces).
            const mark = ancestors(part).some((n) => n.attrs.role === 'img');
            const ratio = contrast(ink, back), need = words && !mark ? 4.5 : 3;
            if (ratio < need) failures.add(`${env.mode} ${what} ${state} ${part.attrs.class ?? part.tag}: ${hex(ink)} on ${hex(back)} = ${ratio.toFixed(2)}, needs ${need}`);
          }
        });
      }
    });
  }
  assert.deepEqual([...failures], []);
});
test('a switch looks different hovered and pressed', async (t) => {
  const f = await app(t);
  settings(f);
  for (const env of MODES) {
    const node = byClass(f.dom(env.theme), 'settings-switch')[0], knob = byClass(node, 'settings-switch-knob')[0];
    const look = (s) => inState(node, s, () => JSON.stringify([node, knob].map((n) => {
      const c = computed(n, env);
      return ['background-color', 'box-shadow', 'filter', 'opacity', 'border-color', 'outline', 'outline-color', 'width'].map((p) => String(c.get(p)));
    })));
    assert.equal(new Set(Object.values(STATES).map(look)).size, 3, env.mode);
  }
});
test('window buttons keep their own colours but pressing differs from hovering', async (t) => {
  const f = await app(t);
  for (const env of MODES) for (const node of byClass(f.dom(env.theme), 'tb-win-btn')) {
    const [hover, press] = [STATES.hover, STATES.press].map((s) => inState(node, s, () => fill(node, env)));
    assert.ok(distance(hover, press) >= 2, `${env.mode} ${node.attrs.class}: ${hex(hover)} and ${hex(press)}`);
  }
});
test('selected items still look selected while hovered and pressed', async (t) => {
  const pairs = [
    ['theme choice', settings, (d) => all(d, (n) => n.attrs.role === 'radio'), (n) => n.attrs['aria-checked'] === 'true'],
    ['font preset', settings, (d) => all(d, (n) => 'aria-pressed' in n.attrs && n.tag === 'button'), (n) => n.attrs['aria-pressed'] === 'true'],
    ['directory row', none, (d) => byClass(d, 'spaces-row'), (n) => has(n, 'is-selected')],
    ['session row', none, (d) => byClass(d, 'agents-row'), (n) => has(n, 'is-active')],
  ];
  for (const [what, open, list, selected] of pairs) {
    await each(t, (f) => {
      open(f);
      for (const env of MODES) {
        const nodes = list(f.dom(env.theme));
        const on = nodes.find(selected), off = nodes.find((n) => !selected(n));
        for (const s of [STATES.hover, STATES.press]) {
          const look = (n) => inState(n, s, () => { const c = computed(n, env); return [hex(fill(n, env)), hex(color(c.get('color'))), String(c.get('font-weight')), String(c.get('box-shadow'))].join(); });
          assert.notEqual(look(on), look(off), `${env.mode} ${what} ${s}`);
        }
      }
    });
  }
});

/** What marks keyboard focus: an outline, or a ring or border that is not there otherwise. */
function ringOf(node, env, states) {
  const read = () => {
    const c = computed(node, env), out = [];
    if (!['none', undefined].includes(c.get('outline-style')) && parseFloat(c.get('outline-width')) > 0 && color(c.get('outline-color'), c.get('color'))[3]) out.push(hex(color(c.get('outline-color'), c.get('color'))));
    for (const s of shadows(c.get('box-shadow'), c.get('color'))) out.push(`shadow ${s.slice(0, 4)} ${hex(s[4])}`);
    if (c.get('border-style') !== 'none' && c.get('border-color')) out.push(`border ${hex(color(c.get('border-color'), c.get('color')))}`);
    return out;
  };
  const rest = read();
  return inState(node, states, read).filter((x) => !rest.includes(x));
}
test('keyboard focus draws a ring on every control; a mouse click alone does not', async (t) => {
  const missing = [], extra = [];
  for (const [what, open, find] of CONTROLS) {
    await each(t, (f) => {
      open(f);
      for (const env of MODES) {
        const node = find(f.dom(env.theme));
        if (node.tag !== 'button' && node.attrs.tabindex !== '0') continue; // the keyboard cannot reach it
        if (!ringOf(node, env, ['focus-visible']).length) missing.push(`${env.mode} ${what}`);
        if (ringOf(node, env, ['focus']).length) extra.push(`${env.mode} ${what}`);
      }
    });
  }
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] });
});
test('a text field shows its focus ring however it got focus', async (t) => {
  const f = await app(t);
  settings(f);
  for (const env of MODES) {
    const dom = f.dom(env.theme);
    for (const field of all(dom, (n) => n.tag === 'input' && n.attrs.type !== 'range')) {
      const shown = [field, field.parent].some((n) => inState(field, ['focus'], () => ringOf(n, env, []).length || ringOf2(n, env, field)));
      assert.ok(shown, `${env.mode} ${field.attrs['aria-label']}`);
    }
  }
});
function ringOf2(node, env, field) {
  const read = () => { const c = computed(node, env); return [c.get('outline-style'), c.get('border-color'), c.get('box-shadow')].join(); };
  const focused = read();
  const held = [...ancestors(field)].map((n) => [n, new Set(n.states)]);
  for (const [n] of held) n.states.clear();
  const rest = read();
  for (const [n, s] of held) n.states = s;
  return focused !== rest;
}

test('a control that cannot be used is half transparent as a whole and does not react', async (t) => {
  const f = await fixture(t, { platform: 'windows', nodes: true });
  f.mem.setItem('terminal.fontSize', '24');
  const { default: SettingsDialog } = await import('../src/components/chrome/SettingsDialog.jsx');
  const { default: NewAgentDialog } = await import('../src/components/chrome/NewAgentDialog.jsx');
  const { default: ContextMenu } = await import('../src/components/chrome/ContextMenu.jsx');
  const cases = [
    ['size step', SettingsDialog, { open: true, settings: { 'terminal.fontSize': 24 }, onClose() {} }, named('增大字号')],
    ['dialog submit', NewAgentDialog, { open: true, spaceName: 'x', launchers: [{ provider: 'antigravity', display_name: 'x' }], onCreate() {}, onCancel() {} }, (d) => all(d, (n) => n.attrs.type === 'submit')[0]],
    ['menu item', ContextMenu, { open: true, x: 0, y: 0, onClose() {}, items: [{ key: 'a', label: '不可用', disabled: true, onClick() {} }] }, first('cm-item')],
  ];
  for (const [what, type, props, find] of cases) {
    const tree = live(type, props);
    for (const env of MODES) {
      const node = find(inApp(toElements(tree.run()), env.theme));
      assert.ok('disabled' in node.attrs, `${what} is disabled`);
      const opacity = (s) => inState(node, s, () => Number(computed(node, env).get('opacity') ?? 1));
      const fills = Object.values(STATES).map((s) => inState(node, s, () => hex(fill(node, env))));
      assert.deepEqual([opacity([]), opacity(STATES.hover), new Set(fills).size], [0.5, 0.5, 1], `${env.mode} ${what}: ${fills}`);
    }
    tree.unmount();
  }
});

/* ——— pointer shapes ——— */

/** The shape the browser draws: `auto` is a text bar over selectable text and an arrow elsewhere. */
function shape(node, env) {
  const c = computed(node, env);
  const v = c.get('cursor') ?? 'auto';
  if (v !== 'auto') return v;
  if (node.tag === 'a' && 'href' in node.attrs) return 'pointer';
  const selectable = (c.get('user-select') ?? c.get('-webkit-user-select')) !== 'none';
  return selectable && node.children.some((x) => typeof x === 'string' && x.trim()) ? 'text' : 'default';
}
const interactive = (n) => n.tag === 'button' || ['checkbox', 'radio', 'switch', 'tab', 'menuitem'].includes(n.attrs.role) || n.attrs.type === 'range'
  || ['agents-row', 'spaces-row', 'dp-row'].some((c) => has(n, c));
for (const [what, open] of [['main window', none], ['settings', settings], ['new agent', (f) => f.side().onNewAgent(f.side().spaces[0].key)], ['devices', devices], ['menu', (f) => agentMenu(f, A)], ['add device', (f) => { devices(f); f.lookup(f.DevicesPopover).onAddDevice(); }]]) {
  test(`${what}: buttons, rows, tabs, sliders and everything inside them show the plain arrow`, async (t) => {
    const f = await app(t);
    open(f);
    const wrong = new Set();
    for (const control of all(f.dom('light'), interactive)) {
      for (const n of all(control, () => true)) {
        if (n.tag === 'input' && n.attrs.type !== 'range') continue;
        const got = shape(n, MODES[0]);
        if (got !== 'default') wrong.add(`${n.attrs.class ?? n.tag}: ${got}`);
      }
    }
    assert.deepEqual([...wrong], []);
  });
}
test('disabled controls show the plain arrow, never the forbidden sign', () => {
  const dom = inApp(['nad-tile', 'nad-switch', 'chr-btn', 'cm-item', 'settings-step'].map((c) => el('button', { class: `chr-btn-reset ${c}`, disabled: '' }, ['x']))
    .concat(el('div', { class: 'nad-bypass is-disabled' })), 'light');
  for (const n of [...all(dom, (x) => x.tag === 'button'), ...byClass(dom, 'nad-bypass')]) assert.equal(shape(n, MODES[0]), 'default', n.attrs.class);
});
test('scrims, dialog padding and the pane close button show the plain arrow', async (t) => {
  const f = await app(t);
  settings(f);
  const dom = f.dom('light');
  for (const cls of ['chr-scrim', 'settings-dialog', 'settings-body', 'settings-card']) assert.equal(shape(byClass(dom, cls)[0], MODES[0]), 'default', cls);
  const pane = inApp([el('div', { class: 'terminal-stage' }, [el('div', { class: 'pane-host' }, [el('button', { class: 'pane-close-btn' }, [])])])]);
  assert.equal(shape(byClass(pane, 'pane-close-btn')[0], MODES[0]), 'default');
});
test('text fields show the text bar and split gaps the matching double arrow, dragging included', async (t) => {
  const f = await app(t);
  settings(f);
  for (const n of all(f.dom('light'), (x) => x.tag === 'input' && x.attrs.type !== 'range')) assert.equal(shape(n, MODES[0]), 'text', n.attrs['aria-label']);
  for (const [axis, want] of [['x', 'col-resize'], ['y', 'row-resize']]) for (const drag of ['', ' is-dragging']) {
    const gap = el('div', { class: `split-resizer${drag}`, 'data-axis': axis });
    inApp([el('div', { class: 'terminal-stage' }, [gap])]);
    assert.ok([want, axis === 'x' ? 'ew-resize' : 'ns-resize'].includes(shape(gap, MODES[0])), axis);
  }
});
test('history text shows the text bar, its title and buttons the plain arrow', () => {
  const dom = historyDom('light');
  assert.equal(shape(byClass(dom, 'terminalpane-history-body')[0], MODES[0]), 'text');
  for (const cls of ['terminalpane-history-head', 'terminalpane-history-btn']) assert.equal(shape(byClass(dom, cls)[0], MODES[0]), 'default', cls);
});

/* ——— device rows ——— */

const deviceList = [{ id: 'a', name: '工作站', url: 'ws://a', online: true, checked: true }, { id: 'b', name: '笔记本', url: 'ws://b', online: false, checked: false }];
async function popover(t) {
  const f = await fixture(t);
  const { default: DevicesPopover } = await import('../src/components/chrome/DevicesPopover.jsx');
  const calls = [];
  const tree = live(DevicesPopover, {
    devices: deviceList, onToggle: (...a) => calls.push(a), onToggleAll: (v) => calls.push(['all', v]),
    onRenameDevice() {}, onRemoveDevice() {}, onAddDevice() {}, onPairMobile() {}, onClose() {},
  });
  f.cleanup.push(() => tree.unmount());
  return { calls, dom: (theme) => inApp(toElements(tree.run()), theme) };
}
const press = (row, key, target = row) => {
  let prevented = false;
  const e = { key, code: key === ' ' ? 'Space' : key, target, currentTarget: row, repeat: false, stopPropagation() {}, preventDefault() { prevented = true; } };
  row.props.onKeyDown?.(e);
  row.props.onKeyUp?.(e);
  // A native button turns both keys into a click by itself.
  if (row.tag === 'button' && !prevented && target === row) row.props.onClick(e);
};
test('every device row is reachable with Tab and toggles with Space or Enter', async (t) => {
  const { calls, dom } = await popover(t);
  const boxes = () => all(dom('light'), (n) => n.attrs.role === 'checkbox');
  assert.equal(boxes().length, 3);
  for (const row of boxes()) assert.ok(row.tag === 'button' ? row.attrs.tabindex !== '-1' : row.attrs.tabindex === '0', `${text(row)} is in the Tab order`);
  press(boxes()[1], ' ');
  press(boxes()[2], 'Enter');
  assert.deepEqual(calls, [['a', false], ['b', true]]);
});
test('keys on a button or field inside a device row never toggle the row', async (t) => {
  const { calls, dom } = await popover(t);
  const row = () => all(dom('light'), (n) => n.attrs.role === 'checkbox')[1];
  const bubble = (inner, key) => {
    let stopped = false;
    const e = { key, target: inner, preventDefault() {}, stopPropagation() { stopped = true; } };
    for (const n of ancestors(inner)) { if (stopped) break; if (n.props?.onKeyDown) n.props.onKeyDown({ ...e, currentTarget: n }); if (n === row0) break; }
  };
  let row0 = row();
  assert.equal(row0.attrs.tabindex, '0');
  bubble(all(row0, (n) => n.tag === 'button')[0], ' ');
  bubble(all(row0, (n) => n.tag === 'button')[0], 'Enter');
  all(row0, (n) => n.tag === 'button')[0].props.onClick({ stopPropagation() {} });
  row0 = row();
  const input = all(row0, (n) => n.tag === 'input')[0];
  assert.ok(input, 'renaming');
  bubble(input, ' ');
  bubble(input, 'Enter');
  assert.deepEqual(calls, []);
});
test('device rows keep text 6 px from their edges and 3 px from the focus ring', async (t) => {
  const { dom } = await popover(t);
  for (const env of MODES) for (const row of all(dom(env.theme), (n) => n.attrs.role === 'checkbox')) {
    const c = computed(row, env);
    const pad = splitTop(c.get('padding'), ' ').map(parseFloat);
    const [top, bottom] = [parseFloat(c.get('padding-top') ?? pad[0]), parseFloat(c.get('padding-bottom') ?? pad[2] ?? pad[0])];
    assert.ok(top >= 6 && bottom >= 6, `${top} and ${bottom}`);
    const inset = inState(row, ['focus-visible'], () => {
      const f = computed(row, env);
      const outline = ['none', undefined].includes(f.get('outline-style')) ? 0 : -parseFloat(f.get('outline-offset') ?? 0);
      const rings = shadows(f.get('box-shadow'), f.get('color')).filter((s) => s[4][3]).map((s) => Math.abs(s[3]));
      return Math.max(0, outline, ...rings);
    });
    assert.ok(ringOf(row, env, ['focus-visible']).length, 'keyboard focus is visible');
    assert.ok(Math.min(top, bottom) - inset >= 3);
    assert.ok([undefined, 'auto'].includes(c.get('height')), 'the row grows with its lines');
  }
});
test('the settings button only changes its fill', async (t) => {
  const f = await app(t);
  for (const env of ENVS) {
    const node = byClass(f.dom(env.theme), 'sidebar-settings-btn')[0];
    for (const s of Object.values(STATES)) assert.ok(inState(node, s, () => [undefined, 'none'].includes(computed(node, env).get('transform')) && [undefined, 'none'].includes(computed(node, env).get('rotate'))), env.label);
  }
});
