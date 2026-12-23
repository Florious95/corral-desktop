// The history panel borrows the sidebar's column and never touches a terminal.
// Contract: win:diff/draw/historydock, shared:draw/paging.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, leaf, split, tab, setup, evt, fillRef, domNode, pick, sleep } from './stage1-app-fixture.js';
import { event, mount } from './stage1-v2-component-fixture.js';
import { R, S, uid, rows, catalog, until } from './stage1-v2-wire-fixture.js';
import { screen } from './live-tree.js';
import { MODES, all, ancestors, byClass, has, accessibleName, computed, color, hex, shadows, text } from './css-cascade.js';
import { BINARY_KIND, encodeBinary } from '../src/core/binary.js';

const A = uid('A'), AS = uid('A', S);
/** One wheel event over a terminal: its host sees it on the way down, and on the way up only if nobody stopped it. */
function wheel(host, deltaY = -120) {
  let stopped = false;
  const e = event({ deltaY, deltaMode: 0, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } });
  host.emit('wheel', e, true);
  if (!stopped) host.emit('wheel', e, false);
  return e;
}
async function app(t, { collapsed = false, layout = setup([tab('one', leaf(A)), tab('two', leaf(AS))]) } = {}) {
  const f = await fixture(t, { platform: 'windows', nodes: true, layout });
  const wire = f.auth('A', [catalog(rows([R, S]))]);
  await f.catalogVisible(A);
  const refs = (node) => {
    if (node.props['data-stage'] && node.props.ref) { node.props.ref.current = f.stageEl; return; }
    if (node.props.className?.includes('terminalpane-host') && node.props.ref && !node.props.ref.current) node.props.ref.current = Object.assign(domNode(), { isConnected: true, exactGrid: true });
    fillRef(node);
  };
  const dom = screen(f, { stage: true, refs });
  const button = (name) => all(dom(), (n) => n.tag === 'button' && accessibleName(n) === name)[0];
  const click = (name) => { const n = button(name); assert.ok(n, `the button ${name} is on screen`); n.props.onClick({ ...evt(0, 0), currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } }); };
  const s = {
    f, wire, dom, button, click,
    /** Presses the panel's own button by its visible text; the window has a 关闭 of its own. */
    press(label) { const n = byClass(dom(), 'terminalpane-history-btn').find((x) => text(x).trim() === label); assert.ok(n, `the panel has a button ${label}`); n.props.onClick(evt(0, 0)); },
    panels: () => byClass(dom(), 'terminalpane-history'),
    isCollapsed: () => !button('折叠侧栏'),
    saved: () => f.mem.getItem('corral.collapsed'),
    sent: () => wire.sent.filter((m) => m.type === 'resize' || m.type === 'subscribe').length,
    shown: (key) => byClass(dom(), 'pane-host').find((p) => !has(p, 'is-hidden') && (p.attrs['data-uid'] ?? p.attrs['data-pane-uid'] ?? key) === key),
    /** Turn the wheel up over the terminal of `ref`, which is at its top, and answer the request. */
    async open(ref = R, fromLine = -80, lineCount = 3, body = '一行\r\nsecond\r\nthird') {
      const hosts = byClass(dom(), 'terminalpane-host').map((n) => n.props.ref.current);
      const host = hosts.find((h) => h?.view && (h.view.opts.traceRef ?? '').endsWith(ref));
      assert.ok(host, 'the terminal is mounted');
      Object.assign(host.view, { rows: 24, cols: 80 });
      const before = wire.of('scrollback').length;
      wheel(host);
      const ask = wire.of('scrollback').slice(before).at(-1);
      assert.ok(ask, 'an older page is requested');
      s.answer(ref, ask, fromLine, lineCount, body);
      dom();
    },
    answer(ref, ask, fromLine, lineCount, body) {
      wire.onmessage({ data: encodeBinary({ kind: BINARY_KIND.SCROLLBACK, ref, reqId: ask.req_id, fromLine, lineCount, data: new TextEncoder().encode(body) }) });
    },
  };
  if (collapsed) click('折叠侧栏');
  dom();
  return s;
}
const inStage = (n) => ancestors(n).some((x) => ['pane-host', 'terminalpane', 'terminal-stage', 'main-stage-container'].some((c) => has(x, c)));

test('history opens in the sidebar column, outside every terminal, and sends no size', async (t) => {
  const s = await app(t);
  const sent = s.sent();
  await s.open();
  assert.equal(s.panels().length, 1);
  assert.equal(inStage(s.panels()[0]), false, 'the panel is outside the terminal stage');
  assert.equal(s.sent(), sent);
  assert.equal(s.isCollapsed(), false);
  s.press('关闭');
  assert.equal(s.panels().length, 0);
  assert.equal(s.isCollapsed(), false, 'the sidebar stays as the user left it');
  assert.equal(s.sent(), sent);
});
test('a collapsed sidebar opens for the panel only: closing it collapses again and nothing is saved', async (t) => {
  const s = await app(t, { collapsed: true });
  assert.deepEqual([s.isCollapsed(), s.saved()], [true, 'true']);
  await s.open();
  assert.deepEqual([s.panels().length, s.isCollapsed(), s.saved()], [1, false, 'true']);
  s.click('视图选项');
  pick(s.f.lookup(s.f.ContextMenu).items, '双列').onClick();
  assert.deepEqual([s.panels().length, s.saved()], [1, 'true'], 'other settings neither close it nor save the loan');
  s.press('关闭');
  assert.deepEqual([s.panels().length, s.isCollapsed(), s.saved()], [0, true, 'true']);
});
for (const collapsed of [false, true]) {
  test(`collapsing the sidebar while history is open always wins, twelve times (${collapsed ? 'collapsed' : 'open'} before)`, async (t) => {
    const s = await app(t, { collapsed });
    for (let i = 0; i < 12; i++) {
      await s.open();
      assert.equal(s.isCollapsed(), false, `round ${i}: history has the column`);
      s.click('折叠侧栏');
      assert.deepEqual([s.panels().length, s.isCollapsed(), s.saved()], [0, true, 'true'], `round ${i}`);
      if (!collapsed) s.click('展开侧栏');
    }
  });
}
test('switching tabs hides the panel and gives the column back; returning shows it again', async (t) => {
  const s = await app(t, { collapsed: true });
  await s.open();
  s.f.bar().onSelectTab('tab-two');
  assert.deepEqual([s.panels().filter((n) => !ancestors(n).some((x) => has(x, 'is-hidden'))).length, s.isCollapsed()], [0, true]);
  s.f.bar().onSelectTab('tab-one');
  assert.deepEqual([s.panels().length, s.isCollapsed()], [1, false]);
  assert.equal(s.saved(), 'true');
});
test('removing the pane closes its panel', async (t) => {
  const s = await app(t, { collapsed: true });
  await s.open();
  s.f.bar().onCloseTab('tab-one');
  assert.deepEqual([s.panels().length, s.isCollapsed()], [0, true]);
});
test('only one panel exists: a second pane takes it over', async (t) => {
  const s = await app(t, { layout: setup([tab('one', split(leaf(A), leaf(AS)))]) });
  await s.open(R, -80, 3);
  await s.open(S, -60, 2);
  assert.equal(s.panels().length, 1);
  assert.match(text(s.panels()[0]), /历史 -60\.\.-59（2 行）/);
  s.press('关闭');
  assert.equal(s.panels().length, 0, 'the first one does not come back');
});
test('the title is always whole, and both buttons say what they do', async (t) => {
  const s = await app(t);
  await s.open();
  for (const [from, count, title] of [[-80, 3, '历史 -80..-78（3 行）'], [-1000, 100, '历史 -1000..-901（100 行）'], [-50000, 200, '历史 -50000..-49801（200 行）']]) {
    s.press('更早');
    s.answer(R, s.wire.of('scrollback').at(-1), from, count, 'x');
    const head = byClass(s.dom(), 'terminalpane-history-head')[0];
    const label = all(head, (n) => /历史.*行）/s.test(text(n)) && !all(n, (x) => x.tag === 'button').length).at(-1);
    assert.ok(label, 'a title without the buttons');
    assert.equal(text(label).replace(/\s+/g, ' ').trim(), title);
    assert.notEqual(computed(label, MODES[0]).get('text-overflow'), 'ellipsis');
    assert.equal(computed(label, MODES[0]).get('white-space'), 'nowrap');
    assert.deepEqual(byClass(head, 'terminalpane-history-btn').map((n) => text(n).trim()), ['更早', '关闭']);
    for (const n of byClass(head, 'terminalpane-history-btn')) assert.ok(accessibleName(n).includes(text(n).trim()));
  }
});
test('history text has the size and row height of its terminal', async (t) => {
  const s = await app(t);
  const size = s.f.terminal(A).fontSize;
  await s.open();
  const { terminalRowPixels } = await import('../src/term/fontMetrics.js');
  const c = computed(byClass(s.dom(), 'terminalpane-history-body')[0], MODES[0]);
  assert.equal(parseFloat(c.get('font-size')), size);
  const lineHeight = c.get('line-height');
  assert.equal(/px$/.test(lineHeight) ? parseFloat(lineHeight) : parseFloat(lineHeight) * size, terminalRowPixels(size, 1));
});
test('the panel looks like the sidebar card: radius 10, ring and shadow, a thin line under its title', async (t) => {
  const s = await app(t);
  await s.open();
  for (const env of MODES) {
    const [panel] = byClass(s.dom(env.theme), 'terminalpane-history');
    const card = ancestors(panel).find((n) => computed(n, env).get('border-radius') === '10px');
    assert.ok(card && !byClass(card, 'sidebar').length, 'radius 10 on the panel or the box that holds only it');
    const c = computed(card, env);
    const layers = shadows(c.get('box-shadow'), c.get('color')).filter((x) => x[4][3]);
    assert.ok(layers.some(([x, y, blur, spread]) => !x && !y && !blur && spread > 0) || c.get('border-style') === 'solid', 'ring');
    assert.ok(layers.some(([, , blur]) => blur > 0), 'shadow');
    assert.equal(color(c.get('background-color'))[3], 1, 'the sidebar below does not show through');
    const head = computed(byClass(panel, 'terminalpane-history-head')[0], env);
    assert.ok(hex(color(head.get('border-bottom-color') ?? head.get('border-color'), head.get('color'))) && (head.get('border-bottom-style') ?? head.get('border-style')) === 'solid', 'line');
  }
});
test('a late answer to a request already sent reopens the panel after it was closed', async (t) => {
  const s = await app(t);
  await s.open();
  s.press('更早');
  const ask = s.wire.of('scrollback').at(-1);
  s.press('关闭');
  assert.equal(s.panels().length, 0);
  s.answer(R, ask, -130, 50, 'older');
  await until(() => s.panels().length === 1, 'the matching answer shows');
  assert.equal(inStage(s.panels()[0]), false);
});
/** The real pane over the real xterm buffer; `turn` is one wheel event on its host. */
async function pane(t) {
  const f = await fixture(t, { layout: setup([tab('one', leaf(A))]) });
  const wire = f.auth('A', [catalog(rows([R]))]);
  await f.catalogVisible(A);
  const host = Object.assign(domNode(), { isConnected: true, realBuffer: true });
  const view = mount(f.TerminalPane, f.terminal(A), (e) => { if (e.type === 'div') e.props.ref.current = host; });
  f.cleanup.push(() => view.unmount());
  view.run();
  const { term } = host.view;
  return { term, turn: (deltaY) => wheel(host, deltaY), asked: () => wire.of('scrollback').length, scrolled: () => wire.of('scroll_wheel').map((m) => m.delta), type: (s) => new Promise((done) => term.write(s, done)) };
}
test('one real wheel turn at the top asks for one page and still scrolls the remote once', async (t) => {
  const p = await pane(t);
  const e = p.turn(-120);
  assert.equal(e.defaultPrevented, true);
  assert.equal(p.asked(), 1);
  p.turn(-120);
  assert.equal(p.asked(), 1, 'the next turn is within 400 ms');
  await until(() => p.scrolled().length, 'the remote scrolls');
  await sleep(80);
  assert.deepEqual(p.scrolled(), [-6], 'both turns, once each');
  p.turn(120);
  await until(() => p.scrolled().length === 2, 'down');
  assert.deepEqual([p.scrolled()[1], p.asked()], [3, 1]);
});
test('a program that owns the screen or the mouse gets the wheel without a history request', async (t) => {
  const p = await pane(t);
  await p.type('\x1b[?1049h');
  p.turn(-120);
  await p.type('\x1b[?1049l\x1b[?1000h');
  p.turn(-120);
  assert.equal(p.asked(), 0);
  await until(() => p.scrolled().length, 'the remote scrolls');
  await p.type('\x1b[?1000l');
  p.turn(-120);
  assert.equal(p.asked(), 1, 'back at a plain prompt the same turn asks');
});
test('the wheel over the panel itself neither asks for a page nor scrolls the remote', async (t) => {
  const s = await app(t);
  await s.open();
  const before = s.wire.of('scrollback').length;
  await sleep(80);
  const scrolled = s.wire.of('scroll_wheel').length;
  const body = byClass(s.dom(), 'terminalpane-history-body')[0];
  for (const n of ancestors(body)) n.props?.onWheel?.(event({ deltaY: -120, deltaMode: 0 }));
  if (body.props.ref?.current?.emit) wheel(body.props.ref.current);
  await sleep(80);
  assert.deepEqual([s.wire.of('scrollback').length, s.wire.of('scroll_wheel').length], [before, scrolled]);
});
