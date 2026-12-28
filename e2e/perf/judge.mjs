#!/usr/bin/env node
/**
 * Old against new, by paired differences and a noise floor (shared:release/paired).
 *
 *   node e2e/perf/judge.mjs <folder with noise.json, bad.json, pairs.json>   writes verdict.json
 *   node e2e/perf/judge.mjs --table <folder with noise.json, pairs.json>             an edge scene: the numbers only
 *   node e2e/perf/judge.mjs --kinds <folder with kinds.json>             agents that redraw in ways of their own: the numbers only
 *   node e2e/perf/judge.mjs --self-test
 *
 * A run is summed up by the mean of its actions: a switch takes one or two display
 * frames, so its median jumps between the two. Median and p95 are listed beside it
 * and can fail the build as well.
 *
 * Noise floor: the largest relative difference seen in any old-against-old pair,
 * per measure. Better: the middle paired difference is below minus the floor and
 * at least four fifths of the pairs agree. Worse: above both the floor and 5%.
 * Everything between is "unproven", never "better".
 *
 * The floor counts only for what was measured like it: another window, number of actions, old
 * build or computer (CONDITIONS), or one that was not written down, voids the benchmark.
 *
 * Measures marked "info" came with wave 2. They are shown and never decide: "disk" is what
 * reached the disk ("io" is everything read and written, pipes and sockets too), and is
 * "not measured" where the counter did not pass its own check.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** least: smaller old values are treated as this much, so that a few milliseconds are not "50% worse". */
export const MEASURES = {
  'cpu.background': { primary: true, unit: 'ms', least: 200 },
  'open.new': { primary: true, unit: 'ms', least: 20 },
  switch: { primary: true, unit: 'ms', least: 16 },
  resize: { primary: true, unit: 'ms', least: 16 },
  'io.app': { primary: true, unit: 'bytes', least: 1 << 20 },
  'cpu.idle': { unit: 'ms', least: 200 },
  'cpu.foreground': { unit: 'ms', least: 200 },
  'cpu.service': { unit: 'ms', least: 200 },
  'io.service': { unit: 'bytes', least: 1 << 20 },
  'launch.warm': { unit: 'ms', least: 50 },
  'launch.cold': { unit: 'ms', least: 50 },
  return: { unit: 'ms', least: 16 },
  split: { unit: 'ms', least: 16 },
  first: { unit: 'ms', least: 16 },
  echo: { unit: 'ms', least: 16 },
  'echo.warm': { info: true, unit: 'ms', least: 16 },
  'disk.app.read': { info: true, unit: 'bytes', least: 1 << 20 },
  'disk.app.write': { info: true, unit: 'bytes', least: 1 << 20 },
  'disk.service.read': { info: true, unit: 'bytes', least: 1 << 20 },
  'disk.service.write': { info: true, unit: 'bytes', least: 1 << 20 },
};
/** Opening such a session: its first line, its last line. A new window size: the same two. */
const KINDS = Object.fromEntries(['marked', 'wrap', 'stages', 'spin', 'deaf'].flatMap((k) => ['open', 'opened', ...(k === 'deaf' ? [] : ['resize', 'resized'])].map((what) => [k + '.' + what, { info: true, unit: 'ms', least: 16 }])));
const MIN = { pairs: 5, switch: 100, resize: 100 };
const LAUNCHES = 6;
/** What the noise floor and the comparison must have in common. */
const CONDITIONS = {
  'sampling window': (set) => set.window,
  'actions per run': (set) => set.actions,
  'commit of the old build': (set) => set.commits?.old,
  'SHA-256 of the old build': (set) => set.exes?.old,
  'Windows build': (set) => set.facts?.build,
  'screen width': (set) => set.facts?.width,
  'refresh rate': (set) => set.facts?.refresh,
  'power scheme': (set) => set.facts?.power,
};

/** Every condition that differs or that a side did not write down. */
export function unlike(noise, pairs) {
  return Object.entries(CONDITIONS).flatMap(([name, of]) => {
    const [x, y] = [noise, pairs].map((set) => of(set) ?? 'not written down');
    return x === y && x !== 'not written down' ? [] : [name + ': ' + x + ' for the noise floor, ' + y + ' for the new build'];
  });
}

/**
 * The WSL launches of one warm start, from the ledger before and after it; null when they were not measured.
 * A warm start always asks WSL, so none written down says that the ledger failed, not that there was none.
 */
export function launchesOf(before, after) {
  const calls = (after ?? []).slice(before?.length ?? 0).filter((l) => l.event === 'call');
  return calls.length ? calls : null;
}

const sorted = (list) => [...list].sort((a, b) => a - b);
export const middle = (list) => { const s = sorted(list), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
export const p95 = (list) => { const s = sorted(list); return s[Math.ceil(s.length * 0.95) - 1]; };
const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
const STATS = { mean, middle, p95 };

/** Relative paired differences of one measure and statistic; null when a side has no value. */
export function differences(pairs, id, stat, least) {
  const list = pairs.map(({ a, b }) => {
    const [x, y] = [a, b].map((r) => (r.samples[id]?.length ? STATS[stat](r.samples[id]) : null));
    return x === null || y === null ? null : (y - x) / Math.max(x, least);
  });
  return list.length && list.every((d) => d !== null) ? list : null;
}

export function compare(noise, pairs, measures = MEASURES) {
  const rows = [];
  for (const [id, m] of Object.entries(measures)) for (const stat of ['mean', 'middle', 'p95']) {
    const all = (arm) => pairs.flatMap((p) => p[arm].samples[id] ?? []);
    if (stat !== 'mean' && all('a').length <= pairs.length) continue; // one value per run
    const quiet = differences(noise, id, stat, m.least), diff = differences(pairs, id, stat, m.least);
    const row = { id, stat, primary: !!m.primary && stat === 'mean', info: !!m.info, unit: m.unit, count: [all('a').length, all('b').length] };
    if (!quiet || !diff) { rows.push({ ...row, verdict: 'not measured' }); continue; }
    const floor = Math.max(...quiet.map(Math.abs)), mid = middle(diff), agree = diff.filter((d) => Math.sign(d) === Math.sign(mid)).length / diff.length;
    rows.push({ ...row, old: STATS[stat](all('a')), new: STATS[stat](all('b')), worst: [Math.max(...all('a')), Math.max(...all('b'))], floor, diff: mid, each: diff,
      verdict: mid > Math.max(floor, 0.05) ? 'worse' : mid < -floor && agree >= 0.8 ? 'better' : 'unproven' });
  }
  return rows;
}

export function judge({ noise, bad, pairs }) {
  const rows = compare(noise.pairs, pairs.pairs), void_ = [], fail = [], open = [], owner = [];
  const news = pairs.pairs.map((p) => p.b), records = [...noise.pairs, ...pairs.pairs].flatMap((p) => [p.a, p.b]);
  if (!bad.cases?.length || bad.cases.some((c) => !c.red)) void_.push('a bad sample was not caught: ' + (bad.cases ?? []).filter((c) => !c.red).map((c) => c.name));
  for (const line of unlike(noise, pairs)) void_.push('measured under other conditions: ' + line);
  if (Date.parse(noise.finishedAt) > Date.parse(pairs.startedAt)) void_.push('the noise floor was not fixed before the new build was measured');
  for (const [name, set] of [['noise', noise], ['new', pairs]]) if (set.pairs.length < MIN.pairs) void_.push(name + ': ' + set.pairs.length + ' pairs, at least ' + MIN.pairs + ' needed');
  for (const id of ['switch', 'resize']) for (const arm of ['a', 'b']) { const n = pairs.pairs.flatMap((p) => p[arm].samples[id] ?? []).length; if (n < MIN[id]) void_.push(id + ': ' + n + ' actions, at least ' + MIN[id] + ' needed'); }
  for (const p of [...noise.pairs, ...pairs.pairs]) if (p.a.volume !== p.b.volume) void_.push('pair ' + p.n + ': the two builds got different output');
  if (records.some((r) => r.late)) void_.push('a launch was over before the gauge was in place');
  if (records.some((r) => r.reached9900)) void_.push('port 9900 was reached');
  for (const r of news) for (const f of r.failures) fail.push(f.action + ': ' + f.why);
  for (const r of rows) if (r.verdict === 'worse' && !r.info) fail.push(r.id + ' ' + r.stat + ' is ' + Math.round(r.diff * 100) + '% worse');
  for (const r of news) if (r.launches !== null && r.launches > LAUNCHES) fail.push('a warm start asked WSL ' + r.launches + ' times');
  for (const r of rows) if (r.primary && r.verdict !== 'better' && r.verdict !== 'worse') open.push(r.id + ' ' + r.verdict);
  if (news.some((r) => !r.launches)) open.push('WSL launches not measured');
  const peak = middle(pairs.pairs.map((p) => p.b.memory / p.a.memory - 1));
  if (!(peak <= 0.1)) owner.push('peak memory ' + Math.round(peak * 100) + '% higher');
  const verdict = void_.length ? 'void' : fail.length ? 'fail' : open.length ? 'unproven' : 'pass';
  return { verdict, void: void_, fail, unproven: open, owner, memory: peak, oldFailures: pairs.pairs.flatMap((p) => p.a.failures), rows };
}

export function table(rows) {
  const pct = (x) => (x * 100).toFixed(1) + '%', num = (x) => String(Math.round(x * 10) / 10);
  return rows.map((r) => [(r.primary ? '* ' : r.info ? 'i ' : '  ') + r.id.padEnd(18), r.stat.padEnd(6), r.verdict.padEnd(12), ...(r.old === undefined ? [] : [num(r.old) + ' -> ' + num(r.new) + ' ' + r.unit, 'diff ' + pct(r.diff), 'floor ' + pct(r.floor), 'max ' + r.worst.map(num).join('/'), 'n ' + r.count.join('/')])].join('  ')).join('\n');
}

/* ——— the judge itself, on made-up data with a known answer ——— */

function selfTest() {
  let seed = 7;
  const wobble = () => { seed = (seed * 16807) % 2147483647; return 1 + ((seed % 1000) / 1000 - 0.5) * 0.04; };
  const run = (factor = {}, extra = {}) => ({
    samples: Object.fromEntries(Object.keys(MEASURES).map((id) => { const one = wobble(), size = MEASURES[id].unit === 'bytes' ? 5e7 : 1000; return [id, Array.from({ length: ['switch', 'resize'].includes(id) ? 20 : 1 }, () => size * one * (factor[id] ?? 1))]; })),
    failures: [], volume: 100, memory: 1e8, launches: 5, late: false, reached9900: false, ...extra,
  });
  const set = (make, n = 5) => Array.from({ length: n }, (_, i) => ({ n: i + 1, a: run(), b: make(i) }));
  const faster = { 'cpu.background': 0.6, 'open.new': 0.7, switch: 0.7, resize: 0.6, 'io.app': 0.5 };
  const same = { window: 60, actions: 40, commits: { old: 'c0' }, exes: { old: 'e0' }, facts: { build: '26200', width: 3840, refresh: 60, power: 'balanced' } };
  const base = { noise: { ...same, pairs: set(() => run()), finishedAt: '2026-01-01T00:00:00Z' }, bad: { cases: [{ name: 'slow', red: true }] }, pairs: { ...same, pairs: set(() => run(faster)), startedAt: '2026-01-01T01:00:00Z' } };
  const with_ = (make, more = {}) => ({ ...base, pairs: { ...base.pairs, pairs: set(make) }, ...more });
  const cases = [
    ['a clear gain passes', base, 'pass'],
    ['no difference is unproven', with_(() => run()), 'unproven'],
    ['one missing measure is unproven', with_(() => { const r = run(faster); delete r.samples['io.app']; return r; }), 'unproven'],
    ['one slower secondary measure fails', with_(() => run({ ...faster, 'cpu.idle': 1.2 })), 'fail'],
    ['more bytes on disk alone do not fail', with_(() => run({ ...faster, 'disk.app.write': 2, 'echo.warm': 2 })), 'pass'],
    ['a disk counter that is not there does not count', with_(() => { const r = run(faster); delete r.samples['disk.service.read']; return r; }), 'pass'],
    ['another session on screen once fails', with_((i) => run(faster, i === 2 ? { failures: [{ action: 'switch', why: 'another session' }] } : {})), 'fail'],
    ['seven WSL launches fail', with_(() => run(faster, { launches: 7 })), 'fail'],
    ['launches not measured once are unproven', with_((i) => run(faster, i === 2 ? { launches: null } : {})), 'unproven'],
    ['a warm start without any launch was not measured', with_((i) => run(faster, i === 2 ? { launches: 0 } : {})), 'unproven'],
    ['an uncaught bad sample voids', { ...base, bad: { cases: [{ name: 'slow', red: false }] } }, 'void'],
    ['noise measured afterwards voids', { ...base, noise: { ...base.noise, finishedAt: '2026-01-02T00:00:00Z' } }, 'void'],
    ['four pairs void', { ...base, pairs: { ...base.pairs, pairs: base.pairs.pairs.slice(1) } }, 'void'],
    ['different output voids', with_(() => run(faster, { volume: 99 })), 'void'],
  ];
  let wrong = 0;
  for (const [name, data, want] of cases) { const got = judge(data).verdict; if (got !== want) wrong += 1; console.log((got === want ? 'PASS ' : 'FAIL ') + name + ' (' + got + ')'); }
  const line = (event) => ({ event });
  for (const [name, before, after, want] of [
    ['no ledger is not measured', null, null, null], ['a ledger without a new line is not measured', [line('call')], [line('call')], null],
    ['a ledger that only came with the start counts from its beginning', null, [line('call'), line('end'), line('call')], 2],
    ['only calls after the start count', [line('call'), line('end')], [line('call'), line('end'), line('call'), line('end')], 1],
  ]) { const got = launchesOf(before, after)?.length ?? null; if (got !== want) wrong += 1; console.log((got === want ? 'PASS ' : 'FAIL ') + name + ' (' + got + ')'); }
  // Every condition, changed on one side and missing on one side, voids and is named.
  for (const [name, change, lose] of [
    ['sampling window', { window: 5 }, { window: undefined }], ['actions per run', { actions: 4 }, { actions: undefined }],
    ['commit of the old build', { commits: { old: 'c1' } }, { commits: {} }], ['SHA-256 of the old build', { exes: { old: 'e1' } }, { exes: { old: null } }],
    ...[['Windows build', 'build', '1'], ['screen width', 'width', 1], ['refresh rate', 'refresh', 1], ['power scheme', 'power', 'saver']]
      .map(([name, key, value]) => [name, { facts: { ...same.facts, [key]: value } }, { facts: { ...same.facts, [key]: undefined } }]),
  ]) for (const [how, more] of [['another ', change], ['no ', lose]]) for (const side of ['noise', 'pairs']) {
    const got = judge({ ...base, [side]: { ...base[side], ...more } }), ok = got.verdict === 'void' && got.void.length === 1 && got.void[0].includes(name);
    if (!ok) wrong += 1;
    console.log((ok ? 'PASS ' : 'FAIL ') + how + name + ' in ' + side + ' voids (' + got.void + ')');
  }
  const heavy = judge(with_(() => run(faster, { memory: 1.2e8 }))).owner.length === 1;
  console.log((heavy ? 'PASS ' : 'FAIL ') + 'more memory goes to the owner');
  const kinds = (factor) => ({ samples: Object.fromEntries(Object.keys(KINDS).map((id) => [id, [1000 * wobble() * factor, 1000 * wobble() * factor]])) });
  const rows = compare(set(() => 0).map(() => ({ a: kinds(1), b: kinds(1) })), set(() => 0).map(() => ({ a: kinds(1), b: kinds(0.5) })), KINDS), table_ = rows.length === 3 * 18 && rows.every((r) => r.verdict === 'better');
  console.log((table_ ? 'PASS ' : 'FAIL ') + 'the other table has every row');
  return wrong || !heavy || !table_ ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv[2] === '--self-test') process.exit(selfTest());
  if (process.argv[2] === '--table') { const [n, p] = ['noise', 'pairs'].map((x) => JSON.parse(readFileSync(join(process.argv[3], x + '.json'), 'utf8'))), off = unlike(n, p); console.log(off.length ? off.map((line) => 'void: measured under other conditions: ' + line).join('\n') : table(compare(n.pairs, p.pairs))); process.exit(off.length ? 1 : 0); }
  if (process.argv[2] === '--kinds') { const { noise, pairs } = JSON.parse(readFileSync(join(process.argv[3], 'kinds.json'), 'utf8')); console.log(table(compare(noise, pairs, KINDS))); process.exit(0); }
  const dir = process.argv[2], file = (n) => join(dir ?? '', n + '.json');
  if (!dir || ['noise', 'bad', 'pairs'].some((n) => !existsSync(file(n)))) { console.error('usage: judge.mjs <folder with noise.json, bad.json, pairs.json> | --self-test'); process.exit(2); }
  const read = (n) => JSON.parse(readFileSync(file(n), 'utf8')), result = judge({ noise: read('noise'), bad: read('bad'), pairs: read('pairs') });
  console.log(table(result.rows));
  if (existsSync(file('flags'))) { result.flags = compare(read('noise').pairs, read('flags').pairs); console.log('\nWebView memory flag, new build with (a) and without (b); not part of the verdict\n' + table(result.flags)); }
  for (const k of ['void', 'fail', 'unproven', 'owner']) for (const line of result[k]) console.log(k + ': ' + line);
  console.log('VERDICT ' + result.verdict);
  writeFileSync(file('verdict'), JSON.stringify(result, null, 2) + '\n');
  process.exit(result.verdict === 'pass' ? 0 : 1);
}
