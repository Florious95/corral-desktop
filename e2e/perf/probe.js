/*
 * Page-side counters, run before the app on every load. They watch, never steer:
 * xterm's own events and page elements, React's commit hook, socket sends and
 * storage writes. Session names and terminal text stay in the page.
 */
(() => {
  const P = window.__perf = { sends: [], writes: {}, commits: [], renders: { panes: {}, terminals: {}, sidebar: 0 }, long: [], at: {}, watch: true };
  const terminals = new Map();
  // The app disposes a terminal without telling the hook set: count only those still in the page.
  const live = () => [...terminals.values()].filter((c) => c.term.element.isConnected);

  /* terminals: the app hands every one to this set when the page asks for test hooks */
  const uidOf = (el) => el?.closest?.('[data-pane-uid]')?.dataset.paneUid ?? null;
  class Opened extends Set {
    add(term) {
      if (this.has(term)) return this;
      const c = { term, uid: uidOf(term.element), renders: 0, draws: 0, options: 0, rebuilds: 0, dimensions: 0 };
      terminals.set(term, c);
      term.onRender(() => { c.renders += 1; });
      new MutationObserver(() => { c.draws += 1; }).observe(term.element.querySelector('.xterm-rows') ?? term.element, { childList: true, subtree: true, characterData: true });
      term._core.optionsService.onOptionChange(() => { c.options += 1; });
      const styles = [...term.element.querySelectorAll('style')];
      c.styles = styles.filter((s) => s.textContent.includes('.xterm-fg-')).length;
      for (const style of styles) {
        // The theme sheet holds the colour classes; the other one holds cell sizes and must follow a resize.
        const kind = style.textContent.includes('.xterm-fg-') ? 'rebuilds' : 'dimensions';
        new MutationObserver(() => { c[kind] += 1; }).observe(style, { childList: true, characterData: true, subtree: true });
      }
      return super.add(term);
    }
    delete(term) { terminals.delete(term); return super.delete(term); }
  }
  window.__CORRAL_TEST_HOOKS__ = { terminals: new Opened() };

  /* React: which function components did work in a commit, by the rule its developer tools use */
  const FUNCTION = new Set([0, 1, 11, 14, 15]);
  const visit = (next, prev, where, seen) => {
    if (next === prev) return;
    let at = where;
    if (next.tag === 5) {
      const props = next.memoizedProps ?? {};
      if (props['data-pane-uid']) at = { pane: props['data-pane-uid'] };
      else if (/(^|\s)app-left(\s|$)/.test(props.className ?? '')) at = { sidebar: true };
    } else if (FUNCTION.has(next.tag) && (!prev || (next.flags & 1))) {
      const props = next.memoizedProps ?? {};
      if (at.pane) { seen.panes.add(at.pane); if ('interactive' in props && 'fontFamily' in props) seen.terminals.add(at.pane); }
      else if (at.sidebar) seen.sidebar = true;
    }
    if (prev && next.child === prev.child) return;
    for (let child = next.child; child; child = child.sibling) visit(child, child.alternate, at, seen);
  };
  const stageNow = () => ({
    row: document.querySelector('.agents-row.is-active')?.dataset.agentKey ?? null,
    shown: [...document.querySelectorAll('.pane-host[data-pane-uid]:not(.is-hidden)')].map((el) => el.dataset.paneUid),
  });
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {},
    onCommitFiberRoot(_, root) {
      if (!P.watch) return;
      const seen = { panes: new Set(), terminals: new Set(), sidebar: false };
      visit(root.current, root.current.alternate, {}, seen);
      for (const uid of seen.panes) P.renders.panes[uid] = (P.renders.panes[uid] ?? 0) + 1;
      for (const uid of seen.terminals) P.renders.terminals[uid] = (P.renders.terminals[uid] ?? 0) + 1;
      if (seen.sidebar) P.renders.sidebar += 1;
      P.commits.push({ t: performance.now(), ...stageNow() });
    },
  };

  /* what leaves the page; an auth message is only noted by type */
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    send(data) {
      if (typeof data === 'string') {
        const { type, payload = {} } = JSON.parse(data);
        P.sends.push(type === 'auth' ? { t: performance.now(), type } : { t: performance.now(), type, ref: payload.ref, rows: payload.rows, cols: payload.cols });
      }
      return super.send(data);
    }
  };
  const write = Storage.prototype.setItem;
  Storage.prototype.setItem = function setItem(key, value) { P.writes[key] = (P.writes[key] ?? 0) + 1; return write.call(this, key, value); };
  for (const type of ['pointerdown', 'pointerup', 'click', 'keydown']) window.addEventListener(type, (e) => { P.at[type] = e.timeStamp; }, true);
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) P.long.push({ t: e.startTime, ms: e.duration }); }).observe({ type: 'longtask', buffered: true }); } catch { /* not offered here */ }

  P.reset = () => {
    P.sends = []; P.writes = {}; P.commits = []; P.long = []; P.renders = { panes: {}, terminals: {}, sidebar: 0 };
    for (const c of terminals.values()) c.renders = c.draws = c.options = c.rebuilds = c.dimensions = 0;
    return performance.now();
  };
  P.read = () => ({
    now: performance.now(), sends: P.sends, writes: P.writes, commits: P.commits, renders: P.renders, long: P.long, at: P.at,
    opened: terminals.size, terminals: live().map(({ term, ...c }) => ({ ...c, cols: term.cols, rows: term.rows, hidden: !!term.element.closest('.is-hidden') })),
  });
  /* what the rows of a pane say: the DOM renderer's own elements, whether shown or not */
  P.text = (uid) => { const host = [...document.querySelectorAll('.pane-host')].find((el) => el.dataset.paneUid === uid); return host ? [...host.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent.replace(/\u00a0/g, ' ').trimEnd()) : null; };
  /* what the terminal has in memory, drawn or not */
  P.buffer = (uid) => { const c = live().find((x) => x.uid === uid); if (!c) return null; const b = c.term.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)); };
  P.hosts = () => [...document.querySelectorAll('.pane-host[data-pane-uid]')].map((el) => el.dataset.paneUid);
  P.tag = () => { for (const el of document.querySelectorAll('.pane-host[data-pane-uid]')) el.__perfTag = true; };
  P.untagged = () => [...document.querySelectorAll('.pane-host[data-pane-uid]')].filter((el) => !el.__perfTag).map((el) => el.dataset.paneUid);
  /* proves that the option and style counters are alive */
  P.poke = () => { const { term } = live().find((c) => !c.term.element.closest('.is-hidden')); term.options.theme = { ...term.options.theme }; };
})();
