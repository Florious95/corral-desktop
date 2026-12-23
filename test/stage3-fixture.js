// Stage 3 harness: the production App inside a fake desktop shell, with simulated hosts.
// Every native command ends here and every socket is in memory: no network, scan, file or panel.
// Contract: win:diff/device/host-proof, win:diff/device/nearby-scan, win:diff/device/pairing-image.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { fixture } from './stage1-app-fixture.js';
import { event } from './stage1-v2-component-fixture.js';
import { screen } from './live-tree.js';
import { all, ancestors, accessibleName, text } from './css-cascade.js';
import { setSecureStoreForTests } from '../src/core/store.js';

export const HOST = 'QAHOST'.padEnd(26, 'A'), HOST2 = 'QAHOST'.padEnd(26, 'B');
export const TOKEN = 'synthetic-pairing-token', WRONG = 'synthetic-wrong-token';
export const LAN = '192.168.7.20', LAN2 = '10.7.0.20', TS = '100.90.1.2';
export const ws = (ip, port = 9900) => `ws://${ip}:${port}/ws`;
export const ipOf = (url) => new URL(url).hostname;
export const NAME = 'Windows 5090 · 工作站';
export const pairing = (over = {}) => ({ v: 1, url: ws(LAN), token: TOKEN, ts_authkey: '', candidates: [ws(LAN), ws(TS)], host_id: HOST, port: 9900, name: NAME, ...over });
export const settle = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await new Promise(setImmediate); };

/** The daemon's side of the proof, written from the contract and not from the client's code. */
export const macOf = ({ token, hostId, nonce, ip, port }) => createHmac('sha256', token)
  .update(['agentmirror-identify-v1', hostId, nonce, ip, String(port)].join('\x1f')).digest('hex');

/**
 * Simulated hosts behind the two identity commands. `at` lists the addresses that answer;
 * `addresses` is what whoami reports. Anything else is unreachable. `calls` keeps each request.
 */
export function hostLab(hosts, calls = []) {
  const find = ({ host, port }) => {
    const h = hosts.find((x) => x.at.includes(host) && (x.port ?? 9900) === port);
    if (!h) throw 'unreachable: no answer'; // Tauri commands reject with a plain string
    return h;
  };
  return {
    hosts, calls,
    asked: (kind) => calls.filter(([k]) => k === kind).map(([, a]) => a),
    async whoami(args) {
      calls.push(['whoami', args]);
      const h = find(args);
      await h.gate;
      return { status: 200, body: JSON.stringify({ v: 1, host_id: h.hostId ?? HOST, name: h.name ?? NAME, port: h.port ?? 9900, addresses: h.addresses ?? h.at }) };
    },
    async identify(args) {
      calls.push(['identify', args]);
      const h = find(args);
      await h.proofGate;
      const { host_id: asked, nonce, dest_ip: ip } = JSON.parse(args.body);
      const hostId = h.hostId ?? HOST;
      if (h.status) return { status: h.status, body: '' };
      assert.ok(asked && nonce && ip, 'a proof request names the host, a nonce and the address');
      return { status: 200, body: JSON.stringify({ v: 1, host_id: hostId, bound: `${ip}:${args.port}`, mac: macOf({ token: h.token ?? TOKEN, hostId, nonce, ip, port: args.port }) }) };
    },
  };
}

/** The App in the desktop shell. `commands` answers further native commands by name. */
export async function desktop(t, { hosts = [], commands = {}, onScreen, ...options } = {}) {
  const calls = [], scans = [], lab = hostLab(hosts);
  let saved = null, callbacks = 0;
  const handlers = {
    host_whoami: lab.whoami,
    host_identify: lab.identify,
    start_nearby_scan({ onSighting }) {
      const scan = { id: scans.length + 41, stopped: false, see: (s) => onSighting.onmessage({ port: 9900, advertisedHostId: null, source: 'lan', ...s }) };
      scans.push(scan);
      return scan.id;
    },
    stop_nearby_scan({ scanId }) { const scan = scans.find((s) => s.id === scanId); if (scan) scan.stopped = true; return null; },
    ...commands,
  };
  setSecureStoreForTests({ load: async () => ({ get: async () => null, set: async (key, value) => { saved = value; }, save: async () => {} }), lock: async () => {} });
  t.after(() => setSecureStoreForTests(null));
  const f = await fixture(t, {
    platform: 'windows', nodes: true, fetchImpl: async () => { throw new Error('no network in unit tests'); }, ...options,
    shell: {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
        transformCallback: () => ++callbacks,
        unregisterCallback() {},
        async invoke(cmd, args, options) { calls.push(options === undefined ? [cmd, args] : [cmd, args, options]); return handlers[cmd] ? handlers[cmd](args, options) : null; },
      },
    },
  });
  return Object.assign(ui(f, onScreen), { lab, scans, calls, invoked: (cmd) => calls.filter(([c]) => c === cmd).map(([, a]) => a), saved: () => saved });
}

/** Reads and presses the App's dialogs as a user does: by what they say. */
export function ui(f, onScreen) {
  const dom = screen(f, onScreen);
  const buttons = (part) => all(dom(), (n) => n.tag === 'button' && (accessibleName(n).includes(part) || text(n).includes(part)));
  const button = (name) => all(dom(), (n) => n.tag === 'button' && (accessibleName(n) === name || text(n).trim() === name))[0];
  const pressNode = (n, what) => {
    assert.ok(n, `${what} is on screen`);
    assert.ok(!n.props.disabled, `${what} can be pressed`);
    // A submit button without a handler of its own submits its form, as a browser does.
    const form = !n.props.onClick && n.attrs.type === 'submit' && ancestors(n).find((x) => x.tag === 'form');
    assert.ok(n.props.onClick || form, `${what} does something`);
    const done = form ? form.props.onSubmit(event({ target: form, currentTarget: form })) : n.props.onClick(event({ target: n, currentTarget: n }));
    f.run(); dom(); // drawn before the next event, as in a browser
    return done;
  };
  const u = {
    f, dom, button, buttons,
    press: (name) => pressNode(button(name), `the button ${name}`),
    pressPart: (part) => pressNode(buttons(part)[0], `the button with ${part}`),
    pressNode,
    says: (part) => text(dom()).includes(part),
    dialog: (name) => all(dom(), (n) => n.attrs.role === 'dialog' && (accessibleName(n) === name || text(n).includes(name)))[0],
    input: (id) => all(dom(), (n) => n.attrs.id === id)[0],
    value: (id) => u.input(id)?.props.value,
    set(n, value) { assert.ok(n, 'the field is on screen'); n.props.onChange({ target: { value }, currentTarget: { value } }); f.run(); },
    paste(n, value) {
      const owner = ancestors(n).find((x) => x.props?.onPaste);
      assert.ok(owner, 'the field accepts pasted pairing data');
      const e = event({ target: n, currentTarget: owner, clipboardData: { getData: () => value } });
      owner.props.onPaste(e);
      f.run();
      return e.defaultPrevented === true;
    },
    key(key) { const e = event({ type: 'keydown', key, target: { closest: () => null, matches: () => false } }); f.doc.emit('keydown', e); f.win.emit('keydown', e); f.run(); },
    openAdd() { f.side().onToggleDevices(); f.lookup(f.DevicesPopover).onAddDevice(); assert.ok(u.input('add-url'), 'the add device form is open'); },
    addOpen: () => Boolean(u.input('add-url')),
    submit() { const [form] = all(dom(), (n) => n.tag === 'form' && all(n, (x) => x.attrs.id === 'add-url').length); assert.ok(form, 'the form is open'); form.props.onSubmit(event()); f.run(); },
    devices: () => f.manager().devices,
    device: (hostId = HOST) => f.manager().devices.find((d) => d.hostId === hostId),
    socketsAt: (...ips) => f.sockets.filter((s) => ips.includes(ipOf(s.url))),
  };
  return u;
}
