#!/usr/bin/env node
/**
 * Wave 1 of the GUI for any Agent, on the page in an isolated headless Chrome, against the scripted host
 * program corral-acp-lab. Contract: shared:conversation/{answer-request,read-cards,keep-parity,prompt}, shared:chrome/default-mode.
 *
 *   PERF_SITE=<build made with TAURI_ENV_PLATFORM=windows> CORRAL_ACP_LAB=<corral-acp-lab> \
 *     node e2e/acp-gui-w1.spec.mjs --commit <sha> --out <new folder> \
 *     [--only answer-request,read-cards,keep-parity,long-turn,default-mode] [--debug-port 34071]
 *
 * Every result is REPLAY_ONLY: a scripted Agent, no real CLI, model, account or Windows shell. It never uses
 * port 9900, the desktop's own pointer or keys, or a saved profile. Without the lab it fails; it never skips.
 *
 * Exit 0: all passed. 1: a check failed. 2: wrong usage or no lab. 3: nothing failed, but something could not be tested.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import WebSocket from 'ws';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const usage = (why) => { console.error(why); process.exit(2); };
if (!arg('commit') || !arg('out')) usage('--commit and --out are required');
if (!process.env.CORRAL_ACP_LAB || !existsSync(process.env.CORRAL_ACP_LAB)) usage('CORRAL_ACP_LAB must name the corral-acp-lab program: without it nothing here is tested');
if (!process.env.PERF_SITE) usage('PERF_SITE must name a built page');
const debugPort = Number(arg('debug-port', '34071'));
if (debugPort === 9900) usage('refusing port 9900');
const { AcpLab, App, Receipt, expect, sleep, until } = await import('./perf/chrome.mjs');
const out = resolve(arg('out'));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'w1-')); // short: a tmux socket path below it must stay under 104 bytes
const receipt = new Receipt({ commit: arg('commit'), wave: 'acp-gui-w1', evidence: 'REPLAY_ONLY' });
const untested = [];
const cannot = (what, why) => { untested.push(what); receipt.unverified.push(what + ': ' + why); console.log('NOT TESTED ' + what + ' — ' + why); };
const picture = (app, name) => app.shot(join(out, name + '.png'));
const must = async (passed) => { if (!await passed) throw new Error('the rest of this case needs the step above'); };

const TO_GUI = '切换为 GUI 模式', TO_TERMINAL = '切换为终端模式', WAITING = '等待你的回答', PLACE = '发送消息，输入 / 查看命令…';
const GUI = ['conversation_v1', 'conversation_window_v1', 'agent_gui_v1', 'corral_common_v1_1', 'corral_info_card_v1', 'slash_commands_v1'];

/* ——— the script, as corral-acp-lab of 46f08317 reads it. Every turn has to be used, or the lab ends with 1. ——— */
const OPTIONS = [
  { optionId: 'once', name: '允许一次', kind: 'allow_once' }, { optionId: 'always', name: '始终允许', kind: 'allow_always' },
  { optionId: 'no', name: '拒绝', kind: 'reject_once' }, { optionId: 'never', name: '始终拒绝', kind: 'reject_always' },
];
const approval = (title) => ({ kind: 'approval', title, options: OPTIONS });
const say = (text) => ({ kind: 'text', text });
const command = (name, more = {}) => ({ name, description: '脚本命令 ' + name, ...more });
const USAGE = command('usage', { argument_hint: '[周期]' });
const CARD = {
  title: '用量与额度', source_command: '/usage', // no fallback_text: the host writes it from the sections
  sections: [
    { kind: 'meter', label: '本周额度', used: 42.5, limit: 100, unit: 'percent', resets_at: null },
    { kind: 'meter', label: '本月花费', used: 1.5, limit: null, unit: 'usd', resets_at: null },
    { kind: 'table', columns: ['模型', '用量'], rows: [['甲模型', '12']] },
  ],
};
const TURNS = {
  'answer-request': [
    { match: '第一次', steps: [approval('第一次要运行吗？'), say('第一次之后')] },
    { match: '第二次', steps: [approval('第二次要运行吗？'), say('第二次之后')] },
    { match: '两个问题', steps: [approval('先问这个'), approval('再问这个'), say('两个之后')] },
    { match: '断线之前', steps: [approval('断线也在的问题'), say('断线之后')] },
  ],
  'read-cards': [
    { match: '先说一句', steps: [{ kind: 'commands', commands: [USAGE] }, say('命令已报出')] },
    { match: '/usage', steps: [{ kind: 'card', card: CARD }, { kind: 'commands', commands: [USAGE, command('added')] }] },
  ],
  'keep-parity': [{ match: '还在吗', steps: [say('一直都在')] }],
  'long-turn': [{ match: '想很久', steps: [{ kind: 'delay', ms: 18000 }, say('想好了')] }],
  'default-mode': [{ match: '新会话', steps: [say('新会话的回答')] }],
};

/* ——— the page ——— */

/** Reads by role and name, as a user of assistive technology does. Runs in the page. */
const PAGE = String.raw`(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden'; };
  const all = (css, root = document) => [...root.querySelectorAll(css)].filter(seen);
  const name = (el) => (el.getAttribute('aria-label') ?? (el.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim()) || el.textContent.trim();
  const group = (label, role) => all('[role=' + (role ?? 'group') + ']').find((el) => name(el) === label);
  const composer = () => all('textarea').find((el) => el.placeholder === '${PLACE}');
  window.__w1 = {
    group: (label) => group(label)?.innerText ?? null,
    buttons: (label) => (group(label) ? all('button', group(label)).map((b) => ({ name: name(b), off: b.disabled })) : null),
    bars: (label) => (group(label) ? all('[role=progressbar]', group(label)).map((b) => Number(b.getAttribute('aria-valuenow'))) : null),
    log: () => all('[role=log]')[0]?.innerText ?? null,
    draft: () => composer()?.value ?? null,
    options: () => all('[role=option]').map((el) => el.innerText.replace(/\s+/g, ' ').trim()),
    reads: (words) => document.body.innerText.includes(words),
    marked: (words) => all('*').some((el) => el.getAttribute('aria-label') === words || el.title === words || (el.children.length === 0 && el.textContent.trim() === words)),
    dialog: () => all('[role=dialog],[role=alertdialog]').at(-1)?.innerText ?? null,
    choice: (label) => { const g = group(label, 'radiogroup'); return g ? all('[role=radio],input[type=radio]', g).map((el) => ({ name: name(el) || el.closest('label')?.textContent.trim(), on: el.checked ?? el.getAttribute('aria-checked') === 'true', off: el.disabled || el.getAttribute('aria-disabled') === 'true' })) : null; },
    spot: (what, scope, role) => {
      const root = scope ? group(scope, role) : document;
      const el = what === 'composer' ? composer() : root && all('button,[role=option],[role=radio],[role=menuitem],[role=switch],label,input', root).find((x) => name(x) === what || (x.getAttribute('role') === 'option' && x.textContent.includes(what)));
      if (!el || el.disabled) return null;
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, top = document.elementFromPoint(x, y);
      return top && (el.contains(top) || top.contains(el)) ? { x, y } : null;
    },
    whole: (label) => { const g = group(label, 'radiogroup'); if (!g) return null; const r = g.getBoundingClientRect(), b = g.closest('[role=dialog]').getBoundingClientRect(); return r.top >= b.top && r.bottom <= b.bottom && document.elementFromPoint(r.left + r.width / 2, r.bottom - 2) !== null && g.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 2)); },
  };
})()`;
const ask = (app, name, ...args) => app.eval('window.__w1.' + name + '(' + args.map((a) => JSON.stringify(a ?? null)).join(',') + ')');
async function press(app, what, scope, role) {
  const p = await until(() => ask(app, 'spot', what, scope, role), 'to press ' + what, 8000);
  await app.move(p); await app.press(p); await sleep(200);
}
async function write(app, words, { enter = true } = {}) { await press(app, 'composer'); await app.insert(words); await sleep(200); if (enter) await app.enter(); }
const frames = (app, type, from = 0) => app.sent.slice(from).filter((f) => f.type === type).map((f) => f.payload);
const commands = (app, type, from = 0) => frames(app, 'conversation_command', from).map((p) => p.command).filter((c) => c.type === type);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* History pages are read by the desktop shell in the app; here a loopback door in this process does it. */
const door = createServer(async (req, res) => {
  const parts = [];
  for await (const p of req) parts.push(p);
  const { route, token, body } = JSON.parse(Buffer.concat(parts));
  const url = new URL('/conversation/history', route.replace(/^ws/, 'http'));
  let answer;
  if (url.hostname !== '127.0.0.1' || url.port === '9900') answer = { error: 'network' };
  else {
    try {
      const r = await fetch(url, { method: 'POST', body, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000) });
      const said = await r.text();
      answer = r.status === 200 ? { value: said } : { error: (() => { try { return JSON.parse(said).error; } catch { return 'network'; } })() };
    } catch { answer = { error: 'network' }; }
  }
  res.writeHead(200, { 'access-control-allow-origin': '*' }).end(JSON.stringify(answer));
});
door.listen(0, '127.0.0.1');
await once(door, 'listening');
const HISTORY = '(' + ((url) => {
  const shell = window.__TAURI_INTERNALS__, before = shell.invoke;
  shell.invoke = async (cmd, args, options) => {
    if (cmd !== 'conversation_history') return before(cmd, args, options);
    const r = await (await fetch(url, { method: 'POST', body: JSON.stringify(args) })).json();
    if (r.error) throw r.error;
    return r.value;
  };
}) + ')(' + JSON.stringify('http://127.0.0.1:' + door.address().port + '/') + ')';

async function watch(app) {
  app.sent ??= [];
  app.cdp.listeners.set('Network.webSocketFrameSent', ({ response }) => { if (response.opcode === 1) try { app.sent.push(JSON.parse(response.payloadData)); } catch { /* not ours */ } });
  app.got ??= [];
  const bytes = app.cdp.listeners.get('Network.webSocketFrameReceived');
  app.cdp.listeners.set('Network.webSocketFrameReceived', (frame) => { bytes?.(frame); if (frame.response.opcode === 1) try { app.got.push(JSON.parse(frame.response.payloadData)); } catch { /* not ours */ } });
  await app.eval(PAGE);
}
/** The sessions of the lab, asked for without the app. */
async function direct(lab) {
  const ws = new WebSocket(lab.url), got = [];
  const send = (type, payload) => ws.send(JSON.stringify({ v: 1, type, payload }));
  const next = (type) => until(() => got.find((f) => f.type === type)?.payload, type + ' of the lab', 20000);
  ws.on('message', (raw, binary) => { if (!binary) got.push(JSON.parse(String(raw))); });
  try {
    await once(ws, 'open');
    send('auth', { token: lab.token, capabilities: GUI });
    await next('auth_ack');
    send('list', { req_id: 1 });
    return ((await next('listing')).workspaces ?? []).flatMap((w) => w.sessions);
  } finally { ws.terminate(); }
}
async function enterGui(app, uid) {
  await app.rightClick({ pane: uid }); await app.choose(TO_GUI); await sleep(300);
  if (await ask(app, 'dialog')) await press(app, '切换到 GUI'); // a working session asks first
  await until(async () => await ask(app, 'draft') !== null, 'the conversation', 30000);
}

/* ——— the cases ——— */

const CASES = {
  async 'answer-request'({ app, step, uid }) {
    await enterGui(app, uid);
    const answers = (from) => commands(app, 'interaction_reply', from).map(({ requestId, type, ...rest }) => rest);
    const names = async () => (await ask(app, 'buttons', WAITING))?.map((b) => b.name) ?? [];
    /** A question with the options of the script waits. */
    const asked = () => until(async () => (await names()).includes('允许一次') && ask(app, 'group', WAITING), 'a question', 15000);
    const goneOn = (words) => until(async () => (await ask(app, 'log')).includes(words), 'the Agent to go on', 15000);
    const send = async (words) => { await write(app, words); return asked(); };
    await must(step('a question shows above the input with every option, and Enter answers nothing', async () => {
      const bar = await send('第一次'), mark = app.sent.length;
      await picture(app, 'approval');
      await press(app, 'composer'); await app.enter(); await sleep(500);
      const got = await names();
      return expect(OPTIONS.every((o) => got.includes(o.name)) && answers(mark).length === 0, 'an option is missing, or it answered', { bar, got, sent: answers(mark) });
    }));
    await step('it says what is asked', async () => { const bar = await ask(app, 'group', WAITING); return expect(bar.includes('第一次要运行吗？'), 'options without the question', { bar, event: app.got.findLast((f) => f.payload.event?.type === 'extension_ui_request')?.payload.event }); });
    await step('"允许一次" is written once, the bar goes and the Agent goes on', async () => {
      const mark = app.sent.length;
      await press(app, '允许一次', WAITING); await goneOn('第一次之后');
      return expect(same(answers(mark), [{ value: 'once' }]) && await ask(app, 'group', WAITING) === null, 'not answered once', { sent: answers(mark) });
    });
    await step('"始终允许" asks again; going back still lets the user refuse', async () => {
      await send('第二次');
      const mark = app.sent.length, before = await names();
      await press(app, '始终允许', WAITING); await sleep(500);
      const asking = { sent: answers(mark), names: await names(), dialog: await ask(app, 'dialog') };
      await picture(app, 'approval-always-asks-again');
      if (same(asking.names, before) && !asking.dialog) expect(false, 'it did not ask again', asking);
      if (!await ask(app, 'spot', '拒绝', WAITING)) await press(app, asking.names.find((n) => /返回|取消/.test(n)) ?? '取消');
      await press(app, '拒绝', WAITING); await goneOn('第二次之后');
      return expect(asking.sent.length === 0 && same(answers(mark), [{ value: 'no' }]), 'a wrong answer was written', { asking, sent: answers(mark) });
    });
    await step('two questions of one turn are answered one after the other', async () => {
      const mark = app.sent.length, seen = () => app.got.filter((f) => f.payload.event?.type === 'extension_ui_request').length, n = seen();
      await send('两个问题'); await press(app, '允许一次', WAITING);
      await until(() => seen() === n + 2, 'the second question', 15000); await asked();
      await press(app, '拒绝', WAITING); await goneOn('两个之后');
      return expect(same(answers(mark), [{ value: 'once' }, { value: 'no' }]), 'not two answers', { sent: answers(mark) });
    });
    await step('after a restart an open question is back and an answered one is not', async () => {
      await send('断线之前');
      const mark = app.sent.length;
      await app.restart(); await watch(app);
      await until(async () => (await app.paneUids()).includes(uid), 'the pane', 15000);
      await enterGui(app, uid);
      const bar = await asked();
      await press(app, '允许一次', WAITING); await goneOn('断线之后'); await sleep(500);
      return expect(!/还有/.test(bar) && await ask(app, 'group', WAITING) === null && same(answers(mark), [{ value: 'once' }]), 'more than the open question is back', { bar, sent: answers(mark) });
    });
    cannot('answer-request: a question that runs out, and "还有一个"', 'the lab gives a question two minutes and asks one at a time; unit tests cover both');
    cannot('answer-request: the answer as the Agent got it', 'the lab does not write it down; the frame of the app and what the Agent does next are checked');
  },

  async 'read-cards'({ app, step, uid }) {
    await enterGui(app, uid);
    await write(app, '先说一句'); // the Agent names its commands with its first turn
    await until(async () => (await ask(app, 'log')).includes('命令已报出'), 'the first answer', 15000);
    const listed = async (name) => { await write(app, '/', { enter: false }); return until(async () => { const o = await ask(app, 'options'); return o.some((x) => x.includes(name)) && o; }, name + ' in the list', 8000); };
    await must(step('one slash asks once and lists what the Agent has, with its hint', async () => {
      const mark = app.sent.length, list = await listed('/usage'), sent = frames(app, 'slash_commands_request', mark).length;
      await picture(app, 'slash-menu');
      return expect(list.find((x) => x.includes('/usage')).includes('[周期]') && sent === 1, 'not the list of the Agent', { list, sent });
    }));
    await step('choosing it writes it into the draft and sends nothing', async () => {
      const mark = app.sent.length;
      await press(app, '/usage');
      const got = { draft: await ask(app, 'draft'), sent: commands(app, 'prompt', mark).length };
      return expect(got.draft === '/usage ' && got.sent === 0, 'another draft, or sent', got);
    });
    await step('the answer is a card; an unknown limit is 未知 and has no bar', async () => {
      await write(app, '本周');
      const card = await until(() => ask(app, 'group', CARD.title), 'the card', 15000), bars = await ask(app, 'bars', CARD.title);
      await picture(app, 'info-card-unknown-limit');
      return expect(['42.5%', '$1.50', '未知', '甲模型', '/usage'].every((x) => card.includes(x)) && !card.includes('$0') && same(bars, [42.5]), 'not the card of the script', { card, bars });
    });
    await step('a command added meanwhile is in the next list', async () => { const list = await listed('/added'); return expect(list.some((x) => x.includes('/usage')), 'the others are gone', { list }); });
    cannot('read-cards: a command for the terminal', 'the lab passes no terminal_only on; unit tests cover the mark, the draft and the way to the terminal');
    cannot('read-cards: a host without cards', 'the lab has no switch to leave out a capability; unit tests cover the text shown instead');
  },

  async 'keep-parity'({ app, step, uid }) {
    const panes = await app.panes(), tabs = (await app.tabs()).length;
    await must(step('the menu turns this pane alone into the conversation, in the same place', async () => {
      await enterGui(app, uid);
      const now = await app.panes();
      return expect(same(now.map((p) => [p.uid, p.rect]), panes.map((p) => [p.uid, p.rect])) && (await app.tabs()).length === tabs, 'the layout moved', { panes, now });
    }));
    await step('the header shows the verdict of the host, and none that the host did not give', async () => {
      const ready = app.got.findLast((f) => f.type === 'conversation_ready' && f.payload.history_mode === 'windowed').payload;
      await picture(app, 'conversation-header');
      const got = { said: ready.parity?.state ?? null, apart: ready.separate_store === true, mark: await ask(app, 'marked', '与终端一致'), separate: await ask(app, 'marked', '另开的图形界面对话') };
      if (!got.said) cannot('keep-parity: 与终端一致', 'the lab gave no verdict for a session that starts in the GUI; unit tests cover the mark');
      return expect(got.mark === (got.said === 'same') && got.separate === got.apart, 'the header says something else', got);
    });
    await step('the session answers in the conversation, and its menu offers the terminal in place of the GUI', async () => {
      await write(app, '还在吗');
      await until(async () => (await ask(app, 'log')).includes('一直都在'), 'the answer', 15000);
      const mark = app.sent.length, menu = (await app.menuOf({ pane: uid }))?.map((i) => i.text) ?? [];
      return expect(menu.includes(TO_TERMINAL) && !menu.includes(TO_GUI) && commands(app, 'switch_mode', mark).length === 0, 'not offered', { menu });
    });
    await step('back to the terminal and into the GUI again, in the same place', async () => {
      const mark = app.sent.length;
      await app.rightClick({ pane: uid }); await app.choose(TO_TERMINAL);
      await until(async () => await ask(app, 'draft') === null, 'the terminal', 30000); await sleep(1500);
      await picture(app, 'switched-to-terminal');
      await enterGui(app, uid); await sleep(500);
      await picture(app, 'switched-back-to-gui');
      const now = await app.panes(), got = { switched: commands(app, 'switch_mode', mark).map((c) => c.mode ?? c.target), same: same(now.map((p) => [p.uid, p.rect]), panes.map((p) => [p.uid, p.rect])), mark: await ask(app, 'marked', '与终端一致'), log: await ask(app, 'log') };
      return expect(got.switched.length === 2 && got.same, 'not there and back', got);
    });
    cannot('keep-parity: the GUI chosen on another device', 'this run has one device; unit tests cover it');
    cannot('keep-parity: a refusal for another proxy, and a separate history', 'the lab cannot stage them; unit tests cover both');
    cannot('keep-parity: a real Pi', 'needs the real CLI with a scripted model on macmini, not this replay');
  },

  async 'long-turn'({ app, step, uid }) {
    await enterGui(app, uid);
    await write(app, '想很久');
    await step('what was sent leaves the composer while the Agent still works', async () => {
      await sleep(4000); await picture(app, 'long-turn-4s');
      const got = { draft: await ask(app, 'draft'), confirming: await ask(app, 'reads', '正在确认发送'), log: await ask(app, 'log') };
      return expect(got.log.includes('想很久') && got.draft === '' && !got.confirming, 'the host has the message, yet the page still waits for the word that it was sent', got);
    });
    await step('a turn of more than 15 seconds is not called unsent', async () => {
      await sleep(12000); await picture(app, 'long-turn-16s');
      const got = { draft: await ask(app, 'draft'), timedOut: await ask(app, 'reads', '发送确认超时') };
      return expect(!got.timedOut, 'it says the sending timed out', got);
    });
    await until(async () => (await ask(app, 'log')).includes('想好了'), 'the answer', 15000);
  },

  async 'default-mode'({ app, step, uid }) {
    const GROUP = '新建 Agent 的打开方式', settings = async () => { await app.click({ css: '.sidebar-settings-btn' }); return until(() => ask(app, 'choice', GROUP), 'the setting', 5000); };
    const picked = (c) => c?.find((x) => x.on)?.name;
    await must(step('a new install says 终端; at 1400 by 1000 the group needs no scrolling', async () => {
      await app.view({ width: 1400, height: 1000, density: 1 });
      const got = { picked: picked(await settings()), whole: await ask(app, 'whole', GROUP) };
      await picture(app, 'settings-1000');
      await app.view({ width: 1400, height: 860, density: 1 }); await sleep(300); await picture(app, 'settings-860'); await app.view({ width: 1400, height: 1000, density: 1 });
      return expect(got.picked === '终端' && got.whole === true, 'another default, or cut off', got);
    }));
    await step('图形界面 survives a restart and changes no open session', async () => {
      await press(app, '图形界面', GROUP, 'radiogroup'); await press(app, '完成');
      const covered = await ask(app, 'draft');
      await sleep(800); await app.restart(); await watch(app);
      const got = { covered, picked: picked(await settings()), after: await ask(app, 'draft') };
      await press(app, '完成');
      return expect(got.covered === null && got.after === null && got.picked === '图形界面', 'lost, or it changed a session', got);
    });
    const form = async (task) => {
      await app.click({ pane: uid }); await app.newAgent();
      const mode = await until(() => ask(app, 'choice', '打开方式'), 'the form', 5000);
      await app.click({ css: '#new-agent-name' }); await app.insert(task);
      return mode;
    };
    await step('the form preselects it and the new tab is a conversation from the start', async () => {
      const mark = app.sent.length, before = await app.paneUids(), mode = picked(await form('新会话'));
      await picture(app, 'new-agent');
      await press(app, '创建');
      await until(async () => await ask(app, 'draft') !== null, 'the conversation', 30000);
      const got = { mode, asked: frames(app, 'conversation_create', mark).length, terminal: frames(app, 'create_agent', mark).length, switched: commands(app, 'switch_mode', mark).length, opened: (await app.paneUids()).filter((x) => !before.includes(x)).length };
      await write(app, '新会话');
      await until(async () => (await ask(app, 'log')).includes('新会话的回答'), 'its answer', 15000);
      return expect(same(got, { mode: '图形界面', asked: 1, terminal: 0, switched: 0, opened: 1 }), 'not straight into the conversation', got);
    });
    await step('终端 chosen in the form is for once', async () => {
      const mark = app.sent.length;
      await app.openTab(uid); await form('在终端');
      await press(app, '终端', '打开方式', 'radiogroup'); await press(app, '创建');
      await until(() => frames(app, 'create_agent', mark).length === 1, 'the request', 5000);
      await until(async () => await ask(app, 'choice', '打开方式') === null || await ask(app, 'spot', '取消'), 'the host to answer', 30000);
      if (await ask(app, 'choice', '打开方式')) await press(app, '取消');
      await sleep(1000); await app.openTab(uid);
      const next = picked(await form('不提交'));
      await app.escape();
      return expect(next === '图形界面' && frames(app, 'conversation_create', mark).length === 0, 'the setting changed, or a conversation was asked for', { next });
    });
    cannot('default-mode: an unsupported Agent and a failed start', 'the lab does not say how to stage them; unit tests cover both');
  },
};

/* ——— run ——— */

const only = arg('only')?.split(',') ?? Object.keys(CASES);
if (only.some((name) => !CASES[name])) usage('unknown case: ' + only.join());
for (const name of only) {
  const step = (what, run) => receipt.step(name + ': ' + what, run);
  const lab = new AcpLab({ dir: join(work, String(only.indexOf(name))), turns: TURNS[name] });
  let app;
  if (await step('the lab starts, isolated', async () => { await lab.start(); return { url: lab.url, evidence: lab.evidence }; })) {
    try {
      const [first] = await direct(lab);
      if (!first) throw new Error('the lab lists no session');
      app = new App({ bundle: 'none', debugPort, profile: join(work, name + '-profile'), devices: [lab.device], scripts: [HISTORY] });
      await app.start(); await watch(app);
      const uid = lab.uid(first.ref);
      await until(async () => (await app.rows()).some((r) => r.key === uid), 'the session in the list', 20000);
      await app.openTab(uid);
      await CASES[name]({ app, step, uid });
    } catch (error) { await step('the case runs to its end', () => { throw error; }); }
    if (app) {
      await app.shot(join(out, name + '.png')).catch(() => {});
      await step('no script error, and 9900 was never tried', async () => { await app.quit(); return expect(app.errors.length === 0 && !app.refused, 'see the values', { errors: app.errors, refused: app.refused }); });
      await app.dispose();
    }
    await step('the lab used every turn, refused no connection and left nothing running', async () => { const end = await lab.stop(); return expect(end.code === 0, 'see its result', end); });
  }
}
door.close();
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exitCode = receipt.write(join(out, 'receipt.json')) ? 1 : untested.length ? 3 : 0;
