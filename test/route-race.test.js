// Several routes to one host: who is tried when, who wins and how the losers end.
// Contract: win:diff/device/host-proof, shared:device/host-routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sleep } from './stage1-app-fixture.js';
import { settle } from './stage3-fixture.js';

const load = async () => (await import('../src/core/routeRace.js')).raceRoutes;
const failure = (code) => Object.assign(new Error(code), { code });
/** Attempts that the test finishes by hand; `log` is the order in which routes start. */
function table() {
  const log = [], runs = {};
  const attempt = (route, signal) => new Promise((resolve, reject) => {
    log.push(route);
    runs[route] = { signal, win: resolve, lose: (code) => reject(failure(code)), at: performance.now() };
  });
  return { log, runs, attempt };
}
/** A head start no test waits for: with it, whoever needs it runs into the test's own limit. */
const slow = { staggerMs: 4000, timeoutMs: 4000 }, quick = { timeout: 2000 };

test('the preferred route runs alone and wins alone', async () => {
  const race = await load();
  const s = table();
  const result = race({ routes: ['a', 'b'], attempt: s.attempt, staggerMs: 60, timeoutMs: 5000 });
  await settle();
  s.runs.a.win('A');
  assert.deepEqual(await result, { route: 'a', value: 'A' });
  await sleep(120);
  assert.deepEqual(s.log, ['a'], 'the next route never starts');
});
test('a silent preferred route is joined by the next after the head start, and is stopped when that one wins', async () => {
  const race = await load();
  const s = table();
  const result = race({ routes: ['a', 'b', 'c'], attempt: s.attempt, staggerMs: 80, timeoutMs: 5000 });
  await sleep(20);
  assert.deepEqual(s.log, ['a']);
  await sleep(100);
  assert.deepEqual(s.log, ['a', 'b']);
  s.runs.b.win('B');
  assert.deepEqual(await result, { route: 'b', value: 'B' });
  assert.equal(s.runs.a.signal.aborted, true);
  s.runs.a.win('late');
  await sleep(100);
  assert.deepEqual(s.log, ['a', 'b'], 'nothing starts after the race');
});
test('the slower preferred route can still win after the next has started', async () => {
  const race = await load();
  const s = table();
  const result = race({ routes: ['a', 'b'], attempt: s.attempt, staggerMs: 10, timeoutMs: 5000 });
  await sleep(50);
  s.runs.a.win('A');
  assert.deepEqual(await result, { route: 'a', value: 'A' });
  assert.equal(s.runs.b.signal.aborted, true);
});
test('a failure hands over at once instead of waiting for the head start', quick, async () => {
  const race = await load();
  const s = table();
  const result = race({ routes: ['a', 'b'], attempt: s.attempt, ...slow });
  await settle();
  s.runs.a.lose('unreachable');
  await settle();
  assert.deepEqual(s.log, ['a', 'b']);
  s.runs.b.win('B');
  assert.deepEqual(await result, { route: 'b', value: 'B' });
});
test('a route that throws synchronously is a failure like any other', quick, async () => {
  const race = await load();
  assert.deepEqual(await race({ routes: ['a', 'b'], attempt: (r) => { if (r === 'a') throw failure('unreachable'); return Promise.resolve('B'); }, ...slow }), { route: 'b', value: 'B' });
});
test('the race is refused only when every route is; a wrong proof counts as refused', quick, async () => {
  const race = await load();
  const run = (...codes) => race({ routes: codes.map((c, i) => [i, c]), attempt: async ([, code]) => { throw failure(code); }, ...slow });
  for (const codes of [['auth'], ['auth', 'auth'], ['proof_rejected'], ['proof_rejected', 'auth', 'proof_rejected']]) {
    await assert.rejects(run(...codes), { code: 'auth' }, codes.join());
  }
  for (const [codes, code] of [[['auth', 'unreachable'], 'unreachable'], [['proof_rejected', 'identity_mismatch', 'unreachable'], 'identity_mismatch'], [['http_status', 'auth'], 'http_status']]) {
    await assert.rejects(run(...codes), { code }, codes.join());
  }
});
test('a silent route is given up after its own time and stopped', async () => {
  const race = await load();
  const s = table();
  await assert.rejects(race({ routes: ['a', 'b'], attempt: s.attempt, staggerMs: 20, timeoutMs: 60 }), (e) => e?.code !== 'auth');
  assert.deepEqual(s.log, ['a', 'b']);
  assert.deepEqual([s.runs.a.signal.aborted, s.runs.b.signal.aborted], [true, true]);
});
test('the head start is one second and each route has eight', { timeout: 15_000 }, async () => {
  const race = await load();
  const s = table(), begin = performance.now();
  await assert.rejects(race({ routes: ['a', 'b'], attempt: s.attempt }), (e) => e?.code !== 'auth');
  const lead = s.runs.b.at - s.runs.a.at, whole = performance.now() - begin;
  assert.ok(lead > 950 && lead < 1800, `head start ${Math.round(lead)} ms`);
  assert.ok(whole > 8900 && whole < 11_000, `both silent routes end after ${Math.round(whole)} ms`);
});
