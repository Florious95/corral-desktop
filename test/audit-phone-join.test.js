// A phone comes to a session that the desktop is showing.
// Contract: win:diff/draw/presence_grid as fixed on 2026-12-27 (RC-0237). The page is the production one; the host
// and the phone are scripted, in the order the real service was seen to use: a subscription gets a picture and then
// who is there, and a phone that comes or goes is only reported, without a new picture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as page from './perf-dom.js';
import { openApp, leaf, tab, session, uid } from './perf-app.js';

const A = (ref) => uid('A', ref);
const DESKTOP = `${Math.floor(900 / 8)}x40`, PHONE = '46x44'; // 8 px cells; 600 px hold 40 rows of 15 px

/** The host's side of one connection: it remembers what each session printed and answers each request in its turn. */
function service(p, { phoneFirst = false, watched = [] } = {}) {
  const wire = p.wire('A'), printed = new Map(), phones = new Set(watched);
  const lines = (ref) => printed.get(ref) ?? printed.set(ref, []).get(ref);
  const report = (ref) => p.attached('A', [{ ref }], phones.has(ref));
  const picture = (ref) => wire.snapshot(ref, `\x1b[2J\x1b[H${lines(ref).map((line) => `${line}\r\n`).join('')}`);
  const print = (ref, line) => { lines(ref).push(line); wire.binary(ref, `${line}\r\n`); };
  let turn = Promise.resolve();
  const answer = ({ type, payload: { ref, text } }) => {
    if (type === 'input' && text) turn = turn.then(() => print(ref, text)); // the program echoes what is typed
    if (type === 'subscribe') for (const act of phoneFirst ? [report, picture] : [picture, report]) turn = turn.then(() => page.sleep(1)).then(() => act(ref));
  };
  const { send } = wire;
  wire.send = (frame) => { send.call(wire, frame); answer(JSON.parse(frame)); };
  wire.sent.forEach(answer);
  return {
    print,
    phone(ref, there) { phones[there ? 'add' : 'delete'](ref); report(ref); },
    again: report,
    asked: (ref) => wire.sent.filter((f) => ['subscribe', 'resize'].includes(f.type) && f.payload.ref === ref).map((f) => `${f.type} ${f.payload.cols}x${f.payload.rows}`),
  };
}
/** Everything that is sent late has gone out. */
const rest = async () => { await page.settle(); await page.sleep(200); await page.settle(); };
/** The session prints sixteen numbered lines, one after another: the ones the desktop does not show. */
async function lost(p, host, ref, word) {
  const lines = Array.from({ length: 16 }, (_, i) => `${word} ${i + 1} of 16`);
  for (const line of lines) { host.print(ref, line); await page.sleep(2); }
  await rest();
  const shown = p.text(A(ref)).split('\n').map((line) => line.trim());
  return lines.filter((line) => !shown.includes(line));
}

/** One pane shows s1; s2 waits in another tab. */
async function show(t, { restored, localOff, ...options }) {
  const tabs = ['s1', 's2'].slice(restored ? 0 : 1).map((ref) => tab(ref, leaf(A(ref))));
  const p = await openApp(t, { hosts: { A: [session('s1'), session('s2')] }, tabs, phone: null, localOff, ...(restored ? { login: 5 } : {}) });
  const host = service(p, options);
  if (!restored) p.side().onOpenAgent(p.side().agents.find((x) => x.ref === 's1').key, 'double');
  await rest();
  return { p, host };
}
const COMES = ['comes after the first picture', { joins: true }];
const TOLD_AFTER = ['was watching all along, told after the first picture', { watched: ['s1'] }];
const TOLD_BEFORE = ['was watching all along, told before the first picture', { watched: ['s1'], phoneFirst: true }];

for (const [pane, options, phones] of [
  ['opened after the link was ready', {}, [COMES, TOLD_AFTER, TOLD_BEFORE]],
  ['restored at the start, with this computer in use', { restored: true }, [TOLD_AFTER]],
  ['restored at the start, without this computer (sized before the link)', { restored: true, localOff: true }, [COMES, TOLD_AFTER]],
]) for (const [phone, { joins, ...how }] of phones) {
  test(`RC-0237: a pane ${pane}; a phone that ${phone}: the desktop asks once for its size and shows every line`, async (t) => {
    const { p, host } = await show(t, { ...options, ...how });
    const state = async (word) => ({ asked: host.asked('s1'), lost: await lost(p, host, 's1', word) });
    const sizes = [`subscribe ${DESKTOP}`];
    if (joins) {
      assert.deepEqual(await state('alone'), { asked: sizes, lost: [] }, 'before the phone comes');
      host.phone('s1', true);
      await rest();
    }
    sizes.push(`subscribe ${PHONE}`);
    assert.deepEqual(await state('watched'), { asked: sizes, lost: [] }, 'with the phone watching');

    p.terminal(A('s1')).term.input('typed here');
    await rest();
    assert.ok(p.text(A('s1')).includes('typed here'), 'what is typed on the desktop shows on the desktop');

    for (let i = 0; i < 3; i += 1) host.again('s1');
    await rest();
    assert.deepEqual(await state('told again'), { asked: sizes, lost: [] }, 'the same report again changes nothing');

    const [mine, other] = [p.bar().activeTabId, p.bar().tabs.map((x) => x.id).find((id) => id !== p.bar().activeTabId)];
    for (const id of [other, mine]) { p.bar().onSelectTab(id); await rest(); }
    await page.sleep(1200);
    assert.deepEqual(await state('back'), { asked: sizes, lost: [] }, 'after another tab and a while');

    host.phone('s1', false);
    await rest();
    sizes.push(`subscribe ${DESKTOP}`);
    assert.deepEqual(await state('gone'), { asked: sizes, lost: [] }, 'the phone has left: the desktop takes over once');

    host.phone('s1', true);
    await rest();
    sizes.push(`subscribe ${PHONE}`);
    assert.deepEqual(await state('returned'), { asked: sizes, lost: [] }, 'the phone is back');
  });
}
