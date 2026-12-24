/**
 * One warm start told in order: what pair-trace.js saw in the page, and what the service
 * wrote down through the recording wsl.exe. Milliseconds from the moment the page connected.
 *
 *   node e2e/perf/explain.mjs --self-test
 */
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const round = (n) => Math.round(n);
/** "<time> <message> pane=%1 key=value ..." */
const parse = (line) => { const [time, what, ...rest] = line.trim().split(' '); return { t: Date.parse(time), what, ...Object.fromEntries(rest.map((x) => x.split('='))) }; };

export function explain(events, lines) {
  const start = events.find((e) => e.what === 'connected')?.t;
  if (start === undefined) return { late: true }; // the page connected before it was watched
  const at = (t) => round(t - start), of = (pane, ...what) => events.filter((e) => e.pane === pane && what.includes(e.what));
  const last = events.findLast((e) => e.what === 'connected').t;
  /** What happened to fonts or the window in the quarter second before: a likely reason, not a proof. */
  const after = (t) => events.findLast((e) => /^fonts lo|^window/.test(e.what) && e.t <= t && t - e.t < 250)?.what ?? null;

  // The two clocks differ: a request cannot be received before it was sent, so the smallest gap is the difference.
  const served = lines.map(parse).filter((l) => l.t), gaps = [];
  for (const s of served.filter((l) => l.what === 'perf_subscribe')) { const sent = events.findLast((e) => e.what === 'subscribe' && e.pane === s.pane && e.t <= s.t + 1000); if (sent) gaps.push(s.t - (s.done_ms - s.recv_ms) - sent.t); }
  const shift = gaps.length ? Math.min(...gaps) : 0;

  const panes = [...new Set(events.filter((e) => e.what === 'subscribe').map((e) => e.pane))].map((pane) => ({
    pane,
    asked: of(pane, 'subscribe', 'resize').map((e) => ({ at: at(e.t), what: e.what, grid: e.grid, after: after(e.t) })),
    pictures: of(pane, 'picture').map((e) => at(e.t)),
    queued: served.filter((l) => l.what === 'perf_subscribe' && l.pane === pane).map((l) => Number(l.queue_ms)),
    served: served.filter((l) => l.what === 'perf_reflow' && l.pane === pane).map((l) => ({ from: at(l.t - l.elapsed_ms - shift), to: at(l.t - shift), asked: l.rows + 'x' + l.cols, actual: l.actual_rows + 'x' + l.actual_cols, resized: l.resize === 'true', full: l.deadline_reached === 'true', ok: l.success === 'true' })),
  }));
  const typed = events.filter((e) => e.what === 'input').map((e) => {
    const receipt = events.find((x) => x.what === 'receipt' && x.req === e.req), change = events.find((x) => x.what === 'change' && x.pane === e.pane && x.t >= e.t);
    return { at: at(e.t), pane: e.pane, receipt: receipt ? round(receipt.t - e.t) : null, ok: receipt?.ok ?? null, change: change ? round(change.t - e.t) : null };
  });
  const [first, quiet] = [typed[0], typed.at(-1)];
  // The last word went to a pane that had been quiet: what the first took longer to be taken in is its time in the queue.
  const input = first && quiet !== first && first.receipt !== null && quiet.receipt !== null ? { first, quiet, queue: Math.max(0, first.receipt - quiet.receipt), afterReceipt: first.change === null ? null : first.change - first.receipt } : { first: first ?? null, quiet: null, queue: null, afterReceipt: null };
  return { connections: events.filter((e) => e.what === 'connected').length, reconnectedAt: at(last), panes, input, matched: gaps.length,
    subscriptions: panes.reduce((n, p) => n + p.asked.filter((a) => a.what === 'subscribe').length, 0), resizes: panes.reduce((n, p) => n + p.asked.filter((a) => a.what === 'resize').length, 0) };
}

export function tell(x) {
  if (x.late) return 'the page connected before it was watched: this start explains nothing';
  const rows = x.panes.map((p) => p.pane.padEnd(5) + p.asked.map((a) => a.at + ' ' + a.what + ' ' + a.grid + (a.after ? ' (after ' + a.after + ')' : '')).join(', ') + ' | pictures ' + p.pictures.join(', ') + ' | service ' + p.served.map((s) => s.from + '-' + s.to + ' ' + s.asked + (s.actual === s.asked ? '' : ' got ' + s.actual) + (s.full ? ' waited to the end' : '')).join(', ') + (p.queued.length ? ' | queued ' + p.queued.join(', ') : ''));
  const i = x.input;
  return [x.subscriptions + ' subscriptions, ' + x.resizes + ' size changes, ' + x.connections + ' connections', ...rows,
    i.queue === null ? 'typing: not measured' : 'typing at ' + i.first.at + ' in ' + i.first.pane + ': receipt after ' + i.first.receipt + ' (quiet pane ' + i.quiet.receipt + ', so queued ' + i.queue + '), first change ' + i.afterReceipt + ' after the receipt'].join('\n');
}

function selfTest() {
  const events = [{ t: 1000, what: 'connected' }, { t: 1010, what: 'subscribe', pane: '%1', grid: '40x80' }, { t: 1100, what: 'fonts loaded' }, { t: 1105, what: 'resize', pane: '%1', grid: '40x78' }, { t: 1900, what: 'picture', pane: '%1' }, { t: 1950, what: 'input', pane: '%1', req: 1 },
    { t: 4950, what: 'receipt', pane: '%1', req: 1, ok: true }, { t: 4960, what: 'change', pane: '%1' }, { t: 9000, what: 'input', pane: '%1', req: 2 }, { t: 9040, what: 'receipt', pane: '%1', req: 2, ok: true }, { t: 9050, what: 'change', pane: '%1' }];
  const line = (t, rest) => new Date(t).toISOString() + ' ' + rest;
  const x = explain(events, [line(6900, 'perf_reflow pane=%1 resize=true rows=40 cols=80 actual_rows=40 actual_cols=80 deadline_reached=true elapsed_ms=800 success=true'), line(6910, 'perf_subscribe pane=%1 recv_ms=10 start_ms=30 done_ms=910 queue_ms=20')]);
  const p = x.panes[0], tests = [
    ['the second size is put down to the fonts', p.asked[1].after === 'fonts loaded' && p.asked[0].after === null],
    ['the clocks are brought together', p.served[0].from === 100 && p.served[0].to === 900],
    ['the first word waited 2960 ms in the queue', x.input.queue === 2960 && x.input.afterReceipt === 10],
    ['one subscription, one size change', x.subscriptions === 1 && x.resizes === 1],
    ['a late start explains nothing', explain(events.slice(1), []).late === true],
  ];
  for (const [name, ok] of tests) console.log((ok ? 'PASS ' : 'FAIL ') + name);
  return tests.every(([, ok]) => ok) ? 0 : 1;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(process.argv[2] === '--self-test' ? selfTest() : 2);
