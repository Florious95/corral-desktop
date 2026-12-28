// Copy and paste as the user does it: mouse, keys and dropped files on the production App (perf-app.js),
// read back at the clipboard and at the hosts. The clipboard, the mouse and the hosts are all in memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as page from './perf-dom.js';
import { openApp, leaf, split, tab, session, listing, uid, w } from './perf-app.js';
import { createElement } from 'react';
import { MemoryWire, until } from './stage1-v2-wire-fixture.js';
import { nativeCapabilities, setNativeEngineForTests } from '../src/core/nativeCapabilities.js';
import { DeviceManager } from '../src/core/devices.js';
import { KEYS } from '../src/core/store.js';

const { default: App } = await import('../src/App.jsx');
const { default: Toast } = await import('../src/components/chrome/Toast.jsx');
const { default: ContextMenu } = await import('../src/components/chrome/ContextMenu.jsx');

/* ——— what a browser adds to the in-memory page: events that stop, one mouse, hit testing, a clipboard ——— */
const INIT = Symbol('init');
/** An event type with read-only fields, as in a browser. */
function eventType(defaults, Base = Event) {
  const Kind = class extends Base {
    constructor(type, init = {}) { super(type, init); this[INIT] = { ...defaults, ...this[INIT], ...init }; }
    getModifierState(name) { return this[INIT][name === 'Control' ? 'ctrlKey' : `${name.toLowerCase()}Key`] === true; }
  };
  for (const name of Object.keys(defaults)) Object.defineProperty(Kind.prototype, name, { configurable: true, get() { return this[INIT][name]; } });
  return Kind;
}
const MODIFIERS = { altKey: false, ctrlKey: false, shiftKey: false, metaKey: false };
const MouseEvent = globalThis.MouseEvent = eventType({ ...MODIFIERS, clientX: 0, clientY: 0, pageX: 0, pageY: 0, screenX: 0, screenY: 0, button: 0, buttons: 0, detail: 0, relatedTarget: null });
const PointerEvent = globalThis.PointerEvent = eventType({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, MouseEvent);
const KeyboardEvent = globalThis.KeyboardEvent = eventType({ ...MODIFIERS, key: '', code: '', keyCode: 0, which: 0, charCode: 0, repeat: false, isComposing: false });
const ClipboardEvent = globalThis.ClipboardEvent = eventType({ clipboardData: null });

Object.getPrototypeOf(Node.prototype).dispatchEvent = function (ev) {
  const path = [];
  for (let n = this; n; n = n.parentNode ?? (n === document ? window : null)) path.push(n);
  let stopped = false, now = false;
  for (const [name, value] of Object.entries({
    target: this, composedPath: () => [...path],
    stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = now = true; },
  })) Object.defineProperty(ev, name, { configurable: true, value });
  const run = (node, capture) => {
    for (const x of node.listeners(ev.type)) {
      if (now) return;
      if (x.capture !== capture) continue;
      if (x.once) node.removeEventListener(ev.type, x.fn, capture);
      (x.fn.handleEvent ?? x.fn).call(x.fn.handleEvent ? x.fn : node, ev);
    }
  };
  for (const n of [...path].reverse()) if (!stopped) run(n, true);
  for (const n of ev.bubbles ? path : [this]) if (!stopped) run(n, false);
  return !ev.defaultPrevented;
};

// Data attributes show up in `dataset`, and selectors may also say `a b` and `:not(c)`.
const { setAttribute, matches } = Element.prototype;
Element.prototype.setAttribute = function (name, value) {
  setAttribute.call(this, name, value);
  if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(value);
};
Element.prototype.matches = function (selector) {
  return matches.call(this, selector) || (/:not\(|\s/.test(selector) && selector.split(',').some((one) => {
    const [own, ...above] = one.trim().split(/[\s>]+/).reverse();
    const wanted = own.replace(/:not\([^)]*\)/g, '');
    if ((wanted && !matches.call(this, wanted)) || [...own.matchAll(/:not\(([^)]*)\)/g)].some(([, not]) => matches.call(this, not))) return false;
    let at = this;
    return above.every((part) => (at = at?.parentElement?.closest(part)));
  }));
};

/** The stage sits right of the sidebar and under the tab bar. */
const STAGE = { left: 260, top: 40 };
const sized = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function () {
  const { width, height } = sized.call(this);
  let left = 0, top = 0;
  for (let n = this; n?.nodeType === 1; n = n.parentNode) {
    left += parseFloat(n.style.left) || 0;
    top += parseFloat(n.style.top) || 0;
    if (n.classList.contains('terminal-stage')) { left += STAGE.left; top += STAGE.top; }
  }
  return { left, top, x: left, y: top, width, height, right: left + width, bottom: top + height };
};
const styles = globalThis.getComputedStyle;
globalThis.getComputedStyle = (el) => Object.create(styles(el), {
  getPropertyValue: { value: (name) => styles(el).getPropertyValue(name) || (name.startsWith('padding') ? '0px' : '') },
});
const inside = (el, x, y) => { const r = el.getBoundingClientRect(); return x >= r.left && x < r.right && y >= r.top && y < r.bottom; };
/** Set to a node to put it over the whole window. */
let cover = null;
document.elementFromPoint = (x, y) => {
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
  if (cover?.isConnected) return cover;
  const pane = document.querySelectorAll('.pane-host').find((el) => !el.classList.contains('is-hidden') && inside(el, x, y));
  if (pane) return pane.children.find((el) => !el.matches('.terminalpane, .pane-close-btn')) ?? pane.querySelector('.xterm-screen') ?? pane;
  return document.querySelector(y < STAGE.top ? '.tb-session-header' : x < STAGE.left ? '.spaces-list' : '.terminal-stage');
};
document.elementsFromPoint = (x, y) => { const all = []; for (let n = document.elementFromPoint(x, y); n?.nodeType === 1; n = n.parentNode) all.push(n); return all; };
let captured = null;
Element.prototype.setPointerCapture = function () { captured = this; };
Element.prototype.hasPointerCapture = function () { return captured === this; };
Element.prototype.releasePointerCapture = function () { if (captured === this) captured = null; };

/** The mouse, in the order a browser reports it. A cancelled pointerdown silences the mouse events of that press. */
const mouse = {
  fire(type, [x, y], init) {
    const target = captured ?? document.elementFromPoint(x, y) ?? document.documentElement;
    const at = { clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y };
    return { target, kept: target.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, ...at, ...init })) };
  },
  press(at, { count = 1, ...held } = {}) {
    const { target, kept } = this.fire('pointerdown', at, { ...held, buttons: 1 });
    Object.assign(this, { count, held: true, compat: kept, on: target });
    // A press the page lets through takes the keyboard away from the terminal.
    if (kept && this.fire('mousedown', at, { ...held, buttons: 1, detail: count }).kept) document.activeElement?.blur();
  },
  move(at, held = {}) {
    this.fire('pointermove', at, { ...held, button: -1, buttons: 1 });
    if (this.compat) this.fire('mousemove', at, { ...held, buttons: 1 });
  },
  release(at, held = {}) {
    const { target } = this.fire('pointerup', at, held);
    if (this.compat) this.fire('mouseup', at, { ...held, detail: this.count });
    captured = null;
    this.held = false;
    if (target !== this.on) return;
    this.fire('click', at, { ...held, detail: this.count });
    if (this.count === 2) this.fire('dblclick', at, { ...held, detail: 2 });
  },
};

const MARK = 'marked';
const PNG = [137, 80, 78, 71];
const clip = {
  /** Puts text, the file manager's paths or a screenshot on it, and forgets what was written before. */
  hold({ text = '', files = null, image = null } = {}) { Object.assign(this, { text, files, image, writes: [], refuse: false, asked: 0, reader: null }); },
  write(text) { this.writes.push(text.replaceAll('\r\n', '\n')); Object.assign(this, { text, files: null, image: null }); },
  async readFiles() { this.asked += 1; return this.reader ? this.reader() : this.files; },
  /** What a paste event shows of it; gone once the event is over, as in a browser. */
  event(plain) {
    const kinds = { png: 'image/png', jpg: 'image/jpeg', txt: 'text/plain' };
    const named = (this.files ?? []).map((path) => path.split(/[\\/]/).at(-1)).map((name) => new File([Uint8Array.from(PNG)], name, { type: kinds[name.split('.').at(-1)] ?? '' }));
    const files = plain ? [] : [...named, ...(this.image ? [this.image] : [])], { text } = this;
    const items = [...(text ? [{ kind: 'string', type: 'text/plain', getAsFile: () => null }] : []), ...files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f }))];
    let over = false;
    return {
      end() { over = true; },
      data: {
        getData: (type) => (!over && /^text(\/plain)?$/i.test(type) ? text : ''),
        get types() { return over ? [] : [...(text ? ['text/plain'] : []), ...(files.length ? ['Files'] : [])]; },
        get items() { return over ? [] : items; },
        get files() { return over ? [] : files; },
      },
    };
  },
};
document.execCommand = (name) => {
  if (name !== 'copy' || clip.refuse) return false;
  let text = null;
  const from = document.activeElement;
  const untouched = from.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: { setData(type, value) { if (type.startsWith('text')) text = value; }, getData: () => '' } }));
  if (untouched) text = from.value || null; // the browser copies what the field itself has selected
  if (text !== null) clip.write(text);
  return text !== null;
};
const refused = () => { throw new DOMException('denied', 'NotAllowedError'); };
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
  async writeText(text) { if (clip.refuse) refused(); clip.write(text); },
  async write([item]) { if (clip.refuse) refused(); clip.write(await (await item.getType('text/plain')).text()); },
  async readText() { return clip.text; },
} });

/** A key pressed on whatever has the keyboard. The browser pastes for Ctrl+V and Ctrl+Shift+V unless the page stops it. */
function key(name, { ctrl = false, shift = false } = {}) {
  const from = document.activeElement;
  const keyCode = name === 'Enter' ? 13 : name.toUpperCase().charCodeAt(0);
  const init = { bubbles: true, cancelable: true, key: shift ? name.toUpperCase() : name, keyCode, which: keyCode, ctrlKey: ctrl, shiftKey: shift };
  const kept = from.dispatchEvent(new KeyboardEvent('keydown', init));
  if (kept && ctrl && name === 'v') {
    const { data, end } = clip.event(shift);
    from.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    end();
  }
  from.dispatchEvent(new KeyboardEvent('keyup', init));
}

/* ——— the App with something on screen ——— */
const A = uid('A', '%1'), B = uid('A', '%2');
const TEXT = 'first line here\r\nsecond line here\r\nthird line here';
const FULL = '\x1b[?1049h\x1b[?1002h\x1b[?1006h';
const PANES = Object.entries({
  'a plain shell': '',
  'a full-screen program with the mouse': FULL,
  'a tmux inside the session': '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h',
  'a program that follows every move': '\x1b[?1049h\x1b[?1003h\x1b[?1006h',
});
const PASTE_KEYS = { 'Ctrl+V': { ctrl: true }, 'Ctrl+Shift+V': { ctrl: true, shift: true } };
const drops = new Set();

/** Fresh clipboard and desktop shell for the next App. A button a failed test still holds is let go before its page closes. */
function reset(t) {
  t.after(() => { if (mouse.held) mouse.release([0, 0]); });
  clip.hold({ text: MARK });
  cover = null;
  page.elements.length = 0;
  setNativeEngineForTests({
    platform: 'windows', wsl: { checkEnvironment: async () => ({ wsl_installed: false, ubuntu_installed: false }) },
    clipboard: { readFiles: () => clip.readFiles(), readText: async () => clip.text, readImage: async () => null },
    window: { onFileDrop(listener) { drops.add(listener); return () => drops.delete(listener); } },
  });
}
/** What a test does with an open App, and what it sees. */
function using(app) {
  const uploads = [];
  app.manager.nativeInvoke = async (name, args) => { uploads.push(args); return '/srv/uploads/picture.png'; };
  const wireOf = (id) => app.wire(id.split('::')[0]), ref = (id) => id.split('::')[1];
  const acknowledge = () => {
    for (const wire of new Set(app.manager.devices.map((d) => app.wire(d.id)))) {
      if (wire?.readyState !== 1) continue;
      wire.answered ??= new Set();
      for (const { req_id } of wire.of('input')) if (!wire.answered.has(req_id)) { wire.answered.add(req_id); wire.receive('input_ack', { req_id, ok: true }); }
    }
  };
  return Object.assign(app, {
    uploads,
    async show(id, text) { wireOf(id).snapshot(ref(id), text); await page.settle(); },
    async print(id, text) { wireOf(id).binary(ref(id), text); await page.settle(); },
    /** Everything the session got, in order: text, <key>, <enter> or raw bytes. */
    got: (id) => wireOf(id).of('input').filter((p) => p.ref === ref(id))
      .map((p) => (p.bytes !== undefined ? atob(p.bytes) : p.keys ? `<${p.keys}>` : p.text || '<enter>')),
    previews: (id) => wireOf(id).of('attach_preview').filter((p) => p.ref === ref(id)).map((p) => p.path),
    /** Every notice shown so far, a repeated one counted again. */
    notices: () => [...new Map(page.elements.filter((e) => e.type === Toast && e.props.message).map((e) => [e.props.stamp, e.props.message])).values()],
    hint: (id) => app.host(id).querySelector('.terminalpane-hint')?.textContent ?? null,
    /** Window coordinates of a cell: one pixel past its left edge, or dx. */
    at(id, col, row, dx = 1) {
      const { term } = app.terminal(id), r = app.host(id).querySelector('.xterm-screen').getBoundingClientRect();
      return [r.left + col * (r.width / term.cols) + dx, r.top + (row + 0.5) * (r.height / term.rows)];
    },
    /** Gives a pane the keyboard. */
    type: (id) => app.host(id).querySelector('.xterm-helper-textarea').focus(),
    /** Typed input is sent, the hosts answer, the page is drawn. */
    async rest() { for (const ms of [36, 5]) { await page.sleep(ms); acknowledge(); await page.settle(); } },
    async drag(id, from, to, held = {}) { mouse.press(app.at(id, ...from), held); mouse.move(app.at(id, ...to), held); mouse.release(app.at(id, ...to), held); await app.rest(); },
    async click(id, cell, held = {}) { mouse.press(app.at(id, ...cell), held); mouse.release(app.at(id, ...cell), held); await app.rest(); },
    async paste(name) { key('v', PASTE_KEYS[name]); await app.rest(); },
    async drop(paths, [x, y]) { for (const listener of [...drops]) listener({ paths, x, y }); await app.rest(); },
  });
}
async function open(t, { root = leaf(A), tabs = [tab('one', root)], hosts = { A: [session('%1'), session('%2')] }, stage, screen = '' } = {}) {
  reset(t);
  const app = using(await openApp(t, { hosts, tabs, stage }));
  const panes = tabs.flatMap((x) => w.getLeaves(x.root));
  for (const id of panes) await app.show(id, screen + TEXT);
  app.type(panes[0]);
  return app;
}
/** The App with one pane on a device of any id and address. */
async function openAt(t, device) {
  reset(t);
  const id = uid(device.id, '%1'), sockets = [];
  globalThis.WebSocket = class extends MemoryWire { constructor(url) { super(url); sockets.push(this); } };
  localStorage.setItem(KEYS.checkedDevices, JSON.stringify([device.id]));
  localStorage.setItem(w.MULTI_WORKSPACE_STORAGE_KEY, w.serializeWorkspace(w.createMultiWorkspace({ tabs: [tab('one', leaf(id))], activeTabId: 'tab-one' })));
  let manager;
  const { connectAll } = DeviceManager.prototype;
  const mocked = t.mock.method(DeviceManager.prototype, 'connectAll', function (...a) { manager = this; return connectAll.apply(this, a); });
  const view = page.show(createElement(App, { seedDevices: [{ name: 'host', token: 'synthetic-test-pairing', ...device }] }));
  t.after(async () => { view.close(); manager?.disconnectAll(); mocked.mock.restore(); await page.sleep(5); });
  const wire = await until(() => sockets.at(-1), 'the device is dialled');
  wire.open(); wire.accept(); wire.full(listing([session('%1')]));
  wire.receive('presence_update', { ref: '%1', has_mobile: false, mobile_count: 0, desktop_count: 1 });
  await page.sleep(130);
  await page.settle();
  const app = using({ ...view, id, manager, wire: () => sockets.at(-1), tree: view.box, host: (x) => view.box.querySelector(`[data-pane-uid="${x}"]`) });
  await app.show(id, TEXT);
  app.type(id);
  return app;
}

/* ——— selecting with the mouse ——— */
for (const [what, screen] of PANES) test(`${what}: dragging over text copies it on release, once, and the session gets nothing`, async (t) => {
  const app = await open(t, { screen });
  mouse.press(app.at(A, 0, 0));
  mouse.move(app.at(A, 4, 0));
  mouse.move(app.at(A, 6, 1));
  await app.rest();
  assert.deepEqual({ copied: clip.writes, sent: app.got(A) }, { copied: [], sent: [] }, 'while the button is held');
  mouse.release(app.at(A, 6, 1));
  await app.rest();
  assert.deepEqual({ copied: clip.writes, sent: app.got(A) }, { copied: ['first line here\nsecond'], sent: [] }, 'after the release');
  await app.paste('Ctrl+V');
  assert.deepEqual(app.got(A), ['first line here\nsecond'], 'and it can be pasted at once');
});

test('letting go outside the pane or the window still copies what was selected', async (t) => {
  for (const [where, point] of Object.entries({
    'over the sidebar': (app) => [100, app.at(A, 0, 1)[1]],
    'over the other pane': (app) => app.at(B, 3, 0),
    'left of the window': (app) => [-40, app.at(A, 0, 1)[1]],
  })) for (const [what, screen] of PANES.slice(0, 2)) await t.test(`${where}, ${what}`, async (t) => {
    const app = await open(t, { root: split('x', leaf(A), leaf(B)), screen });
    mouse.press(app.at(A, 0, 0));
    mouse.move(app.at(A, 9, 0));
    mouse.move(point(app));
    mouse.release(point(app));
    await app.rest();
    assert.deepEqual(clip.writes.map((text) => text.trimEnd()), ['first line here']);
    assert.deepEqual([app.got(A), app.got(B)], [[], []]);
  });
});

const numbered = (name, from, to) => Array.from({ length: to - from }, (_, i) => `${name} ${String(from + i).padStart(2, '0')}`);
test('output that scrolls the text during a drag does not lose the selection', async (t) => {
  for (const [what, count, expected] of [
    ['the start moves up with its text', 3, () => numbered('row', 10, 16)],
    ['a start that has scrolled away counts from the oldest line left', 100, (rows) => numbered('new', 100 - rows, 113 - rows)],
  ]) await t.test(what, async (t) => {
    const app = await open(t), { rows } = app.terminal(A).term;
    await app.show(A, numbered('row', 0, rows).join('\r\n'));
    mouse.press(app.at(A, 0, 10));
    mouse.move(app.at(A, 6, 12));
    await app.print(A, numbered('new', 0, count).map((line) => `\r\n${line}`).join(''));
    mouse.move(app.at(A, 6, 12, 2));
    mouse.release(app.at(A, 6, 12, 2));
    await app.rest();
    assert.deepEqual(clip.writes, [expected(rows).join('\n')]);
    await app.print(A, '\r\nlater\r\nlater still');
    await app.rest();
    assert.equal(clip.writes.length, 1, 'output after the release does not copy again');
  });
});
test('a program that redraws during a drag: the copy is what the cells show on release', async (t) => {
  const app = await open(t, { screen: FULL });
  mouse.press(app.at(A, 0, 0));
  mouse.move(app.at(A, 3, 1));
  for (const n of [1, 2, 3]) await app.print(A, `\x1b[Hframe ${n} line one\x1b[K\r\nframe ${n} line two\x1b[K`);
  mouse.move(app.at(A, 7, 1));
  mouse.release(app.at(A, 7, 1));
  await app.rest();
  assert.deepEqual({ copied: clip.writes, sent: app.got(A) }, { copied: ['frame 3 line one\nframe 3'], sent: [] });
});

test('a press that moves at most 4 px is a click and copies nothing; 5 px select', async (t) => {
  for (const [what, screen] of PANES.slice(0, 2)) await t.test(what, async (t) => {
    const app = await open(t, { screen });
    mouse.press(app.at(A, 0, 0, 2));
    mouse.move(app.at(A, 0, 0, 6));
    mouse.release(app.at(A, 0, 0, 6));
    await app.rest();
    assert.deepEqual(clip.writes, [], '4 px, over the middle of a cell');
    key('c', { ctrl: true });
    await app.rest();
    assert.deepEqual([clip.writes, app.got(A).at(-1)], [[], '<ctrl_c>'], 'and nothing is selected');
    mouse.press(app.at(A, 0, 0, 1));
    mouse.move(app.at(A, 0, 0, 6));
    mouse.release(app.at(A, 0, 0, 6));
    await app.rest();
    assert.deepEqual(clip.writes, ['f'], '5 px');
  });
});
test('dragging over blank cells, or out and back, leaves the clipboard alone', async (t) => {
  for (const [what, screen] of PANES.slice(0, 2)) await t.test(what, async (t) => {
    const app = await open(t, { screen });
    await app.drag(A, [2, 10], [12, 13]);
    mouse.press(app.at(A, 3, 0));
    mouse.move(app.at(A, 9, 0));
    mouse.move(app.at(A, 3, 0));
    mouse.release(app.at(A, 3, 0));
    await app.rest();
    assert.deepEqual({ clipboard: clip.text, writes: clip.writes, sent: app.got(A) }, { clipboard: MARK, writes: [], sent: [] });
    await app.drag(A, [0, 0], [5, 0]);
    assert.deepEqual(clip.writes, ['first'], 'a drag over text does copy');
  });
});

test('without mouse tracking, a double click copies the word, a triple click the line, Shift+click the longer selection', async (t) => {
  const app = await open(t);
  const presses = async (cell, times) => { for (let count = 1; count <= times; count++) await app.click(A, cell, { count }); };
  await presses([8, 1], 2);
  assert.deepEqual(clip.writes, ['line'], 'the word');
  clip.hold({ text: MARK });
  await presses([8, 1], 3);
  assert.equal(clip.text, 'second line here', 'the line');
  await app.drag(A, [0, 0], [5, 0]);
  clip.hold({ text: MARK });
  await app.click(A, [6, 1], { shiftKey: true });
  assert.deepEqual(clip.writes, ['first line here\nsecond'], 'up to the Shift+click');
  assert.deepEqual(app.got(A), []);
});

test('a selection outlives the release: Ctrl+C copies it again; a click drops it and Ctrl+C interrupts', async (t) => {
  for (const [what, screen, click] of [[...PANES[0], []], [...PANES[1], ['\x1b[<0;3;2M\x1b[<0;3;2m']]]) await t.test(what, async (t) => {
    const app = await open(t, { screen });
    await app.drag(A, [0, 0], [6, 1]);
    clip.hold({ text: MARK });
    key('c', { ctrl: true });
    await app.rest();
    assert.deepEqual({ copied: clip.writes, sent: app.got(A) }, { copied: ['first line here\nsecond'], sent: [] });
    clip.hold({ text: MARK });
    await app.click(A, [2, 1]);
    key('c', { ctrl: true, shift: true });
    await app.rest();
    key('c', { ctrl: true });
    await app.rest();
    assert.deepEqual({ clipboard: clip.text, writes: clip.writes }, { clipboard: MARK, writes: [] });
    assert.deepEqual(app.got(A).join(''), [...click, '<ctrl_c>'].join(''));
  });
});

test('selecting in the other pane makes it the current one', async (t) => {
  const app = await open(t, { root: split('x', leaf(A), leaf(B)), screen: FULL });
  await app.drag(B, [0, 0], [6, 1]);
  key('x');
  await app.rest();
  assert.deepEqual({ copied: clip.writes, first: app.got(A), other: app.got(B) }, { copied: ['first line here\nsecond'], first: [], other: ['x'] });
  assert.equal(app.stage().activeUid, B);
});
test('a copy the system refuses is said in the pane and keeps the selection', async (t) => {
  for (const [what, screen] of PANES.slice(0, 2)) await t.test(what, async (t) => {
    const app = await open(t, { screen });
    clip.refuse = true;
    await app.drag(A, [0, 0], [6, 1]);
    assert.deepEqual([clip.text, app.hint(A) ?? app.notices().at(-1)], [MARK, '复制失败，请重试']);
    clip.refuse = false;
    key('c', { ctrl: true });
    await app.rest();
    assert.deepEqual({ copied: clip.writes, sent: app.got(A) }, { copied: ['first line here\nsecond'], sent: [] });
  });
});

/* ——— what a program that follows the mouse gets ——— */
test('Alt+drag goes to the program at once, byte for byte a plain left drag, and selects nothing', async (t) => {
  for (const [what, mode, reports] of [
    ['SGR reports', '\x1b[?1006h', ['\x1b[<0;3;1M', '\x1b[<32;6;1M', '\x1b[<32;9;2M', '\x1b[<0;9;2m']],
    ['X10 reports', '', ['\x1b[M #!', '\x1b[M@&!', '\x1b[M@)"', '\x1b[M#)"']],
  ]) await t.test(what, async (t) => {
    const app = await open(t, { screen: `\x1b[?1049h\x1b[?1002h${mode}` });
    const alt = { altKey: true };
    mouse.press(app.at(A, 2, 0), alt);
    await app.rest();
    assert.deepEqual(app.got(A), reports.slice(0, 1), 'the press does not wait for the release');
    mouse.move(app.at(A, 5, 0), alt);
    mouse.move(app.at(A, 8, 1), alt);
    mouse.release(app.at(A, 8, 1), alt);
    await app.rest();
    assert.equal(app.got(A).join(''), reports.join(''));
    assert.deepEqual([clip.writes, app.terminal(A).term.hasSelection()], [[], false]);
  });
});
test('Alt counts only at the press: letting go or pressing it later changes nothing', async (t) => {
  const app = await open(t, { screen: FULL });
  mouse.press(app.at(A, 2, 0), { altKey: true });
  mouse.move(app.at(A, 5, 0));
  mouse.move(app.at(A, 8, 1));
  mouse.release(app.at(A, 8, 1));
  await app.rest();
  assert.equal(app.got(A).join(''), '\x1b[<0;3;1M\x1b[<32;6;1M\x1b[<32;9;2M\x1b[<0;9;2m', 'still the program\'s');
  assert.deepEqual(clip.writes, []);
  const before = app.got(A).length;
  mouse.press(app.at(A, 0, 0));
  mouse.move(app.at(A, 3, 1), { altKey: true });
  mouse.move(app.at(A, 6, 1), { altKey: true });
  mouse.release(app.at(A, 6, 1), { altKey: true });
  await app.rest();
  assert.deepEqual({ copied: clip.writes, sent: app.got(A).slice(before) }, { copied: ['first line here\nsecond'], sent: [] }, 'still the user\'s');
});
test('a click reaches the program on release: one press and one release, both where it was pressed', async (t) => {
  for (const [what, mode, click] of [['SGR reports', '\x1b[?1006h', '\x1b[<0;121;2M\x1b[<0;121;2m'], ['X10 reports, far to the right', '', '\x1b[M \x99"\x1b[M#\x99"']]) await t.test(what, async (t) => {
    const app = await open(t, { screen: `\x1b[?1049h\x1b[?1002h${mode}`, stage: { width: 1000, height: 600 } });
    mouse.press(app.at(A, 120, 1, 6));
    await app.rest();
    assert.deepEqual(app.got(A), [], 'nothing while the button is held');
    mouse.move(app.at(A, 120, 1, 9));
    mouse.release(app.at(A, 120, 1, 10));
    await app.rest();
    assert.equal(app.got(A).join(''), click, 'the 4 px over the next cell do not count');
    for (const count of [1, 2]) await app.click(A, [120, 1], { count });
    assert.equal(app.got(A).join(''), click.repeat(3), 'a double click is two clicks');
    assert.deepEqual([clip.writes, app.terminal(A).term.hasSelection()], [[], false], 'and selects no word');
  });
});
test('Ctrl+click keeps its modifier; Shift+click and Shift+drag stay with the user', async (t) => {
  const app = await open(t, { screen: FULL });
  mouse.press(app.at(A, 2, 0), { ctrlKey: true });
  await app.rest();
  assert.deepEqual(app.got(A), [], 'nothing while the button is held');
  mouse.release(app.at(A, 2, 0), { ctrlKey: true });
  await app.rest();
  assert.equal(app.got(A).join(''), '\x1b[<16;3;1M\x1b[<16;3;1m');
  const before = app.got(A).length;
  await app.click(A, [2, 0], { shiftKey: true });
  await app.drag(A, [0, 0], [6, 1], { shiftKey: true });
  assert.deepEqual({ copied: clip.writes, sent: app.got(A).slice(before) }, { copied: ['first line here\nsecond'], sent: [] });
});
test('without mouse tracking, Alt+drag still selects a column and copies it', async (t) => {
  const app = await open(t);
  await app.drag(A, [0, 0], [5, 2], { altKey: true });
  assert.deepEqual({ copied: clip.writes, sent: app.got(A) }, { copied: ['first\nsecon\nthird'], sent: [] });
});

/* ——— pasting ——— */
const PICTURE = () => new File([Uint8Array.from(PNG)], 'image.png', { type: 'image/png' });
for (const name of Object.keys(PASTE_KEYS)) {
  test(`${name} pastes copied files as one line of paths, in order, without Enter or a notice`, async (t) => {
    const app = await open(t);
    clip.hold({ files: ['C:\\a b.txt', 'D:\\c.txt'], text: 'words', image: PICTURE() });
    await app.paste(name);
    assert.deepEqual({ sent: app.got(A), notices: app.notices(), uploads: app.uploads.length }, { sent: ["'/mnt/c/a b.txt' /mnt/d/c.txt"], notices: [], uploads: 0 });
  });
  test(`${name} refuses a whole batch with one unsafe path, says so once, and Enter still works`, async (t) => {
    for (const path of ['\\\\nas\\share\\a.txt', 'relative.txt', 'C:\\a\nb.txt']) await t.test(JSON.stringify(path), async (t) => {
      const app = await open(t);
      clip.hold({ files: ['C:\\fine.txt', path], text: 'words' });
      await app.paste(name);
      key('Enter');
      await app.rest();
      assert.deepEqual({ sent: app.got(A), notices: app.notices().length, uploads: app.uploads.length }, { sent: ['<enter>'], notices: 1, uploads: 0 });
      if (name === 'Ctrl+Shift+V') assert.deepEqual(app.notices(), ['读取剪贴板文本失败']);
    });
  });
}
test('Ctrl+Shift+V delivers text exactly once, and says once when there is none', async (t) => {
  const app = await open(t);
  clip.hold({ text: 'one\ntwo' });
  await app.paste('Ctrl+Shift+V');
  assert.deepEqual([app.got(A), app.notices()], [['one\ntwo'], []]);
  clip.hold();
  await app.paste('Ctrl+Shift+V');
  assert.deepEqual([app.got(A).length, app.notices()], [1, ['剪贴板中没有文本']]);
});
test('Ctrl+V without a file list still takes text first, then a screenshot, and says when there is neither', async (t) => {
  const app = await open(t);
  clip.hold({ text: '  two\nlines ', image: PICTURE() });
  await app.paste('Ctrl+V');
  assert.deepEqual([app.got(A), app.uploads.length], [['  two\nlines '], 0]);
  clip.hold({ image: PICTURE() });
  clip.reader = async () => { throw new Error('clipboard_unavailable'); };
  await app.paste('Ctrl+V');
  assert.deepEqual([app.got(A).length, app.uploads.length, app.previews(A), app.notices()], [1, 1, ['/srv/uploads/picture.png'], []]);
  clip.hold();
  await app.paste('Ctrl+V');
  assert.deepEqual([app.got(A).length, app.notices()], [1, ['剪贴板为空或内容无法粘贴']]);
});
test('a remote session: a single copied picture is uploaded by Ctrl+V only; more files, or Ctrl+Shift+V, give paths', async (t) => {
  for (const [what, name, files, expected] of [
    ['one picture, Ctrl+V', 'Ctrl+V', ['C:\\shot.png'], { sent: [], uploads: 1, previews: ['/srv/uploads/picture.png'], notices: [] }],
    ['one picture, Ctrl+Shift+V', 'Ctrl+Shift+V', ['C:\\shot.png'], { sent: ['/mnt/c/shot.png'], uploads: 0, previews: [], notices: [] }],
    ['two pictures, Ctrl+V', 'Ctrl+V', ['C:\\shot.png', 'C:\\b.jpg'], { sent: ['/mnt/c/shot.png /mnt/c/b.jpg'], uploads: 0, previews: [], notices: [] }],
  ]) await t.test(what, async (t) => {
    const app = await open(t);
    clip.hold({ files });
    await app.paste(name);
    assert.deepEqual({ sent: app.got(A), uploads: app.uploads.length, previews: app.previews(A), notices: app.notices() }, expected);
  });
});
test('a copied picture gives its own path in a session on this computer; anything not known to be local is remote', async (t) => {
  for (const [id, url, local] of [
    ['local', 'ws://127.0.0.1:9900/ws', true], ['local', 'ws://127.0.0.1:9901/ws', false],
    ['pc', 'ws://localhost:9900/ws', true], ['pc', 'ws://127.0.0.1:9900/ws', true], ['pc', 'ws://[::1]:9900/ws', true],
    ['pc', 'ws://127.0.0.1:9901/ws', false], ['pc', 'ws://pc.qa.invalid:9900/ws', false],
  ]) await t.test(`${id} at ${url}`, async (t) => {
    const app = await openAt(t, { id, url });
    clip.hold({ files: ['C:\\shot.png'] });
    await app.paste('Ctrl+V');
    assert.deepEqual({ sent: app.got(app.id), uploads: app.uploads.length }, local ? { sent: ['/mnt/c/shot.png'], uploads: 0 } : { sent: [], uploads: 1 });
  });
});
test('the file list is asked for at the key press; pastes keep their order and Enter waits for them', async (t) => {
  const app = await open(t), first = Promise.withResolvers();
  clip.hold({ files: ['C:\\one.txt'] });
  clip.reader = () => first.promise;
  key('v', { ctrl: true });
  Object.assign(clip, { files: ['C:\\two.txt'], reader: null });
  key('v', { ctrl: true });
  key('Enter');
  Object.assign(clip, { files: null, text: 'copied later' });
  await app.rest();
  assert.deepEqual([clip.asked >= 2, app.got(A)], [true, []], 'both lists asked for, nothing sent yet');
  first.resolve(['C:\\one.txt']);
  await app.rest();
  assert.deepEqual(app.got(A), ['/mnt/c/one.txt', '/mnt/c/two.txt', '<enter>']);
});
test('a paste still waiting for its files holds up no other pane and is dropped with its own', async (t) => {
  const app = await open(t, { root: split('x', leaf(A), leaf(B)) }), slow = Promise.withResolvers();
  await app.click(A, [1, 0]);
  clip.hold({ files: ['C:\\one.txt'] });
  clip.reader = () => slow.promise;
  key('v', { ctrl: true });
  await app.click(B, [1, 0]);
  Object.assign(clip, { files: ['C:\\two.txt'], reader: null });
  await app.paste('Ctrl+V');
  assert.deepEqual([app.got(A), app.got(B)], [[], ['/mnt/c/two.txt']]);
  app.stage().onClosePane(A);
  await app.rest();
  slow.resolve(['C:\\one.txt']);
  await app.rest();
  assert.deepEqual([app.got(A), app.got(B)], [[], ['/mnt/c/two.txt']]);
});

/* ——— dropping files from the file manager ——— */
const side = () => split('x', leaf(A), leaf(B));
test('files dropped on a pane arrive there as pasted paths, and that pane takes the keyboard', async (t) => {
  const app = await open(t, { root: side() }), files = ['C:\\a b.txt', 'D:\\shot.png'];
  await app.click(A, [1, 0]);
  const layout = JSON.stringify(app.stage().root);
  await app.drop(files, app.at(B, 5, 1));
  assert.deepEqual([app.got(A), app.got(B)], [[], ["'/mnt/c/a b.txt' /mnt/d/shot.png"]]);
  key('x');
  await app.rest();
  assert.deepEqual([app.got(A), app.got(B).slice(1), app.stage().activeUid], [[], ['x'], B], 'typing goes to the pane under the pointer');
  assert.deepEqual([JSON.stringify(app.stage().root), app.uploads.length, app.notices()], [layout, 0, []]);
  clip.hold({ files });
  await app.paste('Ctrl+V');
  assert.equal(app.got(B).at(-1), app.got(B)[0], 'the same text as pasting them');
});
test('a single picture dropped on a remote session is a path too, never an upload', async (t) => {
  const app = await open(t);
  await app.drop(['C:\\shot.png'], app.at(A, 5, 1));
  assert.deepEqual([app.got(A), app.uploads.length, app.previews(A)], [['/mnt/c/shot.png'], 0, []]);
});
test('files dropped anywhere but on a terminal go nowhere', async (t) => {
  const app = await open(t, { root: side() }), pane = app.at(B, 5, 1), layout = JSON.stringify(app.stage().root);
  await app.drop(['C:\\a.txt'], pane);
  assert.deepEqual([app.got(A), app.got(B)], [[], ['/mnt/c/a.txt']], 'on a terminal they do arrive');
  await app.drop(['C:\\b.txt'], [100, 300]);
  await app.drop(['C:\\b.txt'], [600, 10]);
  await app.drop([], pane);
  app.side().onOpenSettings();
  await app.rest();
  cover = app.tree.querySelector('[role="dialog"]') ?? document.querySelector('[role="dialog"]');
  assert.ok(cover, 'the settings are open');
  await app.drop(['C:\\b.txt'], pane);
  assert.deepEqual([app.got(A), app.got(B)], [[], ['/mnt/c/a.txt']], 'sidebar, tab bar, no files, a dialog');
  assert.equal(JSON.stringify(app.stage().root), layout);
});
test('a drop reaches the tab on screen, not one behind it', async (t) => {
  const app = await open(t, { tabs: [tab('one', leaf(A)), tab('two', leaf(B))] });
  await app.drop(['C:\\a.txt'], app.at(A, 5, 1));
  assert.deepEqual([app.got(A), app.got(B)], [['/mnt/c/a.txt'], []]);
});
test('a drop on a session that is offline goes nowhere, not even to another pane', async (t) => {
  const C = uid('B', '%1');
  const app = await open(t, { root: split('x', leaf(A), leaf(C)), hosts: { A: [session('%1')], B: [session('%1')] } });
  const [onA, onB] = [app.at(A, 5, 1), app.at(C, 5, 1)], gone = app.wire('A');
  gone.drop();
  await app.rest();
  await app.drop(['C:\\a.txt'], onA);
  await app.drop(['C:\\b.txt'], onB);
  assert.deepEqual([gone.of('input'), app.got(A), app.got(C)], [[], [], ['/mnt/c/b.txt']]);
});
test('one unsafe path refuses the whole drop, with one notice', async (t) => {
  const app = await open(t);
  await app.drop(['C:\\fine.txt', '\\\\nas\\share\\a.txt'], app.at(A, 5, 1));
  assert.deepEqual([app.got(A), app.notices().length], [[], 1]);
});
test('the page listens for dropped files until it closes', async (t) => {
  const app = await open(t);
  assert.notEqual(drops.size, 0);
  app.close();
  await page.sleep(20);
  assert.equal(drops.size, 0);
});

/* ——— inside the desktop shell ——— */
/** The shell's side: its events and the display's scale. */
function shell(t, scale = 1) {
  const callbacks = new Map(), listening = new Map();
  let ids = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback(fn) { callbacks.set(++ids, fn); return ids; }, unregisterCallback: (id) => callbacks.delete(id),
    async invoke(name, args) {
      if (name === 'plugin:event|listen') { listening.set(++ids, args); return ids; }
      if (name === 'plugin:event|unlisten') listening.delete(args.eventId);
      return name === 'plugin:window|scale_factor' ? scale : null;
    },
  };
  globalThis.devicePixelRatio = scale;
  t.after(async () => {
    await page.sleep(20); // the page takes its listeners down first
    delete window.__TAURI_INTERNALS__;
    globalThis.devicePixelRatio = 1;
  });
  return { emit(event, payload) { for (const [id, x] of [...listening]) if (x.event === event) callbacks.get(x.handler)?.({ event, id, payload }); } };
}
test('the shell reports a drop in page pixels, only the drop itself, and nothing once cancelled', async (t) => {
  const { emit } = shell(t, 1.5), seen = [];
  setNativeEngineForTests(null);
  const paths = ['C:\\a b.txt', 'D:\\c.txt'], position = { x: 300, y: 150 };
  const cancel = nativeCapabilities.window.onFileDrop((drop) => seen.push(drop));
  const early = nativeCapabilities.window.onFileDrop(() => seen.push('cancelled before the shell answered'));
  early();
  await page.sleep(30);
  emit('tauri://drag-enter', { paths, position });
  emit('tauri://drag-over', { position });
  emit('tauri://drag-leave', null);
  assert.deepEqual(seen, [], 'moving over the window is not a drop');
  emit('tauri://drag-drop', { paths, position });
  await page.sleep(10);
  assert.deepEqual(seen, [{ paths, x: 200, y: 100 }]);
  cancel();
  await page.sleep(10);
  emit('tauri://drag-drop', { paths, position });
  await page.sleep(10);
  assert.equal(seen.length, 1);
});
test('a pane showing its conversation takes no dropped files; the terminal beside it does', async (t) => {
  const talks = session('%2', { conversation: true, conversation_mode: 'rpc' });
  t.mock.method(MemoryWire.prototype, 'accept', function () { this.receive('auth_ack', { ok: true, agent_launchers: [], capabilities: ['conversation_v1'] }); });
  let app;
  t.after(() => app?.close());
  shell(t);
  app = await open(t, { root: side(), hosts: { A: [session('%1'), talks] } });
  app.wire('A').receive('conversation_ready', { ref: '%2', stream: 'stream-1', head_seq: 0, reset: true, history_truncated: false, running: false, server_time_ms: 1, mode: 'rpc' });
  const [terminal, conversation] = [app.at(A, 5, 1), app.at(B, 5, 1)];
  app.stage().onPaneMenu(new MouseEvent('contextmenu', { clientX: conversation[0], clientY: conversation[1] }), B);
  await app.rest();
  page.propsOf(ContextMenu).items.find((item) => item.key === 'conversation').onClick();
  await app.rest();
  assert.ok(!document.elementFromPoint(...conversation).closest('.terminalpane'), 'the conversation covers the terminal');
  await app.drop(['C:\\a.txt'], conversation);
  await app.drop(['C:\\b.txt'], terminal);
  assert.deepEqual([app.got(A), app.got(B)], [['/mnt/c/b.txt'], []]);
});
