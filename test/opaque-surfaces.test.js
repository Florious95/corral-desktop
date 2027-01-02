// Dialogs, popovers and toasts never let the content behind show through; text, icons, dots and focus
// keep their contrast. Contract: win:diff/chrome/dialogs, win:diff/chrome/surfaces, shared:sidebar/glyph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, leaf, tab, setup, agentMenu, pickClose, expand } from './stage1-app-fixture.js';
import { R, S, uid, rows, catalog } from './stage1-v2-wire-fixture.js';
import { live, screen, inApp } from './live-tree.js';
import { mount, Portal } from './stage1-v2-component-fixture.js';
import {
  ENVS, MODES, all, byClass, has, computed, color, contrast, over, fill, hex, inState, shadows, splitTop, toElements, page, text, el,
} from './css-cascade.js';

const A = uid('A'), AS = uid('A', S);
const TEXT = {
  light: { '--text': '#3A3835', '--text-secondary': '#55524B', '--text-muted': '#65615A', '--text-faint': '#8A867E', '--icon': '#65615A', '--input-focus': '#8F7B4B' },
  dark: { '--text': '#E5E7EB', '--text-secondary': '#B7C0CD', '--text-muted': '#9DAABB', '--text-faint': '#9DAABB', '--icon': '#AAB6C5', '--input-focus': '#8FAADC' },
};
const DIALOG = { light: '#FCFBF9', dark: '#1E242D' }, POPOVER = { light: '#FCFBF9', dark: '#272F3A' };
const SURFACES = {
  light: ['--canvas', '--surface-0', '--surface-1', '--surface-2', '--surface-3', '--sidebar-bg'],
};
SURFACES.dark = SURFACES.light;

const token = (env, name) => { const c = computed(page([], env.theme), env); return color(c.resolve(`var(${name})`), '#000'); };
const is = (got, want, label) => assert.equal(hex(got), want, label);

async function app(t) {
  const f = await fixture(t, { platform: 'windows', nodes: true, layout: setup([tab('one', leaf(A)), tab('two', leaf(AS))]) });
  f.auth('A', [catalog(rows([R, S]))]);
  await f.catalogVisible(A);
  return Object.assign(f, { dom: screen(f) });
}
const OPEN = {
  settings: (f) => f.side().onOpenSettings(),
  'new agent': (f) => f.side().onNewAgent(f.side().spaces[0].key),
  'close confirmation': (f) => pickClose(agentMenu(f, A)).onClick(),
  'add device': (f) => { f.side().onToggleDevices(); f.lookup(f.DevicesPopover).onAddDevice(); },
  devices: (f) => f.side().onToggleDevices(),
  menu: (f) => agentMenu(f, A),
};
async function toast(t) {
  const f = await fixture(t);
  const { default: Toast } = await import('../src/components/chrome/Toast.jsx');
  const tree = live(Toast, { message: '已复制', onDone() {} });
  f.cleanup.push(() => tree.unmount());
  return (theme) => inApp(toElements(tree.run()), theme);
}
const CARDS = { settings: ['chr-dialog', DIALOG], 'new agent': ['chr-dialog', DIALOG], 'close confirmation': ['chr-dialog', DIALOG], 'add device': ['chr-dialog', DIALOG], devices: ['dp', POPOVER], menu: ['cm', POPOVER] };

/** Its own paint: opaque, the right colour, and nothing behind it blurred. */
function assertOpaque(node, want, env) {
  const c = computed(node, env);
  is(color(c.get('background-color')), want[env.mode], `${env.label}: background`);
  for (const prop of ['backdrop-filter', '-webkit-backdrop-filter']) assert.ok([undefined, 'none'].includes(c.get(prop)), `${env.label}: ${prop} is ${c.get(prop)}`);
  assert.equal(Number(c.get('opacity') ?? 1), 1);
}
for (const [name, [cls, want]] of Object.entries(CARDS)) {
  test(`${name}: the card is fully opaque in every appearance setting`, async (t) => {
    const f = await app(t);
    OPEN[name](f);
    for (const env of ENVS) {
      const [card] = byClass(f.dom(env.theme), cls);
      assert.ok(card, `${name} is open`);
      assertOpaque(card, want, env);
    }
  });
}
test('toast: opaque, with body text colour instead of fixed white', async (t) => {
  const dom = await toast(t);
  for (const env of ENVS) {
    const [card] = byClass(dom(env.theme), 'toast');
    assertOpaque(card, DIALOG, env);
    is(color(computed(card, env).get('color')), TEXT[env.mode]['--text'], env.label);
  }
});
test('the scrim keeps its tint and slight blur', async (t) => {
  const f = await app(t);
  OPEN.settings(f);
  for (const env of MODES) {
    const c = computed(byClass(f.dom(env.theme), 'chr-scrim')[0], env);
    const alpha = color(c.get('background-color'))[3];
    assert.ok(alpha > 0 && alpha < 1, env.label);
    assert.match(c.get('backdrop-filter') ?? '', /blur\([1-9]/, env.label);
  }
});

test('the four text levels, icons and the focus colour have their contract values in every appearance setting', () => {
  for (const env of ENVS) for (const [name, want] of Object.entries(TEXT[env.mode])) is(token(env, name), want, `${env.label}: ${name}`);
});
test('body, secondary and muted text reach 4.5 on every surface, the sidebar and its selected row', () => {
  for (const env of ENVS) {
    const selected = over(token(env, '--sel-bg'), token(env, '--sidebar-bg'));
    for (const name of ['--text', '--text-secondary', '--text-muted']) {
      for (const [where, back] of [...SURFACES[env.mode].map((s) => [s, token(env, s)]), ['selected row', selected]]) {
        const ratio = contrast(token(env, name), back);
        assert.ok(ratio >= 4.5, `${env.label}: ${name} on ${where} is ${ratio.toFixed(2)}`);
      }
    }
  }
});
test('placeholder text reaches 3 inside its field, and the focus colour reaches 3 where focus can appear', () => {
  for (const env of ENVS) {
    const field = contrast(token(env, '--text-faint'), token(env, '--field-bg'));
    assert.ok(field >= 3, `${env.label}: placeholder is ${field.toFixed(2)}`);
    const selected = over(token(env, '--sel-bg'), token(env, '--sidebar-bg'));
    for (const [where, back] of [['dialog', token(env, '--glass-dialog')], ['popover', token(env, '--glass-popover')], ['field', token(env, '--field-bg')], ['canvas', token(env, '--canvas')], ['sidebar', token(env, '--sidebar-bg')], ['selected row', selected]]) {
      const ratio = contrast(token(env, '--input-focus'), back);
      assert.ok(ratio >= 3, `${env.label}: focus on ${where} is ${ratio.toFixed(2)}`);
    }
  }
});

test('tab text is secondary at rest and body text when selected or hovered', async (t) => {
  const f = await app(t);
  for (const env of MODES) {
    const tabs = byClass(f.dom(env.theme), 'tb-tab');
    const ink = (n) => color(computed(n, env).get('color'));
    const active = tabs.find((n) => has(n, 'is-active')), idle = tabs.find((n) => !has(n, 'is-active'));
    is(ink(active), TEXT[env.mode]['--text'], env.label);
    is(ink(idle), TEXT[env.mode]['--text-secondary'], env.label);
    is(inState(idle, ['hover'], () => ink(idle)), TEXT[env.mode]['--text'], env.label);
  }
});
test('the close button of the selected tab is not dimmed; others appear on hover or keyboard focus only', async (t) => {
  const f = await app(t);
  for (const env of MODES) {
    const tabs = byClass(f.dom(env.theme), 'tb-tab');
    const close = (n) => byClass(n, 'tb-tab-close')[0];
    const opacity = (n) => Number(computed(n, env).get('opacity') ?? 1);
    const active = tabs.find((n) => has(n, 'is-active')), idle = tabs.find((n) => !has(n, 'is-active'));
    assert.equal(opacity(close(active)), 1, env.label);
    assert.equal(opacity(close(idle)), 0, env.label);
    assert.ok(inState(idle, ['hover'], () => opacity(close(idle))) > 0, env.label);
    assert.ok(inState(close(idle), ['focus-visible'], () => opacity(close(idle))) > 0, env.label);
    for (const [what, node] of [['selected tab close', close(active)], ['new tab', byClass(f.dom(env.theme), 'tb-tab-add')[0]]]) {
      const ratio = contrast(over(color(computed(node, env).get('color')), fill(node, env)), fill(node, env));
      assert.ok(ratio >= 3, `${env.label}: ${what} is ${ratio.toFixed(2)}`);
    }
  }
});

const DOT = { light: '#7A766D', dark: '#8291A5' };
test('idle dots use the idle colour, reach 3 on their backgrounds and differ from unknown', async (t) => {
  await fixture(t);
  for (const env of MODES) {
    const row = (cls) => el('div', { class: 'agents-row' }, [el('span', { class: `agents-dot ${cls}` })]);
    const lamp = (cls) => el('div', { class: 'tb-tab' }, [el('span', { class: `tb-tab-lamp ${cls}` })]);
    const dom = inApp([el('div', { class: 'sidebar' }, [row('is-idle'), row('is-unknown')]), lamp('is-idle'), lamp('is-unknown')], env.theme);
    const look = (n) => { const c = computed(n, env); return [c.get('background-color') ?? 'transparent', c.get('border-style') ?? 'none', c.get('border-color') ?? 'transparent', c.get('border-width')].map((v) => (/^#|rgb|trans/.test(v ?? '') ? hex(color(v)) : v)); };
    const paint = (n) => { const c = computed(n, env); const bg = color(c.get('background-color')); return bg[3] ? bg : color(c.get('border-color'), c.get('color')); };
    for (const cls of ['agents-dot', 'tb-tab-lamp']) {
      const [idle, unknown] = byClass(dom, cls);
      is(paint(idle), DOT[env.mode], `${env.label}: ${cls}`);
      assert.notDeepEqual(look(idle), look(unknown), `${env.label}: ${cls} idle and unknown look the same`);
    }
    for (const where of ['--canvas', '--sidebar-bg']) assert.ok(contrast(color(DOT[env.mode]), token(env, where)) >= 3);
    assert.ok(contrast(paint(byClass(dom, 'agents-dot')[0]), over(token(env, '--sel-bg'), token(env, '--sidebar-bg'))) >= 3, env.label);
  }
});

async function mark(t) {
  await fixture(t);
  const { default: ProviderIcon } = await import('../src/components/sidebar/ProviderIcon.jsx');
  return (props, theme) => {
    const tree = live(ProviderIcon, { size: 18, ...props });
    const dom = inApp(toElements(tree.run()), theme);
    tree.unmount();
    return all(dom, (n) => n.attrs['aria-label'] || n.attrs.alt)[0];
  };
}
test('idle provider marks fade to 0.75 in light and 0.65 in dark; active ones are full strength', async (t) => {
  const icon = await mark(t);
  for (const env of ENVS) for (const provider of ['codex', 'cursor', 'pi', 'grok', 'antigravity', 'copilot']) {
    const opacity = (active) => Number(computed(icon({ provider, active }, env.theme), env).get('opacity') ?? 1);
    assert.deepEqual([opacity(false), opacity(true)], [env.mode === 'dark' ? 0.65 : 0.75, 1], `${env.label}: ${provider}`);
  }
});
test('an idle Claude mark does not fade: it is one quieter colour of its own; the active one keeps the brand image', async (t) => {
  const icon = await mark(t);
  for (const env of ENVS) for (const provider of ['claude_code', 'claude']) {
    const idle = icon({ provider, active: false }, env.theme), c = computed(idle, env);
    assert.equal(Number(c.get('opacity') ?? 1), 1, `${env.label}: opacity`);
    assert.match(c.get('mask-image') ?? c.get('mask') ?? c.get('-webkit-mask-image') ?? '', /url\(/, `${env.label}: painted through the logo outline`);
    is(color(c.get('background-color')), { light: '#A95F48', dark: '#CF856C' }[env.mode], env.label);
    assert.ok([undefined, 'none'].includes(c.get('filter')));
    const active = icon({ provider, active: true }, env.theme);
    assert.equal(active.tag, 'img');
    assert.equal(Number(computed(active, env).get('opacity') ?? 1), 1);
  }
});
test('idle monochrome and Claude marks reach 3 where they are shown, including hovered and pressed rows and tabs', async (t) => {
  const f = await app(t);
  for (const env of MODES) {
    const dom = f.dom(env.theme);
    const strength = env.mode === 'dark' ? 0.65 : 0.75;
    for (const node of [...byClass(dom, 'agents-row'), ...byClass(dom, 'tb-tab')]) {
      for (const states of [[], ['hover'], ['hover', 'active']]) inState(node, states, () => {
        const back = fill(node, env);
        const mono = over([...token(env, '--text').slice(0, 3), strength], back);
        for (const [what, c] of [['monochrome', mono], ['claude', color({ light: '#A95F48', dark: '#CF856C' }[env.mode])]]) {
          assert.ok(contrast(c, back) >= 3, `${env.label}: ${what} on ${node.attrs.class} ${states}`);
        }
      });
    }
  }
});

test('settings footer is 56 high with the done button 24 from the right; theme choices keep 6 between icon and text', async (t) => {
  const f = await app(t);
  OPEN.settings(f);
  const env = MODES[0], dom = f.dom('light');
  const footer = computed(byClass(dom, 'settings-footer')[0], env);
  assert.equal(footer.get('height') ?? footer.get('min-height'), '56px');
  assert.equal(footer.get('align-items'), 'center');
  const sides = splitTop(footer.get('padding') ?? '', ' ');
  assert.equal(footer.get('padding-right') ?? sides[1] ?? sides[0], '24px');
  for (const n of all(dom, (x) => x.attrs.role === 'radio')) assert.equal(computed(n, env).get('gap'), '6px');
});
test('settings height is the natural height up to the viewport minus 32, and only the middle scrolls', async (t) => {
  const f = await app(t);
  OPEN.settings(f);
  const env = MODES[0], dom = f.dom('light');
  const get = (cls, prop) => computed(byClass(dom, cls)[0], env).get(prop);
  assert.match(get('settings-dialog', 'max-height'), /^calc\(\s*100d?vh\s*-\s*32px\s*\)$/);
  assert.ok([undefined, 'auto', 'fit-content', 'max-content'].includes(get('settings-dialog', 'height')), 'no fixed height');
  assert.match(get('settings-body', 'overflow-y') ?? get('settings-body', 'overflow'), /auto|scroll/);
  assert.ok([undefined, 'none'].includes(get('settings-body', 'max-height')), 'no second limit on the middle');
  for (const cls of ['settings-header', 'settings-footer']) assert.ok(get(cls, 'flex') === 'none' || get(cls, 'flex-shrink') === '0', `${cls} never shrinks`);
});
test('settings group cards are told apart by fill and a thin ring, with no shadow below', async (t) => {
  const f = await app(t);
  OPEN.settings(f);
  for (const env of MODES) for (const card of byClass(f.dom(env.theme), 'settings-card')) {
    const c = computed(card, env);
    const layers = shadows(c.get('box-shadow'), c.get('color'));
    assert.deepEqual(layers.filter(([x, y, blur, , ink]) => ink[3] && (x || y || blur)), [], `${env.label}: ${c.get('box-shadow')}`);
    assert.ok(layers.some(([, , , spread]) => spread > 0 && spread <= 1) || (c.get('border-style') === 'solid' && color(c.get('border-color'))[3] > 0), `${env.label}: ring`);
  }
});
test('a line appears under the settings title only while the middle is scrolled down', async (t) => {
  const f = await app(t);
  OPEN.settings(f);
  const env = MODES[0];
  const line = () => {
    const dom = f.dom('light');
    const nodes = ['settings-header', 'settings-body'].flatMap((cls) => byClass(dom, cls));
    return nodes.map((n) => {
      const c = computed(n, env), after = computed(n, env, 'after'), before = computed(n, env, 'before');
      const border = (side) => (c.get(`border-${side}-style`) ?? c.get('border-style') ?? 'none') !== 'none' && hex(color(c.get(`border-${side}-color`) ?? c.get('border-color'), c.get('color')));
      return [has(n, 'settings-header') ? border('bottom') : border('top'), c.get('box-shadow'), after.get('background-color'), before.get('background-color'), after.get('opacity')].map(String);
    });
  };
  const rest = line();
  const scrollTo = (scrollTop) => {
    const [body] = byClass(f.dom('light'), 'settings-body');
    const target = Object.assign(body.props.ref?.current ?? {}, { scrollTop });
    body.props.onScroll?.({ target, currentTarget: target });
    target.emit?.('scroll', { target, currentTarget: target });
  };
  scrollTo(40);
  assert.notDeepEqual(line(), rest, 'scrolled: the line is there');
  scrollTo(0);
  assert.deepEqual(line(), rest, 'back at the top: it is gone');
});
test('switching theme with a dialog open recolours it and keeps what was typed', async (t) => {
  const f = await app(t);
  OPEN['add device'](f);
  const field = (theme) => all(f.dom(theme), (n) => n.tag === 'input' && n.attrs.type !== 'checkbox')[0];
  field('dark').props.onChange({ target: { value: 'typed-by-user' } });
  for (const env of [MODES[1], MODES[0], MODES[1]]) {
    const input = field(env.theme);
    assert.equal(input.attrs.value, 'typed-by-user');
    const [card] = byClass(f.dom(env.theme), 'chr-dialog');
    is(fill(card, env), DIALOG[env.mode], env.label);
    is(color(computed(card, env).get('color')), TEXT[env.mode]['--text'], env.label);
  }
  assert.ok(text(f.dom('light')).length > 0);
});

test('the toast is a body portal above modal content and never takes pointer input', async (t) => {
  const f = await app(t);
  OPEN['new agent'](f);
  const toast = mount(f.Toast, { message: '操作未确认', onDone() {} });
  f.cleanup.push(() => toast.unmount());
  const node = toast.run();
  assert.equal(node.type, Portal);
  assert.equal(node.props.container, document.body);
  for (const env of MODES) {
    const positioner = computed(byClass(page(toElements(expand(node.props.children)), env.theme), 'toast-pos')[0], env);
    const modal = f.dom(env.theme);
    assert.equal(positioner.get('pointer-events'), 'none');
    for (const cls of ['chr-dialog-pos', 'chr-scrim']) {
      assert.ok(+positioner.get('z-index') > +computed(byClass(modal, cls)[0], env).get('z-index'));
    }
  }
});
