// The first connection after the page starts, and a connection that was lost.
// Contract: win:diff/transport/replay as ruled for wave 2 (2026-12-24): restored panes are on the page before the
// host answers. On the first connection each asks once, for its real size: neither at the cautious grid of a
// phone, nor twice because the pane was built again. Only a connection that was there and was lost is
// resumed at that grid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as page from './perf-dom.js';
import { openApp, leaf, split, tab, session, uid } from './perf-app.js';
import { Client } from '../src/core/client.js';

const A = (ref) => uid('A', ref);
const refs = Array.from({ length: 8 }, (_, i) => `s${i + 1}`);
const all = refs.map((ref) => session(ref));
/** Eight panes in four tabs, so six of them are hidden. */
const restored = () => ({ hosts: { A: all }, tabs: [0, 2, 4, 6].map((i) => tab(refs[i], split('x', leaf(A(refs[i])), leaf(A(refs[i + 1]))))) });
const PHONE = '46x44';
const half = (width) => `${Math.floor((width / 2 - 3) / 8)}x40`; // 8 px cells; 600 px hold 40 rows of 15 px
const REAL = half(900);

/** What a connection was asked for, by session, in order. */
const asked = (wire, list = refs) => Object.fromEntries(list.map((ref) => [ref, wire.sent
  .filter((f) => (f.type === 'subscribe' || f.type === 'resize') && f.payload.ref === ref)
  .map((f) => `${f.type} ${f.payload.cols}x${f.payload.rows}`)]));
const each = (...frames) => Object.fromEntries(refs.map((ref) => [ref, frames]));
const grids = (p) => Object.fromEntries(refs.map((ref) => { const { term } = p.terminal(A(ref)); return [ref, [`${term.cols}x${term.rows}`]]; }));
/** Everything that is sent late has gone out. */
const rest = async () => { await page.settle(); await page.sleep(300); await page.settle(); };

// Which moment is the bad one depends on the machine, so the first 30 ms are tried throughout.
for (const later of [false, true]) {
  test(`first connection, 0 to 30 ms after the panes${later ? ', the host saying later that no phone is there' : ''}: each asks once, for its real size`, async (t) => {
    const wrong = {};
    for (const login of [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30]) {
      await t.test(`${login} ms`, async (sub) => {
        const p = await openApp(sub, { ...restored(), login, phone: later ? null : false });
        if (later) p.attached('A', all, false);
        await rest();
        for (const [ref, frames] of Object.entries(asked(p.wire('A')))) {
          if (frames.join() !== `subscribe ${REAL}`) (wrong[`${login} ms`] ??= {})[ref] = frames;
        }
        if (Object.values(grids(p)).some(([grid]) => grid !== REAL)) (wrong[`${login} ms`] ??= {}).terminals = grids(p);
      });
    }
    assert.deepEqual(wrong, {}, `${Object.keys(wrong).length} of 14 first connections`);
  });
}

test('first connection, 200 ms after the panes: each asks once, for its real size', async (t) => {
  const p = await openApp(t, { ...restored(), login: 200 });
  await rest();
  assert.deepEqual(asked(p.wire('A')), each(`subscribe ${REAL}`));
  assert.deepEqual(grids(p), each(REAL), 'the terminals themselves');
});

test('a window resized before the first connection: each pane asks once, for the size it has by then', async (t) => {
  const p = await openApp(t, { ...restored(), login: 5, beforeLogin: async () => {
    page.stage.width = 700;
    await page.settle();
    await page.sleep(200); // the size has come to rest
    await page.settle();
  } });
  await rest();
  assert.deepEqual(asked(p.wire('A'), ['s1', 's2']), { s1: [`subscribe ${half(700)}`], s2: [`subscribe ${half(700)}`] });
});

test('a phone that is attached takes the panes to its grid; nothing asks for another then, nor does a pane opened later', async (t) => {
  const p = await openApp(t, { hosts: { A: all }, tabs: [tab('s1', leaf(A('s1')))], login: 5, phone: null });
  await rest();
  p.attached('A', all, true); // the host tells who is there once a session is subscribed
  const before = p.wire('A').sent.length;
  p.attached('A', all, true); // and may tell it again
  await rest();
  assert.equal(p.terminal(A('s1')).term.cols, 46);
  p.side().onOpenAgent(p.side().agents.find((x) => x.ref === 's3').key, 'double');
  await rest();
  const later = p.wire('A').sent.slice(before).filter((f) => f.type === 'subscribe' || f.type === 'resize');
  assert.deepEqual([...new Set(later.map((f) => `${f.payload.cols}x${f.payload.rows}`))], [PHONE]);
  assert.deepEqual(asked(p.wire('A')).s3, [`subscribe ${PHONE}`]);
});

// The App takes its panes down when a connection is lost, so what is resumed shows only below it.
for (const [who, options] of [['a paired host', { url: 'ws://paired.invalid/ws', token: 'synthetic' }], ['this computer without a token', { url: 'ws://127.0.0.1:1/ws', token: '' }]]) {
  test(`${who}: what was asked for before the first connection is sent as it was; after a loss, at the grid of a phone`, (t) => {
    const sent = [];
    const socket = () => ({ readyState: 1, send: (text) => sent.push(JSON.parse(text)), close() {} });
    const client = new Client({ ...options, wsFactory: socket });
    t.after(() => client.close?.());
    const login = () => {
      client.handleOpen();
      if (options.token) client.handleMessage(JSON.stringify({ v: 1, type: 'auth_ack', payload: { ok: true } }));
    };
    const subscribed = () => sent.filter((f) => f.type === 'subscribe').map(({ payload: p }) => [p.ref, p.cols, p.rows, p.client_type, p.retain_pane_size]);
    client.connect();
    client.subscribe('a', 24, 80);
    client.subscribe('b', 40, 100);
    client.subscribe('b', 41, 101);
    login();
    assert.deepEqual(subscribed(), [['a', 80, 24, 'desktop', true], ['b', 101, 41, 'desktop', true]]);
    client.handleClose({ code: 1006, reason: 'lost' });
    sent.length = 0;
    client.ws = socket();
    login();
    assert.deepEqual(subscribed(), [['a', 46, 44, 'desktop', true], ['b', 46, 44, 'desktop', true]]);
  });
}
