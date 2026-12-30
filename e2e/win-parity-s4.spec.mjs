#!/usr/bin/env node
/**
 * Stage 4 parity with the Mac app (conversation view, usage), in the real
 * Windows window, against the shipped service and real Pi sessions.
 *
 *   node e2e/win-parity-s4.spec.mjs --exe <corral-desktop.exe> \
 *     --bundle com.corral.desktop.test.<id> --commit <sha> --out <new folder> \
 *     --rootfs <ubuntu-24.04 root file system.tar.gz> \
 *     [--runtime <src-tauri/resources>] \
 *     [--previous <resources of 0.1.18> --previous-version 0.1.18+wsl-eb28663d-v2] \
 *     [--only service,plain,view,fresh,compose,controls,manage,usage,upgrade] \
 *     [--debug-port 34043] [--host-port 34045]
 *
 * Run it in a signed-in desktop session. Requirements for the app folder are in
 * harness.mjs, for the machine side in win-parity-s4-lab.mjs. It builds the
 * disposable WSL distro "corral-parity-s4", downloads tmux, Node and Pi into it,
 * and unregisters it at the end. It uses five ports from --host-port on; the
 * service and its model live in a private network that holds loopback only.
 *
 * "service" asks the service directly, without the app: when it fails, the
 * later cases say nothing about the app. "plain" uses a scripted host that has
 * no conversations. All others work the window with page-level pointer and keys,
 * enter the conversation by the terminal's right-click menu, and judge what the
 * user reads, what the app sent and what Pi's model was asked.
 *
 * Links are never opened. The save dialog is answered through UI Automation
 * by the Stage 3 harness; without that harness, exporting is not tested.
 *
 * Exit 0: all passed. 1: a check failed. 2: wrong usage or unsafe environment.
 * 3: nothing failed, but something could not be tested.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import WebSocket from 'ws';
import * as harness from './harness.mjs';
import { Gate, Lab } from './win-parity-s4-lab.mjs';

const { App, Host, Receipt, assertIsolated, expect, session, sleep, until } = harness;
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const options = { exe: arg('exe'), bundle: arg('bundle'), commit: arg('commit'), out: arg('out') };
const debugPort = Number(arg('debug-port', '34043'));
const [gatePort, controlPort, plainPort, servicePort, modelPort] = [0, 1, 2, 3, 4].map((n) => Number(arg('host-port', '34045')) + n);
const out = resolve(options.out ?? '.');

const TO_GUI = '切换为 GUI 模式', ACTIONS = '会话操作', BOTH = ['conversation_v1', 'conversation_window_v1'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const receipt = new Receipt({ commit: options.commit, stage: 4 });
const untested = [];
const cannot = (what, why) => { untested.push('NOT TESTED ' + what + ' — ' + why); receipt.unverified.push(what + ': ' + why); console.log(untested.at(-1)); };
/** Later steps of a case are meaningless without this one. */
const must = async (passed) => { if (!await passed) throw new Error('the rest of this case needs the step above'); };

/* ——— the machine side ——— */

const lab = new Lab({ out, rootfs: arg('rootfs'), runtime: arg('runtime'), previous: arg('previous'), previousVersion: arg('previous-version', '0.1.18+wsl-eb28663d-v2') });
const gate = new Gate(lab, gatePort, servicePort), control = new Gate(lab, controlPort, modelPort);
let service;
const look = async (path) => (await fetch('http://127.0.0.1:' + controlPort + path)).json();
/** What Pi's model was asked in a chat, oldest first. */
const asked = async (text) => (await look('/seen')).filter((r) => r.chat && !r.afterTool && (text === undefined || r.text.includes(text)));

/** A client of the service with no app in between. */
class Client {
  async open() {
    this.frames = [];
    this.ws = new WebSocket('ws://127.0.0.1:' + gatePort + '/ws');
    this.ws.on('error', () => {});
    this.ws.on('message', (raw, binary) => { if (!binary) this.frames.push(JSON.parse(String(raw))); });
    this.send('auth', { token: service.token, capabilities: BOTH });
    this.ack = await this.next('auth_ack');
    return this;
  }
  async send(type, payload) { if (this.ws.readyState === 0) await new Promise((r) => this.ws.once('open', r)); this.ws.send(JSON.stringify({ v: 1, type, payload })); }
  next(type, fits = () => true, ms = 20000) { return until(() => this.frames.find((f) => f.type === type && fits(f.payload))?.payload, type + ' from the service', ms); }
  /** Every session the service lists, keyed by the name of its folder. */
  async sessions() {
    this.frames = [];
    await this.send('list', { req_id: 1 });
    const { workspaces } = await this.next('listing');
    return Object.fromEntries((workspaces ?? []).flatMap((w) => w.sessions.map((s) => [w.cwd.split('/').at(-1), { ...s, cwd: w.cwd }])));
  }
  async command(ref, command, ms) {
    const id = 'direct-' + (this.count = (this.count ?? 0) + 1);
    await this.send('conversation_command', { ref, id, command });
    return (await this.next('conversation_event', (p) => p.event.type === 'response' && p.event.id === id, ms)).event;
  }
  close() { this.ws.terminate(); }
}
async function direct(run) { const client = await new Client().open(); try { return await run(client); } finally { client.close(); } }
const stats = (ref) => direct(async (c) => { await c.send('conversation_subscribe', { ref }); await c.next('conversation_ready'); return (await c.command(ref, { type: 'get_session_stats' })).data; });
const upload = async (name, mime, body) => { const form = new FormData(); form.append('file', new Blob([body], { type: mime }), name); const r = await fetch('http://127.0.0.1:' + gatePort + '/upload', { method: 'POST', headers: { authorization: 'Bearer ' + service.token }, body: form }); return { status: r.status, text: await r.text() }; };

/* ——— files to send ——— */

const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const NOTE = Buffer.from('parity note 你好\n', 'utf8');
function files() {
  const dir = join(out, 'files');
  if (!existsSync(dir)) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'parity-picture.png'), PICTURE);
    writeFileSync(join(dir, 'parity-note.txt'), NOTE);
    writeFileSync(join(dir, 'parity-heavy.bin'), Buffer.alloc((20 << 20) + 1, 7));
  }
  return Object.fromEntries(['picture.png', 'note.txt', 'heavy.bin'].map((n) => [n.split('.')[0], join(dir, 'parity-' + n)]));
}

/* ——— page probes: read only ——— */

const PROBES = String.raw`(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const all = (css, root = document) => [...root.querySelectorAll(css)].filter(seen);
  const hint = (el) => el.getAttribute('placeholder') ?? el.getAttribute('aria-placeholder') ?? el.getAttribute('data-placeholder') ?? '';
  const name = (el) => (el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim() || el.textContent.trim() || el.title || hint(el)).trim();
  const CONTROLS = 'button,a,input,textarea,select,summary,[role=button],[role=tab],[role=menuitem],[role=menuitemradio],[role=option],[role=radio],[role=switch],[role=textbox],[contenteditable=true],.cm-item';
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const dialog = () => all('[role=dialog],[role=alertdialog]').at(-1);
  const top = () => dialog() ?? document;
  const controls = (text, part, root = document) => all(CONTROLS, root).filter((el) => (part ? name(el).includes(text) : name(el) === text || el.textContent.trim() === text || el.title === text));
  const log = () => all('[role=log]').at(-1) ?? null;
  const scroller = () => { const l = log(); if (!l) return null; for (let el = l; el && !el.matches('.pane-host'); el = el.parentElement) if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el; return all('*', l).find((el) => el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) ?? l; };
  const smallest = (text, root) => all('*', root).filter((el) => el.textContent.includes(text) && ![...el.children].some((c) => c.textContent.includes(text)));
  const composer = () => all('textarea,[role=textbox],[contenteditable=true],input').find((el) => hint(el).startsWith('发送消息')) ?? null;
  window.__s4 = {
    control: (text, part, inDialog) => { const el = controls(text, part, inDialog ? top() : document)[0]; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const b = box(el), x = b.x + b.w / 2, y = b.y + b.h / 2, hit = document.elementFromPoint(x, y); return { ...b, cx: x, cy: y, name: name(el), text: el.textContent.trim(), disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', on: [el.getAttribute('aria-selected'), el.getAttribute('aria-checked'), el.getAttribute('aria-pressed'), el.getAttribute('aria-current')].includes('true'), free: !!hit && (el.contains(hit) || hit.contains(el)), value: el.value ?? null }; },
    names: (inDialog) => all(CONTROLS, inDialog ? top() : document).map(name),
    reads: (text) => document.body.innerText.includes(text),
    exact: (text) => all('*').some((el) => el.textContent.trim() === text),
    dialog: () => dialog()?.innerText ?? null,
    screen: (uid) => { const pane = all('.pane-host').find((el) => el.dataset.paneUid === uid); return pane && all('.xterm', pane).length ? [...pane.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent.replace(/\u00a0/g, ' ').trimEnd()).join('\n') : null; },
    log: () => log()?.innerText ?? null,
    draft: () => { const el = composer(); return el ? { text: el.value ?? el.innerText.replace(/\n$/, ''), focused: el === document.activeElement, caret: el.selectionStart ?? null, ...box(el) } : null; },
    scroll: () => { const el = scroller(); return el ? { top: el.scrollTop, room: el.scrollHeight - el.clientHeight, ...box(el) } : null; },
    line: (text) => { const el = log() && smallest(text, log()).find((e) => e.textContent.trim() === text); return el ? box(el) : null; },
    lines: (pattern) => (log()?.innerText ?? '').match(new RegExp(pattern, 'g')) ?? [],
    links: () => (log() ? all('a,[role=link]', log()).map((el) => ({ text: el.textContent.trim(), href: el.getAttribute('href') })) : []),
    file: () => { const el = document.querySelector('input[type=file]'); return el ? { many: el.multiple } : null; },
    header: () => { const button = controls('${ACTIONS}')[0], pane = button?.closest('.pane-host'); if (!button) return null; let el = button; while (el.parentElement && el.parentElement !== pane && Math.abs(el.parentElement.getBoundingClientRect().height - 40) <= 1) el = el.parentElement; const h = box(el); return { ...h, controls: all(CONTROLS, pane ?? document).map((c) => ({ name: name(c), ...box(c) })).filter((c) => c.y + c.h / 2 > h.y && c.y + c.h / 2 < h.y + h.h) }; },
  };
  return true;
})()`;
const ask = (app, name, ...args) => app.eval('window.__s4.' + name + '(' + args.map((a) => JSON.stringify(a)).join(',') + ')');

/** Read what the app and its hosts say to each other, from the browser's own network log. */
async function prepare(app) {
  app.sent ??= [];
  app.cdp.listeners.set('Network.webSocketFrameSent', ({ response }) => { if (response.opcode === 1) try { app.sent.push({ at: Date.now(), ...JSON.parse(response.payloadData) }); } catch { /* not ours */ } });
  app.got = [];
  const bytes = app.cdp.listeners.get('Network.webSocketFrameReceived');
  app.cdp.listeners.set('Network.webSocketFrameReceived', (frame) => {
    bytes?.(frame);
    if (frame.response.opcode !== 1) return;
    try {
      const { type, payload: p } = JSON.parse(frame.response.payloadData);
      if (type === 'error' || (type.startsWith('conversation_') && p.event?.type !== 'message_update')) app.got.push({ at: Date.now(), type, ref: p.ref, mode: p.mode, code: p.code, reason: p.reason, event: p.event?.type, command: p.event?.command, success: p.event?.success, error: p.event?.error, busy: p.event?.data?.busy });
    } catch { /* not ours */ }
  });
  await app.eval(PROBES);
  await app.system();
}
/** Conversation commands written since a mark, by kind. */
const commands = (app, mark, ...kinds) => app.sent.slice(mark).filter((f) => f.type === 'conversation_command').map((f) => f.payload.command).filter((c) => kinds.length === 0 || kinds.includes(c.type));

/* ——— what a user does ——— */

const find = (app, text, { part = false, dialog = false, ms = 6000 } = {}) => until(() => ask(app, 'control', text, part, dialog), 'something called "' + text + '"', ms);
async function press(app, text, how = {}) {
  const p = await until(async () => { const c = await ask(app, 'control', text, how.part ?? false, how.dialog ?? false); return c && !c.disabled && c.free ? c : null; }, 'a usable "' + text + '"', how.ms ?? 6000);
  await app.move({ x: p.cx, y: p.cy });
  await app.press({ x: p.cx, y: p.cy });
  await sleep(200);
}
const reads = (app, text, ms = 10000) => until(() => ask(app, 'reads', text), '"' + text + '" on screen', ms);
const gone = (app, text, ms = 10000) => until(async () => !(await ask(app, 'reads', text)), '"' + text + '" to disappear', ms);
const inGui = async (app) => !!(await ask(app, 'control', ACTIONS)) && !!(await ask(app, 'draft'));
const idle = (app, ms = 30000) => until(async () => await inGui(app) && await ask(app, 'reads', '空闲') && !(await ask(app, 'reads', '运行中')), 'an idle conversation', ms);

async function showTerminal(app, uid) {
  if (!(await app.paneUids()).includes(uid)) await app.openTab(uid);
  await until(async () => (await ask(app, 'screen', uid))?.trim(), 'the terminal of ' + uid, 15000);
}
/** The host answered the last subscription of this session. The menu item is there earlier, but then only says "not ready yet". */
async function answered(app, uid) {
  const ref = uid.slice('lab::'.length);
  await until(() => { const asking = app.sent.findLast((f) => f.type === 'conversation_subscribe' && f.payload.ref === ref); return asking && app.got.some((f) => f.type === 'conversation_ready' && f.ref === ref && f.at >= asking.at); }, 'the host to answer', 15000).catch(() => {});
  await sleep(300);
}
/** The only way in: right-click the terminal and pick the menu item. */
async function askForGui(app, uid) {
  await showTerminal(app, uid);
  await answered(app, uid);
  await app.rightClick({ pane: uid });
  await app.choose(TO_GUI);
}
async function enterGui(app, uid) {
  const [sent, got, since] = [app.sent.length, app.got.length, Date.now()];
  try { await askForGui(app, uid); await idle(app, 45000); } catch (error) {
    const seen = { notices: (await app.toasts()).filter((t) => t.at >= since).map((t) => t.text), dialog: await ask(app, 'dialog'), sent: app.sent.slice(sent).filter((f) => f.type.startsWith('conversation_')).map((f) => f.payload.command ?? f.type), got: app.got.slice(got).slice(-20) };
    throw Object.assign(new Error(error.message + ': ' + JSON.stringify(seen)), { measured: seen });
  }
}
/** A new Pi through the menu of a folder in the sidebar. */
async function makePi(app, folder, name) {
  const space = await until(async () => (await app.spaces()).find((s) => s.name === folder), 'the folder ' + folder);
  await app.rightClick({ space: space.key }); await app.choose('新建 Agent');
  await until(() => app.call('has', '#new-agent-name'), 'the new agent dialog');
  await app.click({ css: '#new-agent-name' }); await app.insert(name);
  await app.click({ css: '.nad-tile', text: 'Pi Coding Agent' });
  await app.click({ css: '.chr-dialog button', text: '创建' });
  const made = await until(async () => { const l = await direct(async (c) => { await c.send('list', { req_id: 1 }); return ((await c.next('listing')).workspaces ?? []).flatMap((w) => w.sessions); }); return l.find((s) => s.name === name && s.conversation && s.activity !== 'working'); }, 'the new session to be able to converse', 30000);
  return 'lab::' + made.ref;
}
async function write(app, text) {
  const d = await until(() => ask(app, 'draft'), 'the message box');
  await app.press({ x: d.x + d.w / 2, y: d.y + Math.min(12, d.h / 2) });
  await app.insert(text);
}
async function selectAll(app) {
  const base = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 };
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, commands: ['selectAll'] });
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
async function clear(app) {
  await write(app, ''); await selectAll(app); await app.key('Backspace', { vk: 8 });
  await until(async () => (await ask(app, 'draft'))?.text === '', 'the message box to be empty');
}
async function say(app, text) { await write(app, text); await app.enter(); }
/** Say it and wait for the whole answer. */
async function talk(app, text) { await say(app, text); await until(async () => (await ask(app, 'log'))?.includes('Answer to: ' + text), 'the answer to ' + text, 20000); await idle(app); }
async function openAction(app, label) { await press(app, ACTIONS); await press(app, label, { part: true }); }
async function shiftEnter(app) {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 };
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r' });
  await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
async function chooseFiles(app, paths) {
  await until(() => app.eval("!!document.querySelector('input[type=file]')"), 'the page\'s own file input');
  const { root } = await app.cdp.send('DOM.getDocument');
  const { nodeId } = await app.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
  await app.cdp.send('DOM.setFileInputFiles', { files: paths, nodeId });
}

/* ——— cases ——— */

/** The scripted host lists a session as able to converse, but does not offer the feature itself. */
class PlainHost extends Host {
  reply(conn, type, p) { if (type === 'auth') this.declared = p.capabilities ?? null; super.reply(conn, type, p); }
}

const cases = {
  service: { app: false, async run({ step }) {
    const ref = service.list.service.ref, client = await new Client().open();
    try {
      await step('it offers conversations and lists every Pi session as able to converse, still in its terminal', () => {
        const got = { offered: client.ack.capabilities, sessions: Object.values(service.list).map((s) => ({ name: s.name, conversation: s.conversation, mode: s.conversation_mode, provider: s.provider })) };
        return expect(BOTH.every((c) => got.offered?.includes(c)) && got.sessions.length === service.sessions.length && got.sessions.every((s) => s.conversation && s.provider === 'pi' && s.mode !== 'rpc'), 'not offered', got);
      });
      await must(step('one request moves an idle session from the terminal to structured mode', async () => {
        await client.send('conversation_subscribe', { ref });
        const ready = await client.next('conversation_ready');
        const answer = await client.command(ref, { type: 'switch_mode', mode: 'rpc', force: false }, 45000);
        return expect(ready.mode === 'tui' && answer.success, 'not switched', { before: ready.mode, answer });
      }));
      await step('a message with a picture reaches the model once, word for word and byte for byte', async () => {
        await client.send('conversation_subscribe', { ref });
        await sleep(1500);
        const saved = await upload('parity-direct.png', 'image/png', PICTURE), path = JSON.parse(saved.text).path;
        const answer = await client.command(ref, { type: 'prompt', message: 'direct\n第二行', attachment_paths: [path] });
        const seen = await until(async () => { const s = await asked('direct'); return s.length ? s : null; }, 'the model to be asked', 15000);
        return expect(answer.success && seen.length === 1 && seen[0].text === 'direct\n第二行' && same(seen[0].pictures, [sha(PICTURE)]), 'changed on the way', { answer, seen });
      });
      await step('the statistics count what Pi used', async () => {
        const s = await until(async () => { const r = await client.command(ref, { type: 'get_session_stats' }); return r.success && r.data.tokens.output > 0 ? r.data : null; }, 'statistics', 15000), t = s.tokens;
        return expect(t.total === t.input + t.output + t.cacheRead + t.cacheWrite && s.cost > 0, 'they do not add up', { tokens: t, cost: s.cost, context: s.contextUsage });
      });
      await step('the export is the page Pi makes of that session', async () => {
        const { data } = await client.command(ref, { type: 'get_state' });
        const page = await fetch('http://127.0.0.1:' + gatePort + '/artifacts/' + data.sessionId + '/export?ref=' + encodeURIComponent(ref), { headers: { authorization: 'Bearer ' + service.token } }), text = await page.text();
        return expect(page.status === 200 && page.headers.get('content-type').startsWith('text/html') && /^\s*<!doctype html/i.test(text), 'no page', { status: page.status, type: page.headers.get('content-type'), size: text.length });
      });
      await step('back in the terminal it is the same Pi session with the same messages', async () => {
        const answer = await client.command(ref, { type: 'switch_mode', mode: 'tui', force: false }, 45000);
        const screen = await until(async () => { const { text } = await look('/screen?name=service'); return text.includes('第二行') ? text : null; }, 'the message in the terminal', 20000).catch(() => null);
        const kept = (await look('/files')).filter((f) => f.kind === 'session' && f.path.includes('-service-'));
        return expect(answer.success && screen && kept.length === 1, 'not the same session', { answer, screen: !!screen, files: kept.length });
      });
    } finally { client.close(); }
  } },

  plain: { host: () => new PlainHost({ id: 'plain', name: 'Plain Host', port: plainPort, sessions: [session(1, 'pi-1', '/srv/plain', { provider: 'pi', conversation: true, conversation_mode: 'tui' })] }), async run({ app, step, host }) {
    const uid = host.uid(host.named('pi-1'));
    await showTerminal(app, uid);
    await step('the app tells the host it can show conversations', () => expect(same(host.declared, BOTH), 'not declared', { declared: host.declared }));
    await step('a host that does not offer conversations: no menu item, not even a grey one, and nothing about them is sent', async () => {
      const menu = (await app.menuOf({ pane: uid }))?.map((i) => i.text) ?? [];
      const sent = host.log.filter((f) => f.type.startsWith('conversation_')).map((f) => f.type);
      return expect(menu.length > 0 && !menu.some((t) => t.includes('GUI')) && sent.length === 0 && !(await ask(app, 'control', ACTIONS)), 'something is offered or sent', { menu, sent });
    });
  } },

  view: { async run({ app, step, shot, uid, ref }) {
    await showTerminal(app, uid);
    await step('a Pi session opens as a whole terminal, without a conversation header', async () => {
      const got = { header: await ask(app, 'header'), log: await ask(app, 'log'), screen: (await ask(app, 'screen', uid)).includes('Old question 70') };
      return expect(!got.header && got.log === null && got.screen, 'not just a terminal', got);
    });
    const menu = (await app.menuOf({ pane: uid }))?.map((i) => i.text) ?? [];
    await must(step('the right-click menu of the terminal offers "' + TO_GUI + '", and opening it sends no command', () => expect(menu.includes(TO_GUI) && commands(app, 0).length === 0, 'not offered', { menu, sent: commands(app, 0) })));
    await step('while Pi works the switch asks first; refusing changes nothing', async () => {
      await app.click({ pane: uid });
      await app.type('[slow] from the terminal'); await app.enter();
      await until(async () => (await ask(app, 'screen', uid)).includes('slow line 2'), 'Pi to work', 15000);
      await until(async () => (await direct((c) => c.sessions())).view.activity === 'working', 'the list to say it works', 15000);
      await sleep(1500);
      const mark = app.sent.length;
      await app.rightClick({ pane: uid }); await app.choose(TO_GUI);
      const words = await until(async () => { const d = await ask(app, 'dialog'); return d?.includes('Agent 正在运行任务') ? d : null; }, 'the question');
      await shot('view-consent');
      const agree = !!(await ask(app, 'control', '停止任务并切换', false, true));
      await app.escape(); await sleep(800);
      const got = { words, agree, sent: commands(app, mark), terminal: !!(await ask(app, 'screen', uid)), header: await ask(app, 'header') };
      await app.click({ pane: uid }); await app.escape(); // Pi's own key to stop
      await until(async () => (await asked('[slow] from the terminal')).at(-1)?.stopped, 'Pi to stop', 10000);
      return expect(agree && got.sent.length === 0 && got.terminal && !got.header, 'switched, or not asked', got);
    });
    await until(async () => (await direct((c) => c.sessions())).view.activity === 'idle', 'an idle session', 20000);
    await sleep(1500);
    await must(step('one unforced request switches it, and the history is there', async () => {
      const mark = app.sent.length;
      await enterGui(app, uid);
      await until(async () => (await ask(app, 'log')).includes('Old question 70'), 'the latest messages', 15000);
      await shot('view-gui');
      const sent = commands(app, mark, 'switch_mode');
      return expect(same(sent, [{ type: 'switch_mode', mode: 'rpc', force: false }]) && await ask(app, 'screen', uid) === null, 'not one request', { sent });
    }));
    await step('the header is 40 high and nothing in it overlaps', async () => {
      const h = await ask(app, 'header'), c = h.controls;
      const overlaps = c.flatMap((a, i) => c.slice(i + 1).filter((b) => a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && !(a.x <= b.x && a.x + a.w >= b.x + b.w) && !(b.x <= a.x && b.x + b.w >= a.x + a.w)).map((b) => a.name + ' / ' + b.name));
      const named = ['GUI', '终端', ACTIONS].filter((n) => !c.some((x) => x.name === n));
      return expect(Math.abs(h.h - 40) <= 1 && overlaps.length === 0 && named.length === 0, 'wrong header', { height: h.h, overlaps, missing: named });
    });
    await step('a live answer is laid out: code with its language and a copy button, table, and only the good link can be pressed', async () => {
      await say(app, '[rich] please');
      await until(async () => (await ask(app, 'log')).includes('const parity'), 'the code'); await idle(app);
      await shot('view-rich');
      const text = await ask(app, 'log'), links = (await ask(app, 'links')).filter((l) => /link|example/.test(l.text));
      const got = { raw: ['**bold', '## Parity', '```'].filter((t) => text.includes(t)), copy: !!(await ask(app, 'control', '复制')), links, bad: text.includes('bad link') };
      return expect(got.raw.length === 0 && got.copy && got.bad && links.length === 1 && links[0].text === 'good link', 'laid out wrongly', got);
    });
    await step('a tool call is shown with its result state', async () => {
      await say(app, '[tool] please');
      await until(async () => (await asked('[tool] please')).length > 0, 'the model to be asked'); await sleep(500); await idle(app);
      const text = await ask(app, 'log');
      return expect(text.includes('bash') && text.includes('完成'), 'no finished tool', { tail: text.slice(-300) });
    });
    await step('loading earlier messages keeps the line being read in place and the order right', async () => {
      const s = await ask(app, 'scroll');
      const middle = { x: s.x + s.w / 2, y: s.y + s.h / 2 };
      for (let n = 0; n < 40 && (await ask(app, 'scroll')).top > 0; n += 1) { await app.wheel(middle, -600); await sleep(60); }
      await find(app, '回到最新');
      const first = (await ask(app, 'lines', '(?<!: )Old question \\d+'))[0], before = await ask(app, 'line', first), mark = gate.mark();
      await press(app, '载入更早的消息');
      await until(async () => (await ask(app, 'lines', '(?<!: )Old question \\d+'))[0] !== first, 'earlier messages', 15000); await sleep(400);
      await shot('view-older');
      const after = await ask(app, 'line', first), order = (await ask(app, 'lines', '(?<!: )Old question \\d+')).map((l) => Number(l.split(' ')[2]));
      const got = { line: first, moved: Math.round((after.y - before.y) * 10) / 10, pages: gate.asked(mark, '/conversation/history').length, from: order[0], ordered: order.every((n, i) => i === 0 || n >= order[i - 1]) };
      return expect(Math.abs(got.moved) <= 2 && got.pages === 1 && got.ordered, 'the page jumped or is out of order', got);
    });
    await step('it can be read back to the very first message', async () => {
      for (let n = 0; n < 6 && !(await ask(app, 'reads', '会话开始')); n += 1) {
        const s = await ask(app, 'scroll');
        for (let i = 0; i < 40 && (await ask(app, 'scroll')).top > 0; i += 1) { await app.wheel({ x: s.x + s.w / 2, y: s.y + s.h / 2 }, -600); await sleep(40); }
        if (await ask(app, 'control', '载入更早的消息')) await press(app, '载入更早的消息');
        await sleep(1200);
      }
      const order = [...new Set((await ask(app, 'lines', '(?<!: )Old question \\d+')).map((l) => Number(l.split(' ')[2])))];
      return expect(await ask(app, 'reads', '会话开始') && same(order, Array.from({ length: 70 }, (_, i) => i + 1)), 'not all of it', { count: order.length, first: order[0], last: order.at(-1) });
    });
    await step('while reading old messages a new answer does not move the page; "回到最新" goes to it', async () => {
      const old = await ask(app, 'line', 'Old question 3');
      await direct(async (c) => { await c.send('conversation_subscribe', { ref }); await c.next('conversation_ready'); await c.command(ref, { type: 'prompt', message: 'from elsewhere' }); });
      await until(async () => (await asked('from elsewhere')).length > 0, 'the model to be asked'); await sleep(1500);
      const moved = (await ask(app, 'line', 'Old question 3')).y - old.y;
      await press(app, '回到最新');
      await until(async () => { const s = await ask(app, 'scroll'); return s.room - s.top < 4; }, 'the end');
      const seen = (await ask(app, 'log')).includes('Answer to: from elsewhere');
      return expect(Math.abs(moved) <= 2 && seen, 'moved, or the answer is missing', { moved, seen });
    });
    await must(step('"终端" gives the terminal back with one request, and Pi goes on in the same session', async () => {
      const mark = app.sent.length, held = (await look('/files')).filter((f) => f.kind === 'session').length;
      await press(app, '终端');
      await until(() => ask(app, 'screen', uid), 'the terminal', 45000); await sleep(1500);
      const sent = commands(app, mark, 'switch_mode');
      await app.type('typed after'); await app.enter();
      const seen = await until(async () => { const s = await asked('typed after'); return s.length ? s : null; }, 'Pi to get what was typed', 15000);
      const files = (await look('/files')).filter((f) => f.kind === 'session').length;
      await shot('view-terminal');
      return expect(same(sent, [{ type: 'switch_mode', mode: 'tui', force: false }]) && seen.length === 1 && files === held && !(await ask(app, 'header')), 'not the same session', { sent, seen: seen.length, files, held });
    }));
    await step('a Pi session made in the app can be opened as a conversation too', async () => {
      const mine = await makePi(app, 'view', 'made-here');
      await showTerminal(app, mine); await app.click({ pane: mine }); await app.type('hello from here'); await app.enter();
      await until(async () => (await ask(app, 'screen', mine)).includes('Answer to: hello from here'), 'the answer in the terminal', 20000); await sleep(3000);
      await enterGui(app, mine);
      await shot('view-made');
      return expect((await ask(app, 'log')).includes('Answer to: hello from here'), 'its message is missing', { log: await ask(app, 'log') });
    });
    receipt.unverified.push('view: links were not pressed; a header 320 wide, changing the theme and what a screen reader says were not checked here');
  } },

  fresh: { async run({ app, step, shot }) {
    let mine;
    const question = async () => { await askForGui(app, mine); return until(async () => { const d = await ask(app, 'dialog'); return d?.includes('Agent 正在运行任务') ? d : null; }, 'the question', 20000); };
    await must(step('a Pi made in the app opens as a terminal', async () => { mine = await makePi(app, 'fresh', 'never-used'); await showTerminal(app, mine); await sleep(3000); }));
    await must(step('never used, it asks first with the reason of the host; "取消" sends nothing more and stays in the terminal', async () => {
      const mark = app.sent.length, words = await question(); await shot('fresh-consent');
      await press(app, '取消', { dialog: true }); await sleep(1000);
      const got = { words, sent: commands(app, mark, 'switch_mode').map((c) => c.force), terminal: !!(await ask(app, 'screen', mine)), header: await ask(app, 'header') };
      return expect(words.includes('主机说明：') && same(got.sent, [false]) && got.terminal && !got.header, 'switched, or not asked', got);
    }));
    await must(step('agreeing sends one forced request and opens an empty conversation', async () => {
      const mark = app.sent.length; await question();
      await press(app, '停止任务并切换', { dialog: true }); await idle(app, 45000); await shot('fresh-gui');
      const got = { sent: commands(app, mark, 'switch_mode').map((c) => c.force), empty: await ask(app, 'reads', '还没有消息') };
      return expect(same(got.sent, [false, true]) && got.empty, 'not one forced request', got);
    }));
    await step('an answer grows on screen while Pi writes it, and stop ends it', async () => {
      await say(app, '[slow] stream'); await until(async () => (await ask(app, 'log'))?.includes('slow line 1'), 'the first line', 15000);
      const sizes = []; for (let n = 0; n < 6; n += 1) { sizes.push((await ask(app, 'lines', 'slow line \\d+')).length); await sleep(500); }
      const end = await ask(app, 'scroll'); await press(app, '停止生成');
      await until(async () => (await asked('[slow] stream'))[0]?.stopped, 'the model to be cut off'); await idle(app);
      return expect(new Set(sizes).size >= 4 && end.room - end.top < 40, 'not growing, or not followed', { sizes, end });
    });
  } },

  compose: { async run({ app, step, shot, uid }) {
    await must(step('the conversation opens from the terminal menu', () => enterGui(app, uid)));
    const prompts = (mark) => commands(app, mark, 'prompt');
    await must(step('Shift+Enter makes a line, Enter sends both once; the box empties only after the host agreed', async () => {
      const mark = app.sent.length;
      await write(app, 'line one'); await shiftEnter(app); await app.insert('第二行');
      gate.hold();
      await app.enter(); await sleep(700);
      const waiting = { draft: (await ask(app, 'draft')).text, says: await ask(app, 'reads', '正在确认发送…'), row: (await ask(app, 'log')).includes('line one') };
      gate.release();
      await until(async () => (await ask(app, 'draft')).text === '', 'the box to empty', 10000); await idle(app);
      const seen = await asked('line one'), got = { waiting, sent: prompts(mark), seen: seen.map((s) => s.text), rows: (await ask(app, 'lines', '(?<!: )line one')).length };
      await shot('compose-sent');
      return expect(got.sent.length === 1 && got.sent[0].message === 'line one\n第二行' && same(got.seen, ['line one\n第二行']) && waiting.draft === 'line one\n第二行' && waiting.says && !waiting.row && got.rows === 1, 'not once, or cleared early', got);
    }));
    await step('Enter while a word is being composed does not send; a held Enter does not either', async () => {
      const mark = app.sent.length;
      await write(app, '');
      await app.cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
      await app.key('Enter', { vk: 229, code: 'Enter' });
      const during = prompts(mark).length;
      await app.insert('你好');
      const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r', autoRepeat: true });
      await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }); await sleep(400);
      const got = { during, repeated: prompts(mark).length - during, draft: (await ask(app, 'draft')).text };
      await clear(app);
      return expect(got.during === 0 && got.repeated === 0 && got.draft.startsWith('你好'), 'sent too early', got);
    });
    await step('while Pi works, Enter steers it and stop ends it; what is in the box stays', async () => {
      const mark = app.sent.length;
      await say(app, '[slow] compose');
      await until(async () => (await ask(app, 'log')).includes('slow line 3'), 'Pi to work', 15000);
      const empty = { stop: !!(await ask(app, 'control', '停止生成')), steer: !!(await ask(app, 'control', '发送中途指令')) };
      await write(app, 'steer this'); await find(app, '发送中途指令'); await app.enter();
      await until(async () => (await ask(app, 'draft')).text === '', 'the steer to be accepted');
      await write(app, 'kept words'); await shot('compose-busy');
      await press(app, '停止生成');
      await until(async () => (await asked('[slow] compose'))[0]?.stopped, 'the model to be cut off'); await idle(app);
      const got = { empty, sent: prompts(mark).map(({ message, streamingBehavior }) => [message, streamingBehavior ?? null]), stops: commands(app, mark, 'abort').length, draft: (await ask(app, 'draft')).text };
      await clear(app);
      return expect(empty.stop && !empty.steer && same(got.sent, [['[slow] compose', null], ['steer this', 'steer']]) && got.stops === 1 && got.draft === 'kept words', 'wrong', got);
    });
    await step('a picture and a text file arrive byte for byte: the picture as a picture, the file as a path; a file over 20 MiB is refused', async () => {
      const f = files(), mark = app.sent.length, from = gate.mark();
      await chooseFiles(app, [f.picture, f.heavy, f.note]);
      await reads(app, 'parity-picture.png'); await sleep(500);
      const names = await ask(app, 'names'), heavy = names.some((n) => n.includes('parity-heavy.bin'));
      await shot('compose-files');
      await say(app, 'look at these');
      const [seen] = await until(async () => { const s = await asked('look at these'); return s.length ? s : null; }, 'the model to be asked', 20000);
      await idle(app);
      const kept = (await look('/files')).filter((x) => x.kind === 'upload'), note = kept.find((x) => x.path.endsWith('-parity-note.txt') && x.sha256 === sha(NOTE)), picture = kept.find((x) => x.path.endsWith('-parity-picture.png') && x.sha256 === sha(PICTURE)), [sent] = prompts(mark);
      const got = { heavy, uploads: gate.asked(from, '/upload').length, note: !!note, picture: !!picture, paths: sent.attachment_paths, text: seen.text, pictures: seen.pictures, wanted: sha(PICTURE) };
      return expect(!heavy && got.uploads === 2 && note && picture && same(sent.attachment_paths, [picture.path]) && seen.text.includes(note.path) && !seen.text.includes(picture.path) && same(seen.pictures, [sha(PICTURE)]), 'lost or changed', got);
    });
    await step('without a connection nothing is lost and nothing is sent later by itself', async () => {
      await chooseFiles(app, [files().note]); await reads(app, 'parity-note.txt');
      await write(app, 'offline words');
      gate.cut(); await sleep(1500);
      const mark = app.sent.length;
      let away;
      try {
        await app.enter(); await sleep(800);
        await shot('compose-offline');
        away = { draft: (await ask(app, 'draft'))?.text, file: await ask(app, 'reads', 'parity-note.txt') };
      } finally { gate.restore(); }
      await idle(app, 45000); await sleep(1500);
      const got = { away, back: (await ask(app, 'draft'))?.text, file: await ask(app, 'reads', 'parity-note.txt'), sent: prompts(mark).length, seen: (await asked('offline words')).length };
      return expect(away.draft === 'offline words' && away.file && got.back === 'offline words' && got.file && got.sent === 0 && got.seen === 0, 'lost or repeated', got);
    });
    await step('cut off before the answer: the message is marked unconfirmed and never repeated', async () => {
      await idle(app, 45000);
      // Words only: with a file, the answer held back would be that of its upload, before the message is sent.
      if (await ask(app, 'control', '移除 parity-note.txt')) { await press(app, '移除 parity-note.txt'); await until(async () => !(await ask(app, 'control', '移除 parity-note.txt')), 'the file to leave the box'); await write(app, ''); }
      if ((await ask(app, 'draft')).text !== 'offline words') { await clear(app); await write(app, 'offline words'); }
      const mark = app.sent.length;
      gate.hold();
      try {
        await app.enter();
        await until(async () => (await asked('offline words')).length > 0, 'the model to be asked', 15000);
        gate.cut(); await sleep(500);
      } finally { gate.release(); gate.restore(); }
      await idle(app, 45000); await sleep(2000);
      await shot('compose-unconfirmed');
      const got = { says: await ask(app, 'reads', '连接或视图已改变；草稿与附件已保留，请核对后重试'), draft: (await ask(app, 'draft')).text, sent: prompts(mark).length, seen: (await asked('offline words')).length };
      return expect(got.says && got.draft === 'offline words' && got.sent === 1 && got.seen === 1, 'not said, or repeated', got);
    });
    receipt.unverified.push('compose: composing was scripted; Microsoft Pinyin with a real keyboard has to be looked at once by a person');
  } },

  controls: { async run({ app, step, shot, uid }) {
    await must(step('the conversation opens from the terminal menu', () => enterGui(app, uid)));
    const PICKER = '模型与思考';
    const picker = async () => { if (!(await ask(app, 'reads', PICKER))) { const chip = (await ask(app, 'header')).controls.find((c) => /parity-|spare-|选择模型/.test(c.name)); await app.press({ x: chip.x + chip.w / 2, y: chip.y + chip.h / 2 }); await reads(app, PICKER); } await until(async () => await ask(app, 'control', 'spare-plain', true) && !(await ask(app, 'reads', '正在读取可用模型…')), 'the models'); };
    const chip = async () => (await ask(app, 'header')).controls.map((c) => c.name).find((n) => /parity-|spare-/.test(n)) ?? null;
    await step('the picker lists the models Pi offers, by provider', async () => {
      await picker(); await shot('controls-picker');
      const names = await ask(app, 'names'), got = { chip: await chip(), models: ['parity-one', 'parity-two', 'spare-plain'].filter((m) => names.some((n) => n.includes(m))), groups: [await ask(app, 'exact', 'parity'), await ask(app, 'exact', 'spare')] };
      return expect(got.chip?.includes('parity-one') && got.models.length === 3 && got.groups.every(Boolean), 'not all of them', got);
    });
    await must(step('another model waits for the host: the header changes only after it agreed', async () => {
      const mark = app.sent.length;
      gate.hold(); await press(app, 'parity-two', { part: true }); await sleep(700);
      const waiting = await chip();
      gate.release();
      await until(async () => (await chip())?.includes('parity-two'), 'the header to change');
      const got = { waiting, sent: commands(app, mark, 'set_model') };
      return expect(waiting?.includes('parity-one') && same(got.sent, [{ type: 'set_model', provider: 'parity', modelId: 'parity-two' }]), 'not confirmed first', got);
    }));
    await step('so does the thinking level, and Pi uses both for the next message', async () => {
      await picker();
      const mark = app.sent.length;
      await press(app, await ask(app, 'control', '高') ? '高' : 'high'); await until(() => commands(app, mark, 'set_thinking_level').length, 'the level to be sent'); await sleep(800);
      await app.escape(); await talk(app, 'after settings');
      const [seen] = await asked('after settings'), got = { sent: commands(app, mark, 'set_thinking_level'), model: seen.model, thinking: seen.thinking };
      return expect(same(got.sent, [{ type: 'set_thinking_level', level: 'high' }]) && got.model === 'parity-two' && got.thinking === 'high', 'Pi did not take it', got);
    });
    await step('a model that cannot think says so', async () => {
      await picker(); await press(app, 'spare-plain', { part: true });
      await until(async () => (await chip())?.includes('spare-plain'), 'the header to change'); await picker();
      await reads(app, '当前模型不支持调节思考强度'); await app.escape();
    });
    await step('typing / lists commands; choosing one only fills the box; Escape closes the list', async () => {
      const mark = app.sent.length;
      await write(app, '/'); await find(app, '管理模板…', { part: true }); await sleep(500);
      await shot('controls-commands');
      await app.enter(); await sleep(400);
      const filled = (await ask(app, 'draft')).text;
      await clear(app); await write(app, '/'); await find(app, '管理模板…', { part: true }); await app.escape();
      const got = { filled, closed: !(await ask(app, 'control', '管理模板…', true)), draft: (await ask(app, 'draft')).text, sent: commands(app, mark).map((c) => c.type).filter((t) => t !== 'get_commands') };
      await clear(app);
      return expect(/^\/\S+/.test(filled) && got.closed && got.draft === '/' && got.sent.length === 0, 'sent, or not filled', got);
    });
    const TITLE = '快捷指令与 Prompt 模板';
    const library = async () => { await clear(app); await write(app, '/'); await press(app, '管理模板…', { part: true }); await until(async () => (await ask(app, 'dialog'))?.includes(TITLE), 'the library'); };
    await step('a saved template is added to the box, sends nothing, and is still there after a restart', async () => {
      const mark = app.sent.length;
      await library(); await press(app, '新增', { dialog: true });
      for (const [field, text] of [['名称', 'Parity template'], ['内容', 'template words']]) { await press(app, field, { dialog: true }); await selectAll(app); await app.insert(text); }
      await press(app, '保存', { dialog: true }); await reads(app, '已保存');
      await shot('controls-library');
      await press(app, '插入草稿', { dialog: true });
      await until(async () => (await ask(app, 'draft'))?.text.includes('template words'), 'the words in the box');
      const sent = commands(app, mark).map((c) => c.type).filter((t) => t !== 'get_commands');
      await app.restart(); await prepare(app); await until(async () => (await app.rows()).length > 0, 'the session list', 20000);
      await enterGui(app, uid); await library();
      const kept = (await ask(app, 'dialog')).includes('Parity template');
      await app.escape();
      return expect(sent.length === 0 && kept, 'sent, or forgotten', { sent, kept });
    });
  } },

  manage: { async run({ app, step, shot, uid, ref }) {
    await must(step('the conversation opens from the terminal menu', () => enterGui(app, uid)));
    const DONE = '完成', FORCE = '停止任务并继续';
    const id = () => direct(async (c) => { await c.send('conversation_subscribe', { ref }); await c.next('conversation_ready'); return (await c.command(ref, { type: 'get_state' })).data; });
    const finish = async () => { await find(app, DONE, { dialog: true, ms: 60000 }); const ready = await ask(app, 'dialog'); await press(app, DONE, { dialog: true }); await until(async () => !(await ask(app, 'dialog')), 'the panel to close'); await idle(app); return ready; };
    /** Runs one panel to its end; the session Pi is in before and after. */
    const change = async (label, submit, prepareIt = async () => {}) => { const before = await id(), mark = app.sent.length; await openAction(app, label); await prepareIt(); await press(app, submit, { dialog: true, ms: 15000 }); await finish(); return { before: before.sessionId, after: (await id()).sessionId, sent: commands(app, mark).filter((c) => /_session$|^compact$/.test(c.type)) }; };
    await talk(app, 'first message'); await talk(app, 'second message');
    await step('the menu lists every action in order, in three groups', async () => {
      await press(app, ACTIONS); await reads(app, '上下文与用量'); await shot('manage-menu');
      const wanted = ['历史会话', '开始新会话', '重命名会话', '从消息分叉', '克隆当前会话', '压缩上下文', '用量与额度', '导出会话', '切换到终端'], names = await ask(app, 'names');
      const found = names.map((n) => wanted.find((w) => n.startsWith(w))).filter(Boolean);
      await app.escape();
      return expect(same(found, wanted), 'wrong menu', { found });
    });
    await step('the name changes in the header once the host agreed', async () => {
      const mark = app.sent.length;
      await openAction(app, '重命名会话'); await find(app, '会话名称'); await selectAll(app); await app.insert('Parity name');
      gate.hold(); await app.enter(); await sleep(600);
      const early = commands(app, mark, 'rename_session').length; gate.release();
      await until(async () => (await id()).sessionName === 'Parity name', 'Pi to know the name'); await reads(app, 'Parity name');
      const got = { early, sent: commands(app, mark, 'rename_session') };
      return expect(same(got.sent, [{ type: 'rename_session', name: 'Parity name' }]), 'not one request', got);
    });
    let original;
    await must(step('a new session while Pi works needs a second yes; two quick presses are one request', async () => {
      original = (await id()).sessionId;
      await say(app, '[slow] manage'); await until(async () => (await ask(app, 'log')).includes('slow line 2'), 'Pi to work');
      await write(app, 'unsent words');
      const mark = app.sent.length;
      await openAction(app, '开始新会话'); await press(app, '开始新会话', { dialog: true });
      const again = await find(app, FORCE, { dialog: true }), before = commands(app, mark, 'new_session').filter((c) => c.force).length;
      await shot('manage-force');
      await app.press({ x: again.cx, y: again.cy }); await app.press({ x: again.cx, y: again.cy });
      await finish();
      const got = { before, forced: commands(app, mark, 'new_session').filter((c) => c.force).length, moved: (await id()).sessionId !== original, empty: !(await ask(app, 'log'))?.includes('first message') };
      return expect(before === 0 && got.forced === 1 && got.moved && got.empty, 'not asked twice, or sent twice', got);
    }));
    await talk(app, 'other session');
    await step('history goes back to the first session, with the words left unsent there', async () => {
      const got = await change('历史会话', '切换会话', () => press(app, 'Parity name', { part: true, dialog: true, ms: 15000 }));
      const draft = (await ask(app, 'draft')).text; await clear(app);
      return expect(got.after === original && draft === 'unsent words' && got.sent.length === 1 && (await ask(app, 'log')).includes('second message'), 'not the same session', { ...got, original, draft });
    });
    await step('a fork before a message is a new session with that message in the box', async () => {
      const got = await change('从消息分叉', '创建分叉', () => press(app, 'second message', { part: true, dialog: true, ms: 15000 }));
      const draft = (await ask(app, 'draft')).text, log = await ask(app, 'log'); await clear(app);
      return expect(got.after !== got.before && draft === 'second message' && log.includes('first message') && !log.includes('second message'), 'not forked there', { ...got, draft });
    });
    await step('a clone is a new session with the same messages', async () => {
      const got = await change('克隆当前会话', '克隆会话');
      return expect(got.after !== got.before && (await ask(app, 'log')).includes('first message') && same(got.sent, [{ type: 'clone_session', force: false }]), 'not a copy', got);
    });
    await step('compacting is done only when Pi gives its summary', async () => {
      for (let n = 1; n <= 3; n += 1) await talk(app, 'filler ' + n + ' ' + 'words '.repeat(1500));
      const got = await change('压缩上下文', '开始压缩'), summaries = (await look('/seen')).filter((r) => !r.chat).length;
      return expect(got.after === got.before && summaries > 0, 'no summary was made', { ...got, summaries });
    });
    const save = harness.desktop?.saveDialog;
    if (!save) return cannot('manage: export', 'this harness cannot answer the save dialog; it comes with Stage 3');
    const dir = join(out, 'export'), path = join(dir, 'parity.html'), scratch = () => readdirSync(tmpdir()).filter((n) => /corral|export/i.test(n)).sort(); mkdirSync(dir);
    const temporary = scratch();
    const start = async (target) => { const from = gate.mark(); await openAction(app, '导出会话'); await press(app, '选择保存位置…', { dialog: true }); return { from, ...await save(app, target) }; };
    const close = async () => { const way = await until(async () => { for (const name of [DONE, '关闭']) { const c = await ask(app, 'control', name, false, true); if (c && !c.disabled) return name; } return null; }, 'the panel to let go', 60000); await press(app, way, { dialog: true }); };
    await step('cancelling the save dialog saves and downloads nothing', async () => {
      const got = await start(''); await sleep(800); await close();
      return expect(got.proposed.startsWith('Corral 会话') && gate.asked(got.from, '/artifacts/').length === 0 && readdirSync(dir).length === 0, 'something was made', got);
    });
    writeFileSync(path, 'old file');
    await step('losing the connection during the download keeps the old file byte for byte and leaves nothing behind', async () => {
      gate.exportLimit = 2000;
      let got;
      try { got = await start(path); await reads(app, '导出或保存未完成，原目标文件未替换', 70000); await shot('manage-export-cut'); } finally { gate.restore(); }
      await close(); await idle(app, 45000);
      const left = scratch().filter((n) => !temporary.includes(n)), kept = readFileSync(path, 'utf8');
      return expect(gate.asked(got.from, '/artifacts/').length === 1 && kept === 'old file' && left.length === 0 && readdirSync(dir).length === 1, 'the old file was touched', { kept: kept.slice(0, 40), left, dir: readdirSync(dir) });
    });
    await step('a good export replaces it with the page Pi made', async () => {
      await start(path); await reads(app, '已保存官方 HTML：parity.html', 70000); await shot('manage-export'); await close();
      const page = readFileSync(path, 'utf8'), left = scratch().filter((n) => !temporary.includes(n));
      return expect(/^\s*<!doctype html/i.test(page) && page.length > 10000 && left.length === 0 && readdirSync(dir).length === 1, 'not a whole page', { size: page.length, left });
    });
  } },

  usage: { async run({ app, step, shot, uid, ref }) {
    await must(step('the conversation opens from the terminal menu', () => enterGui(app, uid)));
    const count = (n) => n.toLocaleString('en-US');
    const wanted = (s) => [count(s.tokens.total), count(s.tokens.input), count(s.tokens.output), count(s.tokens.cacheRead), count(s.tokens.cacheWrite), '$' + s.cost.toFixed(4), ...(s.contextUsage?.percent == null ? ['未知'] : [s.contextUsage.percent.toFixed(1) + '%'])];
    const shows = async () => { await until(async () => (await ask(app, 'dialog'))?.includes('会话累计快照'), 'the numbers', 20000); const text = await ask(app, 'dialog'), want = wanted(await stats(ref)); return { want, missing: want.filter((v) => !text.includes(v)), text }; };
    await talk(app, 'usage one');
    await must(step('the panel shows the numbers the host gives at that moment', async () => {
      await openAction(app, '用量与额度');
      const got = await shows(); await shot('usage');
      const words = ['累计 TOKEN', '记录费用 · USD', '输入', '输出', '缓存读取', '缓存写入', '上下文水位', '账户额度 · 未提供'].filter((w) => !got.text.includes(w));
      return expect(got.missing.length === 0 && words.length === 0, 'other numbers', { ...got, words });
    }));
    await step('after more use, refresh brings the new numbers; two quick presses ask once', async () => {
      const old = await ask(app, 'dialog');
      await direct(async (c) => { await c.send('conversation_subscribe', { ref }); await c.next('conversation_ready'); await c.command(ref, { type: 'prompt', message: 'usage two' }); });
      await until(async () => (await asked('usage two')).length > 0, 'the model to be asked'); await sleep(1500);
      const mark = app.sent.length, p = await find(app, '刷新', { dialog: true });
      gate.hold(); await app.press({ x: p.cx, y: p.cy }); await app.press({ x: p.cx, y: p.cy }); await sleep(500);
      const sent = commands(app, mark, 'get_session_stats').length; gate.release(); await sleep(1500);
      const got = await shows();
      return expect(sent === 1 && got.missing.length === 0 && got.text !== old, 'not refreshed once', { sent, ...got });
    });
    await step('losing the connection makes the open panel unavailable', async () => {
      gate.cut();
      let text;
      try { text = await until(async () => { const d = await ask(app, 'dialog'); return d?.includes('—') ? d : null; }, 'the panel to give up its numbers', 20000); await shot('usage-offline'); } finally { gate.restore(); }
      await sleep(6000);
      return expect((await ask(app, 'dialog'))?.includes('—'), 'old numbers came back', { text });
    });
  } },

  upgrade: { app: false, skip: () => (arg('previous') ? null : 'no --previous with the resources of 0.1.18'), async run({ step }) {
    await step('0.1.18 running in a private network: a damaged probe stops nothing; the new package replaces it exactly, once', () => {
      const said = lab.upgrade();
      return expect(said.split('\n').some((l) => l.startsWith('PASS: real 0.1.18')), 'not confirmed', { said });
    });
    receipt.unverified.push('upgrade: installing over 0.1.18 with the real installer needs a separate Windows machine (Stage 5)');
  } },
};

/* ——— run ——— */

const wanted = arg('only') ? arg('only').split(',') : Object.keys(cases);
const machine = wanted.some((name) => name !== 'plain');
try {
  if (!options.out || !options.commit || wanted.some((name) => !cases[name])) throw new Error('usage: see the top of this file');
  if (existsSync(out)) throw new Error('the output folder already exists: ' + out);
  if ([debugPort, gatePort, controlPort, plainPort, servicePort, modelPort].some((p, i, list) => !Number.isInteger(p) || p < 1025 || p > 65535 || p === 9900 || list.indexOf(p) !== i)) throw new Error('bad port');
  if (machine && lab.missing()) throw new Error(lab.missing());
  if (wanted.some((name) => cases[name].app !== false)) assertIsolated(options);
  mkdirSync(out, { recursive: true });
} catch (error) {
  console.error('NOT RUN: ' + error.message);
  process.exit(2);
}

const NEEDS = ['service', 'view', 'fresh', 'compose', 'controls', 'manage', 'usage'].filter((name) => wanted.includes(name));
let up = !machine;
if (machine) {
  up = await receipt.step('lab · the disposable machine is up with its real Pi sessions', async () => {
    service = await lab.start({ ports: [servicePort, modelPort], sessions: (NEEDS.length ? NEEDS : ['service']).map((name) => (name === 'view' ? 'view:70' : name)).join(',') });
    await gate.open(); await control.open();
    service.list = await until(() => direct((c) => c.sessions()).then((l) => (service.sessions.every((s) => l[s.name]?.conversation) ? l : null)), 'every Pi session to be recognised', 30000);
    receipt.meta.machine = { service: service.sha256, pi: service.pi, port: servicePort, ...lab.facts };
    return receipt.meta.machine;
  });
}

for (const name of up ? wanted : []) {
  const { app: windowed = true, host: make, run, skip } = cases[name];
  const reason = skip?.();
  if (reason) { cannot(name, reason); continue; }
  const step = (title, body) => receipt.step(name + ' · ' + title, body);
  const stopped = (error) => { receipt.steps.push({ name: name + ' · stopped', ok: false, error: error.message }); console.log('FAIL ' + name + ' · stopped — ' + error.message); };
  if (!windowed) { await run({ step }).catch(stopped); continue; }
  const host = make?.(), ref = service?.list[name]?.ref;
  const app = new App({ ...options, debugPort, profile: join(out, 'profile-' + name), devices: [host?.device ?? { id: 'lab', name: 'Parity Lab', url: 'ws://127.0.0.1:' + gatePort + '/ws', token: service.token }] });
  let ready = false;
  try {
    ready = await step('the app starts on its test host', async () => {
      await host?.start();
      await app.start();
      await prepare(app);
      await until(async () => (await app.rows()).length > 0, 'the session list', 20000);
      receipt.meta.environment ??= await app.environment();
    });
    if (ready) await run({ app, step, shot: (file) => app.shot(join(out, file + '.png')), host, ref, uid: 'lab::' + ref });
  } catch (error) { stopped(error); } finally {
    gate.release(); gate.restore();
    if (ready) {
      await step('no page error, and port 9900 was never contacted', () => {
        const bad = app.sockets.filter((url) => new URL(url).port === '9900');
        return expect(app.errors.length === 0 && bad.length === 0, 'unexpected', { errors: app.errors, bad });
      });
    }
    await app.shot(join(out, name + '-end.png')).catch(() => {});
    await app.dispose().catch((error) => receipt.steps.push({ name: name + ' · clean-up', ok: false, error: error.message }));
    await host?.stop();
  }
}
if (machine) {
  await gate.close(); await control.close();
  await receipt.step('lab · the disposable machine is gone and the default distro is as before', async () => { const end = await lab.stop(); return expect(!end || (end.removed && end.default === end.before), 'left behind', end); });
}
const failed = receipt.write(join(out, 'win-parity-s4.json'));
writeFileSync(join(out, 'summary.txt'), [...receipt.steps.map((s) => (s.ok ? 'PASS ' : 'FAIL ') + s.name + (s.ok ? '' : ' — ' + s.error)), ...untested].join('\n') + '\n');
console.log(receipt.steps.length - failed + ' passed, ' + failed + ' failed, ' + untested.length + ' not tested');
process.exit(failed ? 1 : untested.length ? 3 : 0);
