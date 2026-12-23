// Keeps every component of a rendered tree mounted between renders, on the fake React host.
import { Fragment, Portal, mount } from './stage1-v2-component-fixture.js';
import { domOf, fillRef } from './stage1-app-fixture.js';
import { el, page, toElements } from './css-cascade.js';

/** The element on screen whose ref holds `dom`. */
const owner = (nodes, dom) => {
  for (const n of nodes) {
    if (!n.props) continue;
    if (n.props.ref?.current === dom || domOf.get(n.props.ref) === dom) return n;
    const inner = owner(n.children, dom);
    if (inner) return inner;
  }
  return null;
};

/**
 * live(Component, props) → { run(nextProps) → [{type, props, children} | text], unmount }.
 * `refs` fills DOM refs; `skip(type)` leaves a component out.
 */
export function live(type, props = {}, { refs = fillRef, skip = () => false } = {}) {
  const hosts = new Map();
  let seen, portals;
  const render = (node, path) => {
    if (Array.isArray(node)) return node.flatMap((n, i) => render(n, `${path}/${n?.key ?? i}`));
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (!node.props) return [String(node)];
    if (node.type === Fragment) return render(node.props.children, path);
    if (node.type === Portal) { portals.push([node.props.container, render(node.props.children, `${path}/portal`)]); return []; }
    if (typeof node.type !== 'function') return [{ type: node.type, props: node.props, children: render(node.props.children, `${path}/${node.type}`) }];
    if (skip(node.type)) return [];
    let host = hosts.get(path);
    if (host?.type !== node.type) {
      host?.unmount();
      host = { type: node.type, ...mount(node.type, node.props, refs) };
      hosts.set(path, host);
    }
    seen.add(path);
    return render(host.run(node.props), `${path}>`);
  };
  return {
    run(next = props) {
      props = next;
      let out;
      // A child may set state above itself; three passes settle every such chain used here.
      for (let i = 0; i < 3; i++) {
        seen = new Set();
        portals = [];
        out = render({ type, props }, 'root');
        // Where a portal's container is on screen, its content is inside it; else it is at the end of the page.
        for (const [container, nodes] of portals) (container && owner(out, container)?.children || out).push(...nodes);
        for (const [path, host] of [...hosts]) if (!seen.has(path)) { host.unmount(); hosts.delete(path); }
      }
      return out;
    },
    unmount() { for (const host of [...hosts.values()].reverse()) host.unmount(); hosts.clear(); },
  };
}
/** The same for a tree that is already the output of a mounted component, such as the fixture's App. */
export function liveTree(getNode, options) {
  const Root = () => getNode();
  return live(Root, {}, options);
}

/** The fixture App as a themed document; the stage is left out unless `stage` is set. */
export function screen(f, { stage = false, refs } = {}) {
  const tree = liveTree(() => f.run(), { refs, skip: stage ? undefined : (type) => type === f.splitComponent });
  f.cleanup.push(() => tree.unmount());
  return (theme = 'light') => page(toElements(tree.run()), theme);
}
/** Loose nodes placed where the app paints them. */
export const inApp = (nodes, theme) => page([el('div', { class: 'app-root is-windows' }, nodes)], theme);
