// The production page on real React and real xterm, over a small in-memory DOM.
// Nothing here is a browser: geometry comes from the pixel sizes the page itself sets, and
// observers report only when a test says that layout happened. No OS input, no real host.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/utils';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ——— nodes ——— */
const px = (v) => (/^-?[\d.]+px$/.test(v ?? '') ? parseFloat(v) : null);
const tokens = (el) => (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);

class Target {
  #on = new Map();
  addEventListener(type, fn, options) {
    if (!fn) return;
    const list = this.#on.get(type) ?? this.#on.set(type, []).get(type);
    const capture = options === true || options?.capture === true;
    if (!list.some((x) => x.fn === fn && x.capture === capture)) list.push({ fn, capture, once: options?.once === true });
  }
  removeEventListener(type, fn, options) {
    const capture = options === true || options?.capture === true;
    this.#on.set(type, (this.#on.get(type) ?? []).filter((x) => x.fn !== fn || x.capture !== capture));
  }
  dispatchEvent(ev) {
    if (!Object.hasOwn(ev, 'target')) Object.defineProperty(ev, 'target', { value: this, configurable: true });
    const path = [];
    for (let n = this; n; n = n.parentNode ?? (n === document ? window : null)) path.push(n);
    const run = (node, capture) => {
      for (const x of node.listeners(ev.type)) {
        if (x.capture !== capture) continue;
        if (x.once) node.removeEventListener(ev.type, x.fn, capture);
        (x.fn.handleEvent ?? x.fn).call(x.fn.handleEvent ? x.fn : node, ev);
      }
    };
    for (const n of [...path].reverse()) run(n, true);
    for (const n of ev.bubbles ? path : [this]) run(n, false);
    return !ev.defaultPrevented;
  }
  listeners(type) { return [...(this.#on.get(type) ?? [])]; }
}

class Node extends Target {
  parentNode = null;
  childNodes = [];
  constructor(type, name) { super(); this.nodeType = type; this.nodeName = name; }
  get ownerDocument() { return this === document ? null : document; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  get previousSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) - 1] ?? null; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get isConnected() { return this === document || (this.parentNode?.isConnected ?? false); }
  getRootNode() { return this.parentNode?.getRootNode() ?? this; }
  contains(n) { for (; n; n = n.parentNode) if (n === this) return true; return false; }
  insertBefore(n, ref) {
    if (n.nodeType === 11) { for (const c of [...n.childNodes]) this.insertBefore(c, ref); return n; }
    n.parentNode?.removeChild(n);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, n);
    n.parentNode = this;
    return n;
  }
  appendChild(n) { return this.insertBefore(n, null); }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i < 0) throw new Error('removeChild: not a child');
    this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  append(...all) { for (const n of all) this.appendChild(typeof n === 'string' ? document.createTextNode(n) : n); }
  prepend(...all) { for (const n of all.reverse()) this.insertBefore(n, this.firstChild); }
  replaceChildren(...all) { for (const n of [...this.childNodes]) this.removeChild(n); this.append(...all); }
  remove() { this.parentNode?.removeChild(this); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) {
    if (this.nodeName === 'STYLE') stats.styleSheets.push(String(v));
    this.replaceChildren(...(v ? [String(v)] : []));
  }
}
class Text extends Node {
  constructor(v) { super(3, '#text'); this.nodeValue = String(v); }
  get data() { return this.nodeValue; }
  set data(v) { this.nodeValue = String(v); }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v); }
}
const styleOf = () => Object.defineProperties({}, {
  setProperty: { value(k, v) { this[k.replace(/-(\w)/g, (_, c) => (k.startsWith('--') ? `-${c}` : c.toUpperCase()))] = v; } },
  removeProperty: { value(k) { delete this[k]; } },
  getPropertyValue: { value(k) { return this[k] ?? ''; } },
});
class Element extends Node {
  #attrs = new Map();
  style = styleOf();
  dataset = {};
  scrollTop = 0;
  scrollLeft = 0;
  constructor(name, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, ns.endsWith('xhtml') ? name.toUpperCase() : name);
    this.namespaceURI = ns;
    this.localName = name.toLowerCase();
    const self = this;
    this.classList = {
      contains: (c) => tokens(self).includes(c),
      add: (...c) => { self.className = [...new Set([...tokens(self), ...c])].join(' '); },
      remove: (...c) => { self.className = tokens(self).filter((x) => !c.includes(x)).join(' '); },
      toggle: (c, on = !tokens(self).includes(c)) => { self.classList[on ? 'add' : 'remove'](c); return on; },
    };
  }
  get tagName() { return this.nodeName; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(v) { this.setAttribute('class', v); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(v) { this.setAttribute('id', v); }
  get attributes() { return [...this.#attrs].map(([name, value]) => ({ name, value })); }
  getAttribute(k) { return this.#attrs.get(k) ?? null; }
  setAttribute(k, v) { this.#attrs.set(k, String(v)); }
  removeAttribute(k) { this.#attrs.delete(k); }
  hasAttribute(k) { return this.#attrs.has(k); }
  set innerHTML(v) { this.replaceChildren(...(v ? [String(v)] : [])); }
  get innerHTML() { return this.textContent; }
  /** One compound selector: tag, .class, [attribute] and [attribute="value"]; a comma lists alternatives. */
  matches(selector) {
    return selector.split(',').some((one) => {
      const parts = one.trim().match(/^[a-z][\w-]*|\.[\w-]+|\[[^\]]+\]/gi) ?? [];
      return parts.join('') === one.trim() && parts.length > 0 && parts.every((p) => {
        if (p[0] === '.') return this.classList.contains(p.slice(1));
        if (p[0] !== '[') return this.localName === p.toLowerCase();
        const [, k, v] = p.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/) ?? [];
        return k !== undefined && this.hasAttribute(k) && (v === undefined || this.getAttribute(k) === v);
      });
    });
  }
  closest(s) { for (let n = this; n?.nodeType === 1; n = n.parentNode) if (n.matches(s)) return n; return null; }
  querySelectorAll(s) { return this.children.flatMap((c) => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
  getElementsByTagName(s) { return this.querySelectorAll(s); }
  #size(side) {
    if (this.classList.contains('terminal-stage')) return stage[side];
    return px(this.style[side]) ?? (this.parentNode?.nodeType === 1 ? this.parentNode.#size(side) : window[side === 'width' ? 'innerWidth' : 'innerHeight']);
  }
  get clientWidth() { if (this.classList.contains('terminalpane-host')) stats.hostReads.push(this); return Math.round(this.#size('width')); }
  get clientHeight() { return Math.round(this.#size('height')); }
  get offsetWidth() { return this.nodeName === 'SPAN' ? this.textContent.length * 8 : Math.round(this.#size('width')); }
  get offsetHeight() { return Math.round(this.#size('height')); }
  get scrollWidth() { return this.offsetWidth; }
  get scrollHeight() { return this.offsetHeight; }
  getBoundingClientRect() {
    const [width, height] = [this.#size('width'), this.#size('height')];
    const [left, top] = [px(this.style.left) ?? 0, px(this.style.top) ?? 0];
    return { left, top, x: left, y: top, width, height, right: left + width, bottom: top + height };
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
  getAnimations() { return []; }
  getContext(kind) { return kind === '2d' ? canvas2d() : null; }
  focus() { document.activeElement = this; this.dispatchEvent(new Event('focus')); }
  blur() { if (document.activeElement === this) document.activeElement = document.body; this.dispatchEvent(new Event('blur')); }
  select() {} click() {} scrollIntoView() {} setSelectionRange() {} setPointerCapture() {} releasePointerCapture() {}
}
/**
 * Every character is 8 px wide at size 13. Reading the font's own height is what a row-height
 * measurement does; xterm's own cell measurement ('W') is not one.
 */
const canvas2d = () => ({
  font: '13px x', fillStyle: '#000000', fillRect() {}, clearRect() {}, getImageData: () => ({ data: [0, 0, 0, 255] }),
  createLinearGradient: () => ({ addColorStop() {} }),
  measureText(text) {
    const size = parseFloat(this.font.match(/([\d.]+)px/)?.[1] ?? '13');
    return {
      width: text.length * size * (8 / 13), actualBoundingBoxAscent: size * 0.7, actualBoundingBoxDescent: size * 0.2,
      get fontBoundingBoxAscent() { if (text !== 'W') stats.rowMeasures += 1; return size * 0.9; }, fontBoundingBoxDescent: size * 0.25,
    };
  },
});

/* ——— the page ——— */
/** What the page did, counted at the DOM. */
export const stats = { styleSheets: [], rowMeasures: 0, hostReads: [] };
/** xterm's sheet of colours and text styles, as against the few lines that only hold the grid's size. */
export const themeSheets = () => stats.styleSheets.filter((css) => css.includes('.xterm-fg-')).length;
export const stage = { width: 900, height: 600 };
const storage = new Map();
const storageWrites = [];
export const saved = {
  writes: storageWrites, get: (k) => storage.get(k) ?? null,
  /** Set to a function (key) => boolean to refuse writes, as a full quota does. */
  refuse: null,
};
const document = globalThis.document = Object.assign(new Node(9, '#document'), {
  hidden: false, visibilityState: 'visible', readyState: 'complete', hasFocus: () => true, elementFromPoint: () => null,
  createElement: (n) => new Element(n), createElementNS: (ns, n) => new Element(n, ns), createTextNode: (v) => new Text(v),
  createDocumentFragment: () => new Node(11, '#document-fragment'), createComment: (v) => Object.assign(new Node(8, '#comment'), { nodeValue: v }),
  createRange: () => ({ setStart() {}, setEnd() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) }),
  execCommand: () => false, getSelection: () => null,
});
const window = globalThis.window = globalThis;
for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent', 'listeners']) {
  const target = window.__perfTarget ??= new Target();
  Object.defineProperty(window, name, { configurable: true, writable: true, value: (...a) => target[name](...a) });
}
const fontTarget = new Target();
Object.assign(document, {
  defaultView: window,
  documentElement: new Element('html'), head: new Element('head'), body: new Element('body'),
  querySelector: (s) => document.documentElement.querySelector(s), querySelectorAll: (s) => document.documentElement.querySelectorAll(s),
  getElementById: (id) => document.documentElement.querySelector(`[id="${id}"]`),
  fonts: Object.assign(fontTarget, { status: 'loaded', check: () => true, load: async () => [], add() {} }),
});
document.appendChild(document.documentElement);
document.documentElement.append(document.head, document.body);
document.activeElement = document.body;

const observers = { size: new Set(), seen: new Set() };
const own = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
for (const [k, v] of Object.entries({
  innerWidth: 1280, innerHeight: 800, outerWidth: 1280, outerHeight: 800, devicePixelRatio: 1, screen: { availWidth: 1920, availHeight: 1080 },
  Node, Element, HTMLElement: Element, HTMLIFrameElement: class {}, SVGElement: Element, FontFace: undefined,
  matchMedia: (media) => Object.assign(new Target(), { media, matches: false, addListener() {}, removeListener() {} }),
  getComputedStyle: (el) => el.style, getSelection: () => null,
  requestAnimationFrame: (fn) => setTimeout(() => fn(performance.now()), 1), cancelAnimationFrame: (id) => clearTimeout(id),
  MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
  OffscreenCanvas: class { getContext() { return canvas2d(); } },
  localStorage: {
    getItem: (k) => storage.get(k) ?? null, removeItem: (k) => storage.delete(k),
    setItem(k, value) { if (saved.refuse?.(k)) throw new Error('QuotaExceededError'); storageWrites.push(k); storage.set(k, String(value)); },
  },
  ResizeObserver: class {
    sizes = new Map();
    constructor(cb) { this.cb = cb; observers.size.add(this); }
    observe(el) { this.sizes.set(el, null); }
    unobserve(el) { this.sizes.delete(el); }
    disconnect() { this.sizes.clear(); observers.size.delete(this); }
  },
  IntersectionObserver: class {
    targets = new Set();
    constructor(cb) { this.cb = cb; observers.seen.add(this); }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); observers.seen.delete(this); }
  },
})) own(k, v);

/** The browser finished a layout: sizes that changed are reported once to whoever watches them. */
export function laidOut() {
  for (const o of [...observers.size]) {
    const changed = [...o.sizes].filter(([el, was]) => {
      if (!el.isConnected) return false;
      const { width, height } = el.getBoundingClientRect();
      o.sizes.set(el, `${width}x${height}`);
      return was !== `${width}x${height}`;
    });
    if (changed.length) o.cb(changed.map(([target]) => ({ target, contentRect: target.getBoundingClientRect() })), o);
  }
}
/** As WebView2 does on Windows: an element with visibility:hidden still counts as on screen. */
export function reportOnScreen() {
  for (const o of [...observers.seen]) {
    const entries = [...o.targets].filter((el) => el.isConnected).map((target) => ({ target, isIntersecting: true, intersectionRatio: 1 }));
    if (entries.length) o.cb(entries, o);
  }
}
/** A local font finished loading. */
export const fontsLoaded = () => document.fonts.dispatchEvent(Object.assign(new Event('loadingdone'), { fontfaces: [] }));

/* ——— modules ——— */
const jsxShim = new URL('./perf-jsx.js', import.meta.url).href;
registerHooks({
  resolve(spec, context, next) {
    if (spec === 'react/jsx-runtime' && context.parentURL !== jsxShim && !context.parentURL?.includes('/node_modules/')) return { url: jsxShim, shortCircuit: true };
    if (/\.(css|svg|png)(\?.*)?$/.test(spec)) return { url: 'data:text/javascript,export default "asset"', shortCircuit: true };
    return next(spec, context);
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.jsx')) return next(url, context);
    const { code, errors } = transformSync(fileURLToPath(url), readFileSync(new URL(url), 'utf8'), { jsx: { runtime: 'automatic' } });
    if (errors.length) throw new Error(`cannot read ${url}`);
    return { format: 'module', source: code, shortCircuit: true };
  },
});

/** Every element created since the last `elements.length = 0`: { type, props }. A component that does not render creates none. */
export const elements = [];
const latest = new Map();
globalThis.__perfElement = (type, props) => { elements.push({ type, props }); if (typeof type !== 'string') latest.set(type, props); };
/** The props a component was last given. */
export const propsOf = (type) => latest.get(type);
/** React's props of a DOM node, to call its handlers as React would. */
export const handlers = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
/** Which panes rendered, by session ref: a pane that has shown nothing yet names its session in its placeholder. */
export const renderedPanes = () => {
  const text = (x) => (Array.isArray(x) ? x.map(text).join('') : typeof x === 'string' || typeof x === 'number' ? String(x) : '');
  return elements.filter((e) => e.props?.className === 'terminalpane-placeholder-sub').map((e) => text(e.props.children).match(/订阅 (.*) ·/)?.[1]);
};
export const countOf = (className) => elements.filter((e) => e.props?.className === className).length;

const { createRoot } = await import('react-dom/client');
/** Mounts an element in the page. */
export function show(element) {
  const box = new Element('div');
  document.body.appendChild(box);
  const root = createRoot(box);
  root.render(element);
  return { box, render: (next) => root.render(next), close: () => { root.unmount(); box.remove(); } };
}
/** The page comes to rest: React commits, the browser lays out, observers report, frames run. */
export async function settle(rounds = 3) {
  for (let i = 0; i < rounds; i++) { await sleep(8); laidOut(); }
  await sleep(8);
}
