#!/usr/bin/env node
/**
 * Stage 3 parity with the Mac app (devices, native input, history by wheel), in
 * the real Windows window.
 *
 * Every case starts the installed app in a fresh throwaway profile against its
 * own scripted hosts, works it with page-level pointer and keys, and judges
 * what the user can read, what reached the hosts and what is on disk.
 *
 *   node e2e/win-parity-s3.spec.mjs --exe <corral-desktop.exe> \
 *     --bundle com.corral.desktop.test.<id> --commit <sha> --out <new folder> \
 *     [--only files,image,export,nearby,nearbyEmpty,routes,impostor,learn,wheel,merge,favourites,badge,labels] \
 *     [--addresses 100.64.0.1,192.168.1.2] [--debug-port 32943] [--host-port 32948]
 *
 * Run it in a signed-in desktop session. Requirements for the app folder are in
 * harness.mjs. It uses four ports from --host-port on.
 *
 * Nearby hosts are always the simulated ones named in a file (the variable
 * CORRAL_NEARBY_FIXTURE); the case refuses a build that does not know that
 * variable, so the real network is never searched and nothing is announced.
 *
 * Paired hosts need this computer's own private addresses: one for "image" and
 * "nearby", two for "routes", "impostor" and "learn". They are found by
 * themselves, or chosen with --addresses. The scripted hosts drop callers from
 * other computers. With too few addresses a case is reported as not tested;
 * network settings are never changed. Windows may ask once whether node may
 * accept connections: the answer does not matter to the test.
 *
 * "files" and "export" use the real clipboard and put back what was there
 * (text without its formatting); they refuse to start over anything else.
 *
 * Exit 0: all passed. 1: a check failed. 2: wrong usage or unsafe environment.
 * 3: nothing failed, but a case could not be tested.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { crc32, deflateSync } from 'node:zlib';
import { buildPairingPayload, serializePairingPayload } from '../src/core/pairing.js';
import { createQrMatrix } from '../src/lib/qr.js';
import { App, Host, Picture, Receipt, assertIsolated, desktop, expect, honoursNearbyFile, ownAddresses, session, sleep, until } from './harness.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const options = { exe: arg('exe'), bundle: arg('bundle'), commit: arg('commit'), out: arg('out') };
const debugPort = Number(arg('debug-port', '32943'));
const hostPort = Number(arg('host-port', '32948'));
const ports = [0, 1, 2, 3].map((n) => hostPort + n);
const addresses = arg('addresses')?.split(',') ?? ownAddresses();
const [first, second] = addresses;
const out = resolve(options.out ?? '.');

/* ——— fixtures ——— */

const APP = '/srv/app', OTHER = '/srv/other', FAR = '/x/other';
const PAIRED = 'E2EPAIREDHOST0000000000001', NEARBY = 'E2ENEARBYHOST0000000000002';
const NO_QR = '无法导入，请选择有效的 Corral 配对二维码';
const local = (sessions, extra) => new Host({ id: 'local', name: 'Host A', port: ports[0], sessions: sessions ?? [session(1, 'alpha-1', APP), session(2, 'alpha-2', APP), session(3, 'other-1', OTHER)], ...extra });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (list) => [...list].sort();

/* ——— images ——— */

/** An 8-bit grey PNG; dark(x, y) says which pixels are black. */
function png(width, height, dark = () => false) {
  const raw = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y += 1) { raw[y * (width + 1)] = 0; for (let x = 0; x < width; x += 1) if (dark(x, y)) raw[y * (width + 1) + 1 + x] = 0; }
  const chunk = (type, body) => { const head = Buffer.alloc(4), tail = Buffer.alloc(4), data = Buffer.concat([Buffer.from(type, 'latin1'), body]); head.writeUInt32BE(body.length); tail.writeUInt32BE(crc32(data)); return Buffer.concat([head, data, tail]); };
  const size = Buffer.alloc(13); size.writeUInt32BE(width); size.writeUInt32BE(height, 4); size.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', size), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** One or more codes side by side. */
function codes(...texts) {
  const parts = texts.map(createQrMatrix), cell = 6, rim = 40, side = Math.max(...parts.map((p) => p.size)) * cell + 2 * rim;
  return png(side * parts.length, side, (x, y) => { const p = parts[Math.floor(x / side)], c = Math.floor(((x % side) - rim) / cell), r = Math.floor((y - rim) / cell); return !!p.modules[r]?.[c]; });
}
/** Every pixel of a saved code against the text it has to hold. */
function holds(path, text) {
  const { size, modules } = createQrMatrix(text), p = new Picture(readFileSync(path)), cell = (p.width - 64) / size;
  if (p.width !== p.height || !Number.isInteger(cell) || cell < 8) return { ok: false, width: p.width, height: p.height, cell };
  let wrong = 0;
  for (let y = 0; y < p.height; y += 1) for (let x = 0; x < p.width; x += 1) {
    const ink = modules[Math.floor((y - 32) / cell)]?.[Math.floor((x - 32) / cell)] ? 0 : 255;
    if (p.at(x, y).some((v) => v !== ink)) wrong += 1;
  }
  return { ok: wrong === 0, wrong, cell, width: p.width };
}

/* ——— page probes: read only ——— */

const PROBES = String.raw`(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const all = (css, root = document) => [...root.querySelectorAll(css)].filter(seen);
  const messages = [];
  new MutationObserver(() => {
    const text = document.querySelector('.toast')?.textContent.trim() ?? null;
    if (text !== (messages.at(-1)?.text ?? null)) messages.push({ text, at: Date.now() });
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  window.__s3 = {
    now: () => Date.now(),
    messages: () => messages,
    message: () => document.querySelector('.toast')?.textContent.trim() ?? null,
    screen: (uid) => { const pane = all('.pane-host').find((el) => el.dataset.paneUid === uid); return pane ? [...pane.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent.replace(/\u00a0/g, ' ').trimEnd()).join('\n') : null; },
    strip: () => all('.tb-tab').map((el) => ({ id: el.dataset.tabUid, title: el.querySelector('.tb-tab-name')?.textContent ?? null, tips: [el, ...el.querySelectorAll('[title]')].map((e) => e.title).filter(Boolean), active: el.classList.contains('is-active') })),
    badges: () => all('.agents-row').map((el) => { const b = [...el.querySelectorAll('.agents-badge')].find(seen), s = b && getComputedStyle(b); return { key: el.dataset.agentKey, text: b?.textContent.trim() ?? null, tip: b?.title ?? null, w: b?.getBoundingClientRect().width ?? 0, look: s ? [s.color, s.backgroundColor, s.borderColor].join(' ') : null }; }),
    folders: () => all('.spaces-row').map((el) => ({ key: el.dataset.spaceKey, text: el.innerText, tips: [...el.querySelectorAll('[title]')].map((e) => e.title), badge: !!el.querySelector('[class*=badge]') })),
    working: (key) => all('.spaces-row').find((el) => el.dataset.spaceKey === key)?.querySelector('.spaces-count-working')?.textContent.trim() ?? null,
    dialog: () => all('[role=dialog]').at(-1)?.innerText ?? null,
    button: (text) => { const b = all('[role=dialog]').flatMap((d) => all('button', d)).find((e) => e.textContent.trim() === text); return b ? { disabled: b.disabled || b.getAttribute('aria-disabled') === 'true' } : null; },
    /* the middle of the smallest thing in the dialog that reads exactly this */
    word: (text) => { const el = all('[role=dialog]').flatMap((d) => all('*', d)).filter((e) => e.textContent.trim() === text).at(-1); if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
    count: (text) => all('[role=dialog]').flatMap((d) => all('*', d)).filter((e) => e.textContent.trim() === text && ![...e.children].some((c) => c.textContent.trim() === text)).length,
    value: (css) => document.querySelector(css)?.value ?? null,
    paste: (css, text) => { const el = document.querySelector(css), data = new DataTransfer(); data.setData('text/plain', text); el.focus(); return el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); },
  };
  return true;
})()`;
const ask = (app, name, ...args) => app.eval('window.__s3.' + name + '(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
async function prepare(app) { await app.eval(PROBES); await app.system(); }

/* ——— what a user does ——— */

const firstPane = (app) => until(async () => (await app.panes()).length > 0, 'the first pane', 8000);
const selectedSpace = async (app) => (await app.spaces()).find((s) => s.selected)?.key;
const strip = (app) => ask(app, 'strip');
const activeTitle = async (app) => (await strip(app)).find((t) => t.active);
const messageAfter = (app, from, text, ms = 5000) => until(async () => (await ask(app, 'messages')).find((m) => m.at >= from && m.text === text), 'the message "' + text + '"', ms);

async function show(app, uid) {
  if (!(await app.paneUids()).includes(uid)) await app.openTab(uid);
  await until(async () => (await ask(app, 'screen', uid))?.trim(), 'the terminal of ' + uid, 8000);
}
async function splitWith(app, uid) {
  await app.reveal(uid);
  const row = (await app.rows()).find((r) => r.key === uid).rect, pane = (await app.panes()).at(-1).rect;
  await app.grab({ row: uid }, [{ x: row.x + row.w + 40, y: row.y + row.h / 2 }, { x: pane.x + pane.w * 0.9, y: pane.y + pane.h / 2 }]);
  await app.release();
  await until(async () => (await app.paneUids()).includes(uid), uid + ' to get a pane');
}
async function openDevices(app) { await app.click({ css: '.sidebar-devices' }); await until(() => app.call('has', '.dp'), 'the device card'); await sleep(300); }
async function toggleDevice(app, name) {
  await openDevices(app);
  await app.click({ css: 'div.dp-row', text: name, part: true });
  await app.press({ x: 900, y: 400 });
  await until(async () => !(await app.call('has', '.dp')), 'the device card to close');
}
async function openAddDevice(app) {
  if (await app.call('has', '#add-url')) return;
  await openDevices(app);
  await app.click({ css: '.dp-add', text: 'Add Device…', part: true });
  await until(() => app.call('has', '#add-url'), 'the add-device form');
}
async function leaveDialog(app) {
  const open = () => app.call('has', '[role=dialog], .chr-dialog');
  if (await open()) { await app.escape(); await sleep(250); }
  if (await open()) { await app.click({ css: '.chr-dialog button', text: '取消' }); await sleep(250); }
}
async function importImage(app, path) {
  await openAddDevice(app);
  return app.pickFile({ css: '[role=dialog] button', text: '导入二维码图片…', part: true }, path);
}
async function askClose(app, uid) {
  await app.rightClick({ row: uid });
  await app.choose('关闭 agent-cli');
  await until(async () => (await app.call('dialog')).includes('关闭 Agent'), 'the close confirmation');
}
async function confirmClose(app, uid) { await askClose(app, uid); await app.click({ css: '.chr-dialog button', text: '关闭 Agent' }); }
async function createFrom(app, space, name) {
  await app.rightClick({ space });
  await app.choose('新建 Agent');
  await until(() => app.call('has', '#new-agent-name'), 'the new agent dialog');
  await app.click({ css: '#new-agent-name' });
  await app.insert(name);
  await app.click({ css: '.chr-dialog button', text: '创建' });
}

/** What a session was sent as text, without the marks a terminal puts round a paste. */
const typed = (host, mark, s) => host.since(mark, 'input').filter((f) => f.payload.ref === s.ref)
  .map(({ payload: p }) => (p.text ?? '') + (p.bytes ? Buffer.from(p.bytes, typeof p.bytes === 'string' ? 'base64' : undefined).toString('utf8') : '') + (p.keys ? '<' + p.keys.join() + '>' : '')).join('').replace(/\x1b\[20[01]~/g, '');
const via = (host, from, kind) => host.visits.slice(from).filter((v) => v.kind === kind).map((v) => v.via);
const leaks = (host) => host.visits.filter((v) => v.leaked);
/** Reachable, in use and typed into: a session really lives on this route. */
async function lives(app, host, s, ip, mark = host.mark()) {
  await until(() => host.since(mark, 'subscribe').some((f) => f.payload.ref === s.ref && f.via === ip) || [...host.conns].some((c) => c.via === ip && c.live.has(s.ref)), s.name + ' to be shown over ' + ip, 20000);
  await app.click({ pane: host.uid(s) });
  const at = host.mark();
  await app.type('q');
  await until(() => host.since(at, 'input').some((f) => f.via === ip), 'typing to arrive over ' + ip);
}
/** Nobody was given the token before proving who they are, on that very address. */
function provedFirst(host) {
  const asked = new Set(), early = [];
  for (const v of host.visits) { if (v.path === '/pair/identify') asked.add(v.via); if (v.kind === 'socket' && !asked.has(v.via)) early.push(v); }
  return early;
}

/** The clipboard as it was, whatever happens. */
async function borrowClipboard(run) {
  const before = await desktop.clipboard();
  if (before.other) throw new Error('the clipboard holds something that could not be put back; copy some text and run again');
  try { return await run(); } finally { await desktop.setClipboard(before); }
}

const payload = (host, extra = {}) => serializePairingPayload(buildPairingPayload({ url: host.url(host.addresses[0]), token: host.token, candidates: host.addresses.map((ip) => host.url(ip)), host_id: host.hostId, port: host.port, name: host.name, ...extra }));

/** Writes the simulated sightings; the app reads them instead of the network. */
function sightings(name, list) {
  if (list.some((s) => s.port === 9900)) throw new Error('refusing port 9900');
  const path = join(out, name + '-hosts.json');
  writeFileSync(path, JSON.stringify({ sightings: list }));
  return path;
}
async function openNearby(app) {
  await openAddDevice(app);
  await app.click({ css: '[role=dialog] button', text: '发现附近主机', part: true });
  const opened = await ask(app, 'now');
  await until(async () => (await ask(app, 'dialog'))?.includes('手动添加…'), 'the nearby dialog');
  return opened;
}

const paired = (addresses_, extra) => new Host({ id: 'paired', name: 'Paired Box', port: ports[1], hostId: PAIRED, addresses: addresses_, sessions: [session(1, 'paired-1', '/srv/paired')], ...extra });
/** Claims to be the paired host, but does not know its token. */
const impostor = (ip, port) => new Host({ id: 'impostor', name: 'Paired Box', port, hostId: PAIRED, addresses: [ip], token: 'not-the-token', secrets: ['e2e-paired'], sessions: [] });

/* ——— cases ——— */

const needs = (n) => () => (addresses.length < n ? 'this computer has ' + addresses.length + ' private address(es) of its own; ' + n + ' needed' : null);

const cases = {
  files: { hosts: () => [local()], async run({ app, step, shot, hosts: [a] }) {
    const s = a.named('alpha-1');
    const paste = async (content) => {
      await desktop.setClipboard(content);
      await app.click({ pane: a.uid(s) });
      const [mark, from] = [a.mark(), await ask(app, 'now')];
      await app.key('V', { ctrl: true, shift: true, code: 'KeyV', vk: 86 });
      await until(async () => typed(a, mark, s) || (await ask(app, 'messages')).some((m) => m.at >= from && m.text), 'something to happen', 3000).catch(() => {});
      await sleep(400);
      return { sent: typed(a, mark, s), said: (await ask(app, 'messages')).filter((m) => m.at >= from && m.text).map((m) => m.text), uploads: a.visits.filter((v) => v.path === '/upload').length };
    };
    await borrowClipboard(async () => {
      await show(app, a.uid(s));
      const sends = (title, content, wanted) => step(title, async () => { const got = await paste(content); return expect(got.sent === wanted && got.said.length === 0 && got.uploads === 0, 'wrong text', { wanted, ...got }); });
      await sends('Ctrl+Shift+V types the copied files as paths: in order, quoted only where needed, no Enter, no upload', { files: ['C:\\a b.txt', 'D:\\c.txt'] }, "'/mnt/c/a b.txt' /mnt/d/c.txt");
      await shot('files');
      await sends('the order is the one on the clipboard, and the same file twice stays twice', { files: ['D:\\z.txt', 'C:\\a.txt', 'D:\\z.txt'] }, '/mnt/d/z.txt /mnt/c/a.txt /mnt/d/z.txt');
      await step('Chinese names and paths over 260 characters arrive whole', async () => {
        const long = 'C:\\' + Array.from({ length: 9 }, (_, i) => 'folder-' + i + '-' + 'x'.repeat(30)).join('\\') + '\\end.txt';
        const got = await paste({ files: ['D:\\文档\\报告.txt', long] });
        return expect(got.sent.replaceAll("'", '') === '/mnt/d/文档/报告.txt ' + long.replace('C:', '/mnt/c').replaceAll('\\', '/'), 'a path was changed', got);
      });
      await sends('with files and text on the clipboard the files are typed', { files: ['C:\\c.txt'], text: 'not this' }, '/mnt/c/c.txt');
      await sends('without files the text is typed', { text: 'plain words' }, 'plain words');
      await step('an empty clipboard only says so', async () => { const got = await paste({}); return expect(got.sent === '' && same(got.said, ['剪贴板中没有文本']), 'wrong reaction', got); });
    });
    receipt.unverified.push('files: the paths were put on the clipboard by Windows itself, not copied in Explorer; ordinary Ctrl+V was not repeated here');
  } },

  image: { skip: needs(1), hosts: () => [local(), paired([first])], known: ([a]) => [a], async run({ app, step, shot, hosts: [a, b] }) {
    const before = await app.savedDevices(), dir = join(out, 'image-codes');
    mkdirSync(dir);
    const save = (name, data) => { const path = join(dir, name); writeFileSync(path, data); return path; };
    const refused = {
      'no code': save('none.png', png(300, 300)),
      'two different codes': save('two.png', codes(payload(b), payload(b, { name: 'Another' }))),
      'a code without a host id': save('no-id.png', codes(payload(b, { host_id: undefined }))),
      'a code that is not a pairing': save('other.png', codes('https://example.com/')),
      'a file that is not an image': save('text.png', 'not an image'),
      'a file over 20 MiB': save('heavy.png', Buffer.concat([codes(payload(b)), Buffer.alloc(21 << 20)])),
      'an image over 40 million pixels': save('wide.png', png(8000, 5100)),
    };
    for (const [title, path] of Object.entries(refused)) {
      await step(title + ' is refused in the form and pairs nothing', async () => {
        await importImage(app, path);
        await until(async () => (await ask(app, 'dialog'))?.includes(NO_QR), 'the refusal', 8000);
        const got = { devices: (await app.savedDevices()).length, asked: b.visits.length };
        await shot('image-refused');
        await leaveDialog(app);
        return expect(got.devices === before.length && got.asked === 0, 'something was paired', got);
      });
      await leaveDialog(app);
    }
    const saved = async () => (await app.savedDevices()).filter((d) => d.hostId === PAIRED);
    let id;
    await step('one good code pairs the host at once: form closed, saved, connected, sessions listed', async () => {
      await importImage(app, save('good.png', codes(payload(b))));
      const mine = await until(async () => { const d = await saved(); return b.conns.size && d.length ? d : null; }, 'the host to be paired', 10000);
      id = mine[0].id;
      await app.click({ space: 'all' });
      const rows = await until(async () => { const r = (await app.rows()).filter((x) => x.key.startsWith(id + '::')); return r.length ? r : null; }, 'its sessions', 8000);
      await shot('image-paired');
      return expect(mine.length === 1 && mine[0].name === 'Paired Box' && mine[0].url === b.url(first) && !(await app.call('dialog')).length && provedFirst(b).length === 0, 'not paired as agreed', { saved: mine.map(({ token, ...d }) => d), rows, early: provedFirst(b) });
    });
    await step('the same host with a new token updates its one entry', async () => {
      await leaveDialog(app);
      b.token = 'e2e-rotated';
      const mark = b.mark();
      await importImage(app, save('again.png', codes(payload(b))));
      await until(() => b.since(mark, 'auth').some((f) => f.payload.ok), 'the new token to be used', 10000);
      const mine = await saved();
      await openDevices(app);
      const lines = await app.eval("[...document.querySelectorAll('div.dp-row')].filter((e) => e.textContent.includes('Paired Box')).length");
      await app.press({ x: 900, y: 400 });
      return expect(mine.length === 1 && mine[0].id === id && mine[0].token === b.token && lines === 1, 'a second entry, or not updated', { entries: mine.length, sameId: mine[0]?.id === id, lines });
    });
    await step('pasting pairing text fills the name too and offers no list of addresses', async () => {
      await leaveDialog(app); await openAddDevice(app);
      await ask(app, 'paste', '#add-url', payload(b, { candidates: [b.url(first), 'ws://192.168.77.5:' + b.port + '/ws'] }));
      await sleep(300);
      const got = { name: await ask(app, 'value', '#add-name'), url: await ask(app, 'value', '#add-url'), filled: !!(await ask(app, 'value', '#add-token')), list: await app.call('has', '#add-cand') };
      await leaveDialog(app);
      return expect(got.name === 'Paired Box' && got.url === b.url(first) && got.filled && !got.list, 'filled wrongly', got);
    });
  } },

  export: { hosts: () => [local()], async run({ app, step, shot, hosts: [a] }) {
    const SAVE = '保存二维码', s = a.named('alpha-1'), dir = join(out, 'export-files');
    mkdirSync(dir);
    const path = join(dir, 'Corral-Pairing.png'), files = () => readdirSync(dir);
    const press = async () => { await until(async () => (await ask(app, 'button', SAVE))?.disabled === false, 'a usable save button'); const from = await ask(app, 'now'); await app.click({ css: '[role=dialog] button', text: SAVE }); return from; };
    let text;
    await show(app, a.uid(s));
    await step('the save button cannot be used before a code is shown, and can after', async () => {
      await openDevices(app);
      await app.click({ css: '.dp-pair' });
      await until(async () => (await app.call('dialog')).includes('配对移动端'), 'the pairing dialog');
      const early = { code: await app.call('has', 'svg.pair-qr'), button: await ask(app, 'button', SAVE) };
      if (await app.call('has', '#pair-host')) { await app.click({ css: '#pair-host' }); await app.insert('192.168.77.5'); }
      await until(() => app.call('has', 'svg.pair-qr'), 'the code');
      const late = await ask(app, 'button', SAVE);
      await shot('export');
      return expect(!early.code && (!early.button || early.button.disabled) && late && !late.disabled, 'wrong button', { early, late });
    });
    await borrowClipboard(async () => { await app.click({ css: '.pair-actions button', text: '复制配对链接 / Token' }); await sleep(400); text = (await desktop.clipboard()).text; });
    await step('cancelling writes nothing and says nothing; the terminal went on meanwhile', async () => {
      await sleep(3000);
      const from = await press();
      await sleep(1200);
      a.output(s.ref, '\r\nSTILL-ALIVE');
      const alive = await until(async () => (await ask(app, 'screen', a.uid(s)))?.includes('STILL-ALIVE'), 'output behind the dialog').catch(() => false);
      const { proposed } = await desktop.saveDialog(app);
      await sleep(700);
      const got = { proposed, alive, files: files(), said: (await ask(app, 'messages')).filter((m) => m.at >= from && m.text), open: (await app.call('dialog')).includes('配对移动端') };
      return expect(/^Corral-Pairing(\.png)?$/.test(got.proposed) && alive && got.files.length === 0 && got.said.length === 0 && got.open, 'cancel left a trace', got);
    });
    await step('saving writes one picture with exactly the text of the dialog, readable by this user only', async () => {
      const from = await press();
      await desktop.saveDialog(app, path);
      await messageAfter(app, from, '二维码已保存');
      const got = { files: files(), picture: holds(path, text), access: await desktop.access(path) };
      const { me, closed, rules } = got.access;
      return expect(same(got.files, ['Corral-Pairing.png']) && got.picture.ok && closed && rules.length === 1 && rules[0].who === me && rules[0].kind === 'Allow' && !rules[0].inherited, 'not saved as agreed', got);
    });
    await step('a file that cannot be replaced is left as it was, with a message and no half-written file', async () => {
      const old = readFileSync(path), letGo = await desktop.hold(path);
      try {
        const from = await press();
        const { replaced } = await desktop.saveDialog(app, path);
        await messageAfter(app, from, '保存二维码失败');
        return expect(replaced && readFileSync(path).equals(old) && same(files(), ['Corral-Pairing.png']), 'the old file or a leftover is wrong', { replaced, files: files() });
      } finally { await letGo(); }
    });
    await step('that picture has no host id, so importing it is refused', async () => {
      await leaveDialog(app);
      const before = (await app.savedDevices()).length;
      expect(!JSON.parse(text).host_id, 'the fixture has a host id', null);
      await importImage(app, path);
      await until(async () => (await ask(app, 'dialog'))?.includes(NO_QR), 'the refusal', 8000);
      return expect((await app.savedDevices()).length === before, 'it was paired', null);
    });
  } },

  nearby: {
    skip: () => needs(1)() ?? (honoursNearbyFile(options.exe) ? null : 'this build does not know CORRAL_NEARBY_FIXTURE and would search the real network'),
    hosts: () => [
      local(),
      paired([first]),
      new Host({ id: 'near', name: 'Nearby Box', port: ports[2], hostId: NEARBY, addresses: addresses.slice(0, 2), sessions: [session(1, 'near-1', '/srv/near')] }),
      new Host({ id: 'liar', name: 'Lying Box', port: ports[3], hostId: 'E2ELYINGHOST00000000000003', addresses: [first], sessions: [] }),
    ],
    known: ([a, b]) => [a, b],
    env: ([, b, near, liar]) => ({ CORRAL_NEARBY_FIXTURE: sightings('nearby', [
      { host: near.addresses[0], port: near.port, advertisedHostId: NEARBY, source: 'lan' },
      { host: near.addresses.at(-1), port: near.port, advertisedHostId: null, source: 'tailscale', delayMs: 300 },
      { host: first, port: b.port, advertisedHostId: PAIRED, source: 'lan' },
      { host: first, port: liar.port, advertisedHostId: 'E2ESOMEONEELSE000000000004', source: 'lan' },
      { host: first, port: debugPort, advertisedHostId: 'E2ENOTACORRALHOST00000005', source: 'lan' },
    ]) }),
    async run({ app, step, shot, hosts: [, b, near, liar] }) {
      const all = async () => (await app.savedDevices()).length, before = await all();
      const connect = () => app.click({ css: '[role=dialog] button', text: '连接' });
      await step('nobody is looked for until the user asks', async () => { await sleep(1500); return expect(near.visits.length + liar.visits.length === 0, 'someone was asked', { near: near.visits, liar: liar.visits }); });
      await step('two hosts are offered: one line per host, both sources named, the false and the silent one left out', async () => {
        await openNearby(app);
        await until(async () => (await ask(app, 'dialog')).includes('找到 2 台主机 · 选择一台以连接'), 'two hosts', 6000).catch(() => {});
        await sleep(800);
        const got = { text: await ask(app, 'dialog'), near: await ask(app, 'count', 'Nearby Box'), paired: await ask(app, 'count', 'Paired Box'), marks: await ask(app, 'count', '已配对'), away: await ask(app, 'count', 'Tailscale') };
        await shot('nearby');
        return expect(got.text.includes('找到 2 台主机 · 选择一台以连接') && got.text.includes('局域网') && !got.text.includes('Lying Box') && got.near === 1 && got.paired === 1 && got.marks === 1 && (addresses.length < 2 || got.away === 1), 'wrong list', got);
      });
      if (addresses.length < 2) receipt.unverified.push('nearby: one host seen at two addresses; this computer has only one private address');
      await step('a host that is not paired asks for its token, and cannot be connected without', async () => {
        await app.press(await until(() => ask(app, 'word', 'Nearby Box'), 'the line of the host')); await sleep(300);
        const got = { field: await app.call('has', '[role=dialog] input[type=password]'), hint: await app.eval("document.querySelector('[role=dialog] input[type=password]')?.placeholder"), button: await ask(app, 'button', '连接') };
        return expect(got.field && got.hint === '粘贴主机的配对 Token' && got.button?.disabled, 'wrong form', got);
      });
      await step('a wrong token is refused before any connection; nothing is saved and the dialog stays', async () => {
        await app.click({ css: '[role=dialog] input[type=password]' });
        await app.insert('wrong-token');
        await connect();
        await until(async () => (await ask(app, 'dialog'))?.includes('配对 Token 不正确，或该地址不是这台主机。'), 'the refusal', 12000);
        await shot('nearby-wrong-token');
        return expect(via(near, 0, 'socket').length === 0 && await all() === before, 'it went further', { sockets: via(near, 0, 'socket'), devices: await all() });
      });
      await step('the right token pairs it once, connects and closes the dialog', async () => {
        await app.eval("document.querySelector('[role=dialog] input[type=password]').select()");
        await app.insert(near.token);
        await connect();
        await until(() => near.conns.size > 0, 'the connection', 12000);
        await until(async () => !(await app.call('dialog')).length, 'the dialog to close');
        const mine = (await app.savedDevices()).filter((d) => d.hostId === NEARBY);
        await app.click({ space: 'all' });
        await until(async () => (await app.rows()).some((r) => r.key.startsWith(mine[0]?.id + '::')), 'its sessions', 8000);
        const urls = [mine[0].url, ...(mine[0].routes ?? [])];
        return expect(mine.length === 1 && await all() === before + 1 && same(urls, near.addresses.map((ip) => near.url(ip))) && provedFirst(near).length === 0, 'not paired as agreed', { entries: mine.length, urls, early: provedFirst(near) });
      });
      await step('a host that is already paired needs no token and gets no second entry', async () => {
        await leaveDialog(app);
        await toggleDevice(app, 'Paired Box');
        await until(() => b.conns.size === 0, 'the paired host to disconnect');
        await openNearby(app);
        await app.press(await until(() => ask(app, 'word', 'Paired Box'), 'the paired host', 8000)); await sleep(300);
        const field = await app.call('has', '[role=dialog] input[type=password]');
        await connect();
        await until(() => b.conns.size > 0, 'it to connect again', 12000);
        return expect(!field && await all() === before + 1, 'asked for a token or saved twice', { field, devices: await all() });
      });
      await step('the false host was only asked who it is', async () => expect(liar.visits.length > 0 && liar.visits.every((v) => v.path === '/pair/whoami'), 'it was asked nothing, or more', liar.visits));
    },
  },

  nearbyEmpty: {
    skip: () => (honoursNearbyFile(options.exe) ? null : 'this build does not know CORRAL_NEARBY_FIXTURE and would search the real network'),
    hosts: () => [local()], env: () => ({ CORRAL_NEARBY_FIXTURE: join(out, 'no-such-file.json') }),
    async run({ app, step, shot }) {
      await step('with the file missing it searches for six seconds, then finds none, and the network stays quiet', async () => {
        const watched = desktop.network(app, 11000), opened = await openNearby(app);
        await sleep(400);
        const early = await ask(app, 'dialog');
        await until(async () => (await ask(app, 'dialog'))?.includes('未找到可用的主机'), 'the end of the search', 12000);
        const after = await ask(app, 'now') - opened, network = await watched;
        await shot('nearby-none');
        const got = { searching: early.includes('正在搜索局域网与 Tailscale 上的 Corral 主机…'), after, network };
        return expect(got.searching && after > 5000 && after < 8000 && !network.udp.some((u) => u.endsWith(':5353')) && !network.programs.some((p) => /tailscale/i.test(p)), 'not as agreed', got);
      });
    },
  },

  routes: { skip: needs(2), hosts: () => [local(), paired([first, second])], async run({ app, step, shot, hosts: [, b] }) {
    const s = b.named('paired-1');
    await step('the first route wins alone, and proves itself before it is given the token', async () => {
      await show(app, b.uid(s)); await lives(app, b, s, first);
      const got = { sockets: via(b, 0, 'socket'), early: provedFirst(b) };
      return expect(got.sockets.every((ip) => ip === first) && got.early.length === 0, 'another route was used, or no proof', got);
    });
    await step('when that route is lost the same terminal goes on over the other', async () => {
      const mark = b.mark(); await b.shut(first); await lives(app, b, s, second, mark);
      b.output(s.ref, '\r\nOVER-SECOND');
      await until(async () => (await ask(app, 'screen', b.uid(s)))?.includes('OVER-SECOND'), 'output over the other route');
      await shot('routes');
      return expect(same(await app.paneUids(), [b.uid(s)]) && provedFirst(b).length === 0, 'the pane changed, or no proof', { panes: await app.paneUids(), early: provedFirst(b) });
    });
    await step('and back again when the other one is lost', async () => { const mark = b.mark(); await b.open(first); await b.shut(second); await lives(app, b, s, first, mark); });
    await step('with every route gone it keeps trying, and comes back by itself', async () => {
      await b.shut(first); await sleep(4000);
      const mark = b.mark(); await b.open(second); await lives(app, b, s, second, mark);
    });
    receipt.unverified.push('routes: sending a picture over the route in use; both routes are on this computer, so a real change of network was not seen');
  } },

  impostor: { skip: needs(2), hosts: () => [local(), paired([second]), impostor(first, ports[1])], known: ([a, b]) => [a, { device: { ...b.device, url: b.url(first), routes: [b.url(second)] } }], async run({ app, step, shot, hosts: [, b, fake] }) {
    const s = b.named('paired-1');
    const untouched = () => expect(fake.visits.some((v) => v.path === '/pair/identify') && via(fake, 0, 'socket').length === 0 && leaks(fake).length === 0, 'the false host got more than a question', fake.visits);
    await step('a false host on the first route is asked for proof, gets neither a connection nor the token, and the real one is used', async () => { await show(app, b.uid(s)); await lives(app, b, s, second); return untouched(); });
    await step('with only the false host left there is still no connection and no token', async () => {
      const from = fake.visits.length; await b.shut(second); await sleep(9000); await shot('impostor');
      expect(fake.visits.length > from, 'it stopped trying', null);
      return untouched();
    });
    await step('the real host is used again as soon as it is back', async () => { const mark = b.mark(); await b.open(second); await lives(app, b, s, second, mark); return untouched(); });
  } },

  learn: { skip: needs(2), hosts: () => [local(), paired([second], { announced: [first, second] }), impostor(first, ports[1])], known: ([a, b]) => [a, b], async run({ app, step, hosts: [, b, fake] }) {
    const s = b.named('paired-1');
    const urls = async () => { const d = (await app.savedDevices()).find((x) => x.hostId === PAIRED); return sorted([d.url, ...(d.routes ?? [])]); };
    await step('an address the host names is not kept when someone else answers there', async () => {
      await show(app, b.uid(s)); await lives(app, b, s, second);
      await until(() => fake.visits.some((v) => v.path === '/pair/identify'), 'the new address to be asked for proof', 10000);
      await sleep(1200);
      return expect(same(await urls(), [b.url(second)]) && via(fake, 0, 'socket').length === 0 && leaks(fake).length === 0, 'the false address was kept', { urls: await urls(), visits: fake.visits });
    });
    await step('it is kept once the host itself answers there, without disturbing the connection, and is used when needed', async () => {
      await fake.stop(); await b.open(first);
      b.drop();
      await until(async () => (await urls()).length === 2, 'the address to be saved', 20000);
      const link = [...b.conns].map((c) => c.via); await sleep(800);
      expect(same(link, [...b.conns].map((c) => c.via)) && link.length === 1, 'the connection was replaced', { link, now: [...b.conns].map((c) => c.via) });
      const [now] = link, other = now === first ? second : first, mark = b.mark();
      await b.shut(now); await lives(app, b, s, other, mark);
      return urls();
    });
  } },

  wheel: { hosts: () => [local([session(1, 'normal', APP), session(2, 'fullscreen', APP), session(3, 'mouse', APP)])], async run({ app, step, shot, hosts: [a] }) {
    const plain = a.screen;
    a.screen = (s, rows, cols) => ({ fullscreen: '\x1b[?1049h', mouse: '\x1b[?1000h\x1b[?1006h' }[s?.name] ?? '') + plain(s, rows, cols);
    a.onHistory = (p) => ({ from: p.from_line, count: p.count, text: Array.from({ length: p.count }, (_, i) => 'older line ' + (p.from_line + i)).join('\n') });
    const sent = (mark, type, s) => a.since(mark, type).filter((f) => f.payload.ref === s.ref).map((f) => f.payload);
    const normal = a.named('normal');
    let page;
    await step('scrolling down asks for no history', async () => {
      await show(app, a.uid(normal)); await sleep(600);
      const mark = a.mark(); await app.wheel(await app.point({ pane: a.uid(normal) }), 120); await sleep(700);
      return expect(sent(mark, 'scrollback', normal).length === 0 && !(await app.call('has', '.terminalpane-history')), 'history came', a.since(mark));
    });
    await step('one real wheel turn up at the top scrolls the host and opens one page of history', async () => {
      const rows = a.log.filter((f) => ['subscribe', 'resize'].includes(f.type) && f.payload.ref === normal.ref).at(-1).payload.rows, mark = a.mark();
      page = Math.max(50, rows * 2);
      await app.wheel(await app.point({ pane: a.uid(normal) }), -120);
      await until(() => app.call('has', '.terminalpane-history'), 'the history panel').catch(() => {});
      await sleep(500); await shot('wheel');
      const got = { rows, wheel: sent(mark, 'scroll_wheel', normal), asked: sent(mark, 'scrollback', normal), panel: await app.eval("document.querySelector('.terminalpane-history')?.innerText.slice(0, 200) ?? null") };
      return expect(got.wheel.length > 0 && got.wheel.every((p) => p.delta < 0) && got.asked.length === 1 && got.asked[0].from_line === -page && got.asked[0].count === page && got.panel?.includes('older line'), 'wrong requests', got);
    });
    await step('quick turns ask once; after a rest the next page is asked for', async () => {
      await sleep(700);
      const mark = a.mark(), p = await app.point({ pane: a.uid(normal) });
      for (let i = 0; i < 3; i += 1) await app.wheel(p, -120);
      await sleep(250);
      const quick = sent(mark, 'scrollback', normal).map((r) => r.from_line);
      await sleep(500); await app.wheel(p, -120); await sleep(500);
      const got = { quick, after: sent(mark, 'scrollback', normal).map((r) => r.from_line) };
      return expect(same(got.quick, [-2 * page]) && same(got.after, [-2 * page, -3 * page]), 'wrong pages', got);
    });
    for (const name of ['fullscreen', 'mouse']) await step('no history when the program is ' + (name === 'mouse' ? 'using the mouse' : 'on the full screen'), async () => {
      const s = a.named(name); await show(app, a.uid(s)); await sleep(500);
      const mark = a.mark(); await app.wheel(await app.point({ pane: a.uid(s) }), -120); await sleep(800);
      return expect(sent(mark, 'scrollback', s).length === 0, 'history was asked for', a.since(mark));
    });
  } },

  merge: { hosts: () => [
    local([session(1, 'a-1', APP), session(2, 'a-2', APP), session(3, 'other-1', OTHER)]),
    new Host({ id: 'hostb', name: 'Host B', port: ports[1], sessions: [session(1, 'b-1', APP, { activity: 'working' }), session(2, 'b-2', APP), session(3, 'b-3', APP), session(4, 'far-1', FAR)] }),
  ], async run({ app, step, shot, hosts: [a, b] }) {
    const inApp = (...hosts) => sorted(hosts.flatMap((h) => h.sessions.filter((s) => s.cwd === APP).map((s) => h.uid(s))));
    const keys = async () => sorted((await app.rows()).map((r) => r.key));
    const lists = async (wanted) => { await until(async () => same(await keys(), wanted), 'the sessions').catch(() => {}); return expect(same(await keys(), wanted), 'wrong sessions', await keys()); };
    await step('one folder on two hosts is one line with the counts added up; equal endings stay apart', async () => {
      await firstPane(app); await until(async () => (await app.rows()).length === 7, 'both hosts', 8000).catch(() => {});
      const got = (await app.spaces()).map(({ key, name, total }) => ({ key, name, total })), one = got.filter((s) => s.name === got.find((x) => x.key === APP)?.name);
      const working = await ask(app, 'working', APP);
      await shot('merge');
      return expect(same(sorted(got.map((s) => s.key)), sorted(['all', 'fav', APP, OTHER, FAR])) && one.length === 1 && one[0].total === '5' && working === '1' && got.find((s) => s.key === OTHER).name !== got.find((s) => s.key === FAR).name, 'wrong folders', { got, working });
    });
    await step('choosing it lists the sessions of both hosts and follows it on both', async () => {
      await app.click({ space: 'all' }); await sleep(300);
      const marks = [a.mark(), b.mark()];
      await app.click({ space: APP }); await lists(inApp(a, b));
      const asked = [a, b].map((h, i) => h.since(marks[i], 'level2_subscribe').map((f) => f.payload.workspace));
      return expect(asked.every((w) => same(w, [APP])), 'not followed on both', asked);
    });
    await step('unchecking one host keeps the line and the choice; checking it again only adds that host', async () => {
      await toggleDevice(app, 'Host B'); await lists(inApp(a));
      const alone = { selected: await selectedSpace(app), total: (await app.spaces()).find((s) => s.key === APP)?.total }, marks = [a.mark(), b.mark()];
      await toggleDevice(app, 'Host B'); await lists(inApp(a, b)); await sleep(500);
      const asked = [a, b].map((h, i) => h.since(marks[i], 'level2_subscribe').length);
      return expect(alone.selected === APP && alone.total === '2' && await selectedSpace(app) === APP && same(asked, [0, 1]), 'line, choice or following is wrong', { alone, asked });
    });
    const made = async (title, view, target, bystander, anchors) => step(title, async () => {
      await show(app, view); await sleep(500);
      const marks = [target.mark(), bystander.mark()]; let request = null;
      target.onCreate = (p) => { request = p; target.broadcast('create_agent_result', { req_id: p.req_id, ok: false, reason: 'launch_failed' }); };
      await createFrom(app, APP, 'made');
      await until(() => target.since(marks[0], 'create_agent').length > 0, 'the request to ' + target.name).catch(() => {});
      await sleep(400); await leaveDialog(app);
      const got = { request, elsewhere: bystander.since(marks[1], 'create_agent').length };
      return expect(request?.workspace === APP && anchors.includes(request.anchor_ref) && got.elsewhere === 0, 'sent to the wrong host', got);
    });
    await made('a new agent goes to the host of the session in view', b.uid(b.named('b-2')), b, a, [b.named('b-2').ref]);
    await made('with another folder in view it goes to the first host in the line', b.uid(b.named('far-1')), a, b, [a.named('a-1').ref]);
    await step('the line has one pin, kept by path', async () => {
      await app.rightClick({ space: APP }); await app.choose('固定'); await sleep(400);
      const got = { pinned: (await app.spaces()).filter((s) => s.pinned).map((s) => s.key), stored: await app.call('stored', 'corral.pinnedDirectories') };
      return expect(same(got.pinned, [APP]) && got.stored === JSON.stringify([APP]), 'wrong pin', got);
    });
    await step('a choice saved by an earlier version, with a host in it, still selects the folder and is saved the new way', async () => {
      await app.newTab(); await app.click({ space: 'all' }); // an empty tab in front, so nothing is followed after the restart
      await app.eval("localStorage.setItem('corral.selected', JSON.stringify('hostb::" + APP + "'))");
      await app.restart(); await prepare(app);
      await until(async () => (await app.spaces()).some((s) => s.key === APP || s.key.endsWith('::' + APP)), 'the folders', 15000); await sleep(800);
      const got = { selected: await selectedSpace(app), stored: await app.call('stored', 'corral.selected') };
      return expect(got.selected === APP && got.stored === JSON.stringify(APP), 'the choice was lost', got);
    });
  } },

  favourites: { hosts: () => [local(), new Host({ id: 'hostb', name: 'Host B', port: ports[1], sessions: [session(1, 'alpha-1', APP)] })], async run({ app, step, shot, hosts: [a, b] }) {
    // The same name, folder and reference on both hosts.
    const [mine, twin] = [a.uid(a.named('alpha-1')), b.uid(b.named('alpha-1'))];
    const favourites = async () => { await app.click({ space: 'fav' }); await sleep(400); return (await app.rows()).map((r) => r.key); };
    await step('a favourite is one session, not the folder and not its twin on the other host', async () => {
      await firstPane(app); await app.reveal(twin);
      await app.rightClick({ row: mine }); await app.choose('收藏');
      const got = { listed: await favourites(), total: (await app.spaces()).find((s) => s.key === 'fav').total, stored: JSON.parse(await app.call('stored', 'corral.fav')) };
      await shot('favourites');
      return expect(same(got.listed, [mine]) && got.total === '1' && got.stored.length === 1 && got.stored[0].startsWith('local::' + APP + '::'), 'wrong favourites', got);
    });
    await step('the twin can be a favourite of its own, and both outlive a restart', async () => {
      await app.click({ space: 'all' });
      await app.rightClick({ row: twin }); await app.choose('收藏');
      await app.restart(); await prepare(app);
      await until(async () => (await app.rows()).length > 0 || (await selectedSpace(app)) === 'fav', 'the list', 15000); await sleep(1000);
      const got = await favourites();
      return expect(same(sorted(got), sorted([mine, twin])), 'favourites changed', got);
    });
    await step('taking one back leaves the other', async () => {
      await app.rightClick({ row: mine }); await app.choose('取消收藏');
      const got = await favourites();
      return expect(same(got, [twin]), 'wrong favourites', got);
    });
  } },

  badge: { offline: ['hostb'], hosts: () => [local(undefined, { name: 'Local' }), new Host({ id: 'hostb', name: 'Windows 5090 · 工作站', port: ports[1], sessions: [session(1, 'beta-1', APP), session(2, 'beta-2', FAR)] })], async run({ app, step, shot, hosts: [a, b] }) {
    const badges = async () => (await ask(app, 'badges'));
    const bare = async () => { const f = await ask(app, 'folders'), names = [a.name, b.name, '5090']; return f.filter((r) => r.badge || names.some((n) => (r.text + '\n' + r.tips.join('\n')).split('\n').some((line) => line.trim() === n))); };
    await step('two hosts checked, one of them away: every session names its host in full, no folder does', async () => {
      await firstPane(app); await sleep(500); await app.click({ space: 'all' });
      const got = { rows: await badges(), folders: await bare() };
      await shot('badge-one-away');
      return expect(got.rows.length === 3 && got.rows.every((r) => r.text === 'Local' && r.tip === 'Local') && got.folders.length === 0, 'wrong marks', got);
    });
    await step('the other host is named in full too, never shortened, in the same colours and at most 64 wide', async () => {
      await b.start(); await app.click({ space: 'all' });
      await until(async () => (await badges()).length === 5, 'the other host', 30000);
      const got = { rows: await badges(), folders: await bare() }, far = got.rows.filter((r) => r.key.startsWith('hostb::'));
      await shot('badge');
      return expect(far.length === 2 && far.every((r) => r.text === b.name && r.tip === b.name) && got.rows.every((r) => r.w > 0 && r.w <= 64.5) && new Set(got.rows.map((r) => r.look)).size === 1 && got.folders.length === 0, 'wrong marks', got);
    });
    await step('with one host checked there are no marks', async () => {
      await toggleDevice(app, b.name); await until(async () => (await app.rows()).length === 3, 'the rest'); await sleep(300);
      const got = await badges();
      return expect(got.every((r) => r.text === null), 'marks remain', got);
    });
  } },

  labels: { hosts: () => [local([session(1, 'alpha-1', APP), session(2, 'alpha-2', APP), session(3, 'kept', APP), session(4, '', '/srv/deep/tail', { title: 'window title' }), session(5, '', '/', { title: 'window title' })])], async run({ app, step, shot, hosts: [a] }) {
    const u = (n) => a.uid(a.named(n)), [one, two, kept, tail, root] = a.sessions;
    const reads = async (wanted) => { await until(async () => (await activeTitle(app))?.title === wanted, 'the title').catch(() => {}); const got = await activeTitle(app); return expect(got.title === wanted && !got.tips.some((t) => /window title|工作区|\(\d+\)|（\d+）/.test(t)), 'wrong title', got); };
    await step('a tab with two panes is called after the session in focus, with no number of panes', async () => {
      await show(app, u('alpha-1')); await splitWith(app, u('alpha-2')); await app.click({ pane: u('alpha-2') }); await reads('alpha-2');
      await shot('labels-split');
      await app.click({ pane: u('alpha-1') }); return reads('alpha-1');
    });
    await step('while its host is away after a restart, a tab keeps the saved name', async () => {
      await app.openTab(a.uid(kept)); await reads('kept'); await sleep(600);
      await a.shut('127.0.0.1'); await app.restart(); await prepare(app);
      try { return await reads('kept'); } finally { await a.open('127.0.0.1'); await until(async () => (await app.rows()).length > 0, 'the sessions', 30000); }
    });
    await step('a session that never had a name is called after its folder', async () => { await app.openTab(a.uid(tail)); await shot('labels-folder'); return reads('tail'); });
    await step('at the top folder that is /', async () => { await app.openTab(a.uid(root)); return reads('/'); });
    await step('the menu of a session says 关闭 agent-cli, greyed while it is closing; closing a pane is worded as before', async () => {
      const before = (await app.menuOf({ row: u('alpha-2') })).map((i) => i.text), mark = a.mark();
      await confirmClose(app, u('alpha-2')); await until(() => a.since(mark, 'close_session').length > 0, 'the request');
      const during = (await app.menuOf({ row: u('alpha-2') }))?.find((i) => i.text === '关闭 agent-cli') ?? null, { req_id } = a.since(mark, 'close_session')[0].payload;
      a.broadcast('close_session_result', { req_id, ok: false, reason: 'unsupported_type' }); await sleep(3000);
      const panes = await app.eval("[...document.querySelectorAll('.pane-close-btn')].every((b) => b.getAttribute('aria-label') === '关闭此分屏')");
      return expect(before.includes('关闭 agent-cli') && !before.includes('关闭') && during?.disabled !== false && panes, 'wrong item', { before, during, panes });
    });

    // One close at a time: while the first is waiting, asking for another only says so, at the click.
    const SAYS = '已有关闭请求处理中';
    const waiting = async (body) => {
      const mark = a.mark(); await confirmClose(app, a.uid(one)); await until(() => a.since(mark, 'close_session').length === 1, 'the first request');
      try { return await body(); } finally { a.broadcast('close_session_result', { req_id: a.since(mark, 'close_session')[0].payload.req_id, ok: false, reason: 'unsupported_type' }); await sleep(3000); }
    };
    /** Opens the menu, then clicks at the wanted moment. Gives the moment of the click. */
    const sayAt = async (when) => {
      await app.rightClick({ row: a.uid(two) });
      const p = await app.point({ css: '.cm-item', text: '关闭 agent-cli' }); await app.move(p);
      await sleep(Math.max(0, when - Date.now())); const at = Date.now(); await app.press(p); return at;
    };
    const shownAt = async (from, ms) => { await sleep(Math.max(0, from + ms - Date.now())); return await ask(app, 'message') === SAYS; };
    await step('a message outlives a change of tab, and still goes after two and a half seconds', () => waiting(async () => {
      const from = await sayAt(0), first_ = await shownAt(from, 300);
      await app.click({ tab: (await strip(app)).find((t) => !t.active).id });
      const got = { first: first_, switched: await shownAt(from, 1200), late: await shownAt(from, 2150), gone: !(await shownAt(from, 3000)) };
      return expect(got.first && got.switched && got.late && got.gone, 'wrong time', got);
    }));
    await step('the same message again at the second second stays until four and a half', () => waiting(async () => {
      const from = await sayAt(0), again = await sayAt(from + 2000);
      const got = { again: again - from, at3: await shownAt(from, 3000), late: await shownAt(again, 2150), gone: !(await shownAt(again, 3000)) };
      return expect(got.again < 2300 && got.at3 && got.late && got.gone, 'wrong time', got);
    }));
  } },
};

/* ——— run ——— */

const receipt = new Receipt({ commit: options.commit, stage: 3, addresses: addresses.length });
const wanted = arg('only') ? arg('only').split(',') : Object.keys(cases);
try {
  if (!options.out || !options.commit || wanted.some((name) => !cases[name])) throw new Error('usage: see the top of this file');
  if (existsSync(out)) throw new Error('the output folder already exists: ' + out);
  if ([debugPort, ...ports].some((p) => !Number.isInteger(p) || p < 1025 || p > 65535 || p === 9900)) throw new Error('bad port');
  if (addresses.some((ip) => !ownAddresses().includes(ip))) throw new Error('--addresses takes private addresses of this computer only');
  assertIsolated(options);
  mkdirSync(out, { recursive: true });
} catch (error) {
  console.error('NOT RUN: ' + error.message);
  process.exit(2);
}

const untested = [];
for (const name of wanted) {
  const { hosts: make, run, skip, known = (hosts) => hosts, env, offline = [] } = cases[name];
  const reason = skip?.();
  if (reason) { untested.push('NOT TESTED ' + name + ' — ' + reason); receipt.unverified.push(name + ': ' + reason); console.log(untested.at(-1)); continue; }
  const hosts = make();
  const app = new App({ ...options, debugPort, profile: join(out, 'profile-' + name), devices: known(hosts).map((h) => h.device), env: env?.(hosts) });
  const step = (title, body) => receipt.step(name + ' · ' + title, body);
  let ready = false;
  try {
    ready = await step('the app starts on its test hosts', async () => {
      for (const host of hosts) if (!offline.includes(host.id)) await host.start();
      await app.start();
      await prepare(app);
      await until(async () => (await app.rows()).length > 0, 'the session list', 15000);
      receipt.meta.environment ??= await app.environment();
    });
    if (ready) await run({ app, step, shot: (file) => app.shot(join(out, file + '.png')), hosts });
  } catch (error) {
    receipt.steps.push({ name: name + ' · stopped', ok: false, error: error.message });
    console.log('FAIL ' + name + ' · stopped — ' + error.message);
  } finally {
    if (ready) {
      await step('no page error, and port 9900 was never contacted', async () => {
        const bad = app.sockets.filter((url) => new URL(url).port === '9900');
        return expect(app.errors.length === 0 && bad.length === 0, 'unexpected', { errors: app.errors, bad });
      });
    }
    await app.shot(join(out, name + '-end.png')).catch(() => {});
    await app.dispose().catch((error) => receipt.steps.push({ name: name + ' · clean-up', ok: false, error: error.message }));
    for (const host of hosts) await host.stop();
  }
}
const failed = receipt.write(join(out, 'win-parity-s3.json'));
writeFileSync(join(out, 'summary.txt'), [...receipt.steps.map((s) => (s.ok ? 'PASS ' : 'FAIL ') + s.name + (s.ok ? '' : ' — ' + s.error)), ...untested].join('\n') + '\n');
console.log(receipt.steps.length - failed + ' passed, ' + failed + ' failed, ' + untested.length + ' not tested');
process.exit(failed ? 1 : untested.length ? 3 : 0);
