// Stage 4 harness: the production App with one conversable Pi pane, used by what the user sees and presses.
// Everything is in memory: no network, shell, file panel, installed app or real host.
import assert from 'node:assert/strict';
import { desktop, settle } from './stage3-fixture.js';
import { leaf, tab, setup, fillRef, domNode, sleep } from './stage1-app-fixture.js';
import { event } from './stage1-v2-component-fixture.js';
import { R, CWD, uid, catalog, rows } from './stage1-v2-wire-fixture.js';
import { all, ancestors, accessibleName, byClass, text } from './css-cascade.js';
import { WINDOWED, item } from './conversation-fixture.js';

export const A = uid('A'), PLACEHOLDER = '发送消息，输入 / 查看命令…';
export const isOff = (n) => Boolean(n.props?.disabled) || n.attrs['aria-disabled'] === true || n.attrs['aria-disabled'] === 'true';

/** One test may open several Apps: they are taken down in reverse, so each finds the page it was opened in. */
const scopes = new WeakMap();
function scope(t) {
  if (!scopes.has(t)) {
    const undo = [];
    scopes.set(t, { mock: t.mock, after: (fn) => { undo.push(fn); } });
    t.after(async () => { for (const fn of undo.reverse()) await fn(); });
  }
  return scopes.get(t);
}
export async function chat(t, { caps = WINDOWED, conversation = true, name = '会话甲', page = [item('a', 'k1', '第一行')], commands = {}, state = 'idle' } = {}) {
  const refs = (node) => {
    if (node.props['data-stage'] && node.props.ref) { node.props.ref.current = u.f.stageEl; return; }
    if (node.props.className?.includes?.('terminalpane-host') && node.props.ref && !node.props.ref.current) node.props.ref.current = Object.assign(domNode(), { isConnected: true, exactGrid: true });
    fillRef(node);
  };
  const u = await desktop(scope(t), {
    layout: setup([tab('one', leaf(A))]), checked: ['A'], onScreen: { stage: true, refs },
    commands: {
      conversation_history: async ({ body }) => { const q = JSON.parse(body); return JSON.stringify({ request_id: q.request_id, ...await u.answer(q) }); },
      open_external_link: () => null,
      ...commands,
    },
  });
  const { f } = u, typed = new Map(); // text in fields without a ref or a controlled value
  Object.assign(u, {
    view: { view_id: 'view-1', source_epoch: 'src-1', snapshot_seq: 10, window_token: 'window-1', session_id: 'session-a', history_support: 'complete' },
    page, commit: 10,
    pageOf: (items, over = {}) => ({ view_id: u.view.view_id, source_epoch: u.view.source_epoch, snapshot_seq: 10, items, has_more_before: false, has_more_after: false, history_support: 'complete', source_omitted: false, ...over }),
    answer: () => u.pageOf(u.page),
    async settle() { await settle(); await sleep(5); await settle(); f.run(); u.dom(); },
    async receive(type, payload) { u.wire.onmessage({ data: JSON.stringify({ v: 1, type, payload }) }); await u.settle(); },
    ready: (over = {}) => u.receive('conversation_ready', { ref: R, stream: 'stream-1', head_seq: 0, reset: true, history_truncated: false, running: false, server_time_ms: 1, mode: 'rpc', ...over }),
    windowReady: (over = {}) => u.receive('conversation_ready', { ref: R, stream: '', head_seq: 0, reset: false, history_truncated: false, running: false, server_time_ms: 1, mode: 'rpc', history_mode: 'windowed', ...u.view, ...over }),
    update: (over) => u.receive('conversation_update', { ref: R, view_id: u.view.view_id, source_epoch: u.view.source_epoch, base_seq: u.commit, commit_seq: ++u.commit, upserts: [], removes: [], ...over }),
    live: (running, queued = 0) => u.update({ state: { running, queued, mode: 'rpc' } }),
    /** conversation_command frames, all or of one command type. */
    sent: (type) => u.wire.of('conversation_command').filter((p) => !type || p.command.type === type),
    respond(command, { success = true, data, error } = {}) {
      assert.ok(command, 'the command was written');
      return u.receive('conversation_event', { ref: R, event: { type: 'response', id: command.id, command: command.command.type, success, data, error } });
    },
    pane: () => all(u.dom(), (n) => n.attrs['data-pane-uid'] === A)[0],
    /** Opens the pane's own menu and returns its labels. */
    paneMenu() { u.pane().props.onContextMenu(event({ clientX: 100, clientY: 100 })); f.run(); return all(u.dom(), (n) => n.attrs.role === 'menuitem').map((n) => text(n).trim()); },
    menuItem: (part) => all(u.dom(), (n) => /^menuitem/.test(n.attrs.role ?? '') && text(n).includes(part))[0],
    menuLabels: () => all(u.dom(), (n) => /^menuitem/.test(n.attrs.role ?? '')).map((n) => text(n).trim()),
    actions() { if (!u.menuLabels().length) u.press('会话操作'); return u.menuLabels(); },
    async action(label) { u.actions(); await u.click(u.menuItem(label)); },
    /** The innermost element that shows this text. */
    at: (part, root = u.dom()) => all(root, (n) => text(n).includes(part) && !n.children.some((c) => typeof c !== 'string' && text(c).includes(part))).at(-1),
    /** Clicks as a browser does: the event rises, and a label works its own control. */
    async click(n) {
      assert.ok(n, 'the thing to click is on screen');
      const path = ancestors(n);
      assert.ok(!path.some(isOff), `${text(n)} can be pressed`);
      const label = path.find((x) => x.tag === 'label');
      const control = label && all(label, (x) => x.tag === 'input' && ['radio', 'checkbox'].includes(x.attrs.type))[0];
      if (control) control.props.onChange({ target: { checked: true, value: control.attrs.value }, currentTarget: { checked: true, value: control.attrs.value } });
      else u.fire(n, 'onClick');
      await u.settle();
    },
    /** What a field shows: its own value, whether or not the component controls it. */
    shown: (n) => n?.props.value ?? n?.props.ref?.current?.value ?? typed.get(accessibleName(n ?? u.dom())) ?? n?.props.defaultValue,
    fire(n, handler, over = {}) {
      assert.ok(n, `${handler} has a target`);
      let stopped = false, seen = 0;
      const e = event({ target: n.props?.ref?.current ?? n, nativeEvent: {}, isPropagationStopped: () => stopped, stopPropagation() { stopped = true; }, persist() {}, ...over });
      for (const x of ancestors(n)) if (x.props?.[handler]) { e.currentTarget = x.props.ref?.current ?? x; if (/^(input|textarea)$/.test(x.tag)) e.currentTarget.value = u.shown(x); x.props[handler](e); seen++; if (stopped) break; }
      f.run(); u.dom();
      return Object.assign(e, { seen });
    },
    composer: () => all(u.dom(), (n) => n.tag === 'textarea' && n.attrs.placeholder === PLACEHOLDER)[0],
    async type(value, n = u.composer()) { assert.ok(n, 'the field is on screen'); const target = Object.assign(n.props.ref?.current ?? {}, { value, selectionStart: value.length, selectionEnd: value.length }); if (n.props.value === undefined) typed.set(accessibleName(n), value); u.fire(n, 'onChange', { target }); await u.settle(); },
    async hit(key, over = {}, n = u.composer()) { const e = u.fire(n, 'onKeyDown', { type: 'keydown', key, keyCode: key === 'Enter' ? 13 : 0, ...over, nativeEvent: { isComposing: false, keyCode: key === 'Enter' ? 13 : 0, ...over } }); await u.settle(); return e; },
    async pressed(label) { await u.pressNode(u.button(label), `the button ${label}`); await u.settle(); },
    /** Right click, 切换为 GUI 模式, and the host opens the window. */
    async open(over = {}) {
      u.paneMenu();
      u.press('切换为 GUI 模式');
      await u.settle();
      await u.windowReady(over);
      const ask = u.sent('get_state').at(-1);
      if (ask) await u.respond(ask, { data: { sessionId: u.view.session_id, sessionName: name, model: { id: 'model-a', name: '甲模型', provider: 'prov-a' }, thinkingLevel: 'high', isStreaming: false } });
      assert.ok(u.composer(), 'the conversation is on screen');
      return u;
    },
  });
  u.wire = f.wire('A');
  u.wire.open();
  await u.receive('auth_ack', { ok: true, agent_launchers: [], ...(caps.length ? { capabilities: caps } : {}) });
  const ask = u.wire.of('list').at(-1);
  await u.receive('listing', { req_id: ask.req_id, seq: 1, workspaces: [catalog(rows([R], CWD).map((s) => ({ ...s, name, provider: 'pi', state, activity: state, conversation, ...(conversation ? { conversation_mode: 'rpc' } : {}) })), CWD)] });
  await f.catalogVisible(A);
  await u.settle();
  if (u.wire.of('conversation_subscribe').length) await u.ready();
  return u;
}
export { all, ancestors, accessibleName, byClass, text, item, R };
