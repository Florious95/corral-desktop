// Opens the production App in the in-memory page (perf-dom.js) as Windows, on in-memory hosts.
import * as page from './perf-dom.js';
import { MemoryWire, CWD, devices, uid, until } from './stage1-v2-wire-fixture.js';
import { createElement } from 'react';
import { setNativeEngineForTests } from '../src/core/nativeCapabilities.js';
import { setDisableWebglForTests } from '../src/term/webglRenderer.js';
import { KEYS } from '../src/core/store.js';
import { DeviceManager } from '../src/core/devices.js';
import { DEFAULT_LOCAL_DEVICE } from '../src/core/local.js';
import * as w from '../src/lib/workspaceLayout.js';

const { default: App } = await import('../src/App.jsx');
const { default: Sidebar } = await import('../src/components/sidebar/Sidebar.jsx');
const { default: SplitPanes } = await import('../src/components/terminal/SplitPanes.jsx');
const { default: TabBar } = await import('../src/components/chrome/TabBar.jsx');

setDisableWebglForTests(true);
setNativeEngineForTests({ platform: 'windows', wsl: { checkEnvironment: async () => ({ wsl_installed: false, ubuntu_installed: false }) } });
globalThis.__CORRAL_TEST_HOOKS__ = {};
export const views = () => [...(globalThis.__CORRAL_TEST_HOOKS__.activeViews ?? [])].filter((v) => v.container.isConnected);

export const leaf = (id) => ({ kind: 'leaf', uid: id });
export const split = (axis, first, second, ratio = 0.5) => ({ kind: 'split', axis, ratio, first, second });
export const tab = (name, root) => ({ id: `tab-${name}`, uid: `tab-${name}`, root, activeUid: w.getLeaves(root)[0], pinned: false, name, isCustomTitle: true, isBlank: false });
export const session = (ref, more = {}) => ({ ref, cwd: CWD, name: `agent-${ref}`, title: '', rows: 24, cols: 80, provider: 'pi', status: 'idle', ...more });
export const listing = (sessions) => [{ cwd: CWD, session_count: sessions.length, sessions }];

/**
 * hosts: { A: Session[], B: Session[] }; every one is checked, connected and listed before this resolves.
 * login: how long after the first pane is on the page the hosts answer, or null for right away; beforeLogin runs
 * just before that. phone: a phone is attached to every session; null leaves it to the test to say.
 * localOff: this computer's own service is unchecked. Checked, its WSL card takes the stage until a host is online,
 * so the panes are built again after that; unchecked, the panes on the page before the link are the ones that stay.
 */
export async function openApp(t, { hosts, tabs, active = tabs[0].id, stage = { width: 900, height: 600 }, login = null, beforeLogin, phone = false, localOff = false }) {
  Object.assign(page.stage, stage);
  const sockets = [];
  globalThis.WebSocket = class extends MemoryWire { constructor(url) { super(url); sockets.push(this); } };
  localStorage.setItem(KEYS.checkedDevices, JSON.stringify(Object.keys(hosts)));
  localStorage.setItem(w.MULTI_WORKSPACE_STORAGE_KEY, w.serializeWorkspace(w.createMultiWorkspace({ tabs, activeTabId: active })));
  let manager;
  const connectAll = DeviceManager.prototype.connectAll;
  const mocked = t.mock.method(DeviceManager.prototype, 'connectAll', function (...a) { manager = this; return connectAll.apply(this, a); });
  const view = page.show(createElement(App, { seedDevices: [...devices.filter((d) => hosts[d.id]), ...(localOff ? [DEFAULT_LOCAL_DEVICE] : [])] }));
  t.after(async () => { view.close(); manager?.disconnectAll(); mocked.mock.restore(); await page.sleep(5); });
  const wire = (id) => sockets.filter((s) => new URL(s.url).hostname === `${id.toLowerCase()}.qa.invalid`).at(-1);
  const attached = (id, sessions, hasMobile) => {
    for (const { ref } of sessions) wire(id).receive('presence_update', { ref, has_mobile: hasMobile, mobile_count: hasMobile ? 1 : 0, desktop_count: 1 });
  };
  const online = async (id, sessions) => {
    const socket = await until(() => wire(id)?.readyState === 0 && wire(id), `${id} is dialled`);
    socket.open();
    socket.accept();
    socket.full(listing(sessions));
    // Without a phone the desktop owns every grid.
    if (phone !== null) attached(id, sessions, phone);
    return socket;
  };
  if (login !== null) {
    const end = performance.now() + 1500;
    while (!view.box.querySelector('.terminalpane-host')) { // closely: a few milliseconds matter
      if (performance.now() > end) throw new Error('no pane is on the page');
      await new Promise((r) => setImmediate(r));
    }
    await page.sleep(login);
    await beforeLogin?.();
  }
  for (const [id, sessions] of Object.entries(hosts)) await online(id, sessions);
  await until(() => view.box.querySelector('.terminal-stage'), 'the stage is on screen');
  await page.sleep(130);
  await page.settle();
  const host = (id) => view.box.querySelector(`[data-pane-uid="${id}"]`);
  return {
    ...view, wire, online, attached, manager, host, tree: view.box,
    stage: () => page.propsOf(SplitPanes), bar: () => page.propsOf(TabBar), side: () => page.propsOf(Sidebar),
    /** What the page last handed the pane of a session. */
    pane: (id) => page.elements.findLast((e) => e.props?.agent?.key === id && typeof e.props.client?.onBinary === 'function')?.props,
    stageNode: () => view.box.querySelector('.terminal-stage'),
    terminal: (id) => views().find((v) => host(id)?.contains(v.container)),
    /** What a pane's terminal holds, shown or not. */
    text(id) {
      const b = this.terminal(id).term.buffer.active;
      return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join('\n').trimEnd();
    },
    resizes: (id) => wire(id.split('::')[0]).of('resize').filter((p) => p.ref === id.split('::')[1]),
    subscribes: (id) => wire(id.split('::')[0]).of('subscribe').filter((p) => p.ref === id.split('::')[1]),
  };
}
export { uid, CWD, SplitPanes, w };
