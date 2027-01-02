// The optional argument line of "New Agent" (shared:session/arguments): when it is offered, what is sent,
// and what a refusal by the host leaves behind. Everything goes through the form and the frames on the wire.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateFrame, encodeControl, decodeControl } from '../src/core/protocol.js';
import { fixture, leaf, tab, setup } from './stage1-app-fixture.js';
import { R, S, uid, rows, catalog, until } from './stage1-v2-wire-fixture.js';
import { live, screen, inApp } from './live-tree.js';
import { ENVS, all, byClass, accessibleName, text, toElements, computed } from './css-cascade.js';

/* ——— frames ——— */

const launcher = (provider, display_name, more) => ({ provider, display_name, naming: 'cli', supports_bypass: false, ...more });
const ack = (more) => ({ ok: true, agent_launchers: [launcher('codex', 'Codex', more)] });
const CREATE = { req_id: 3, workspace: '/w', anchor_ref: R, provider: 'codex', name: 'n', bypass: false };
/** The frame as another program would send it, without this client's own checks. */
const raw = (type, payload) => JSON.stringify({ ...JSON.parse(encodeControl('close_session', { req_id: 1, ref: R })), type, payload });

test('a launcher may say whether it takes extra arguments, and anything but a boolean spoils the whole answer', () => {
  for (const more of [{ supports_args: true }, { supports_args: false }, {}]) {
    assert.deepEqual(decodeControl(raw('auth_ack', ack(more))).payload.agent_launchers, [launcher('codex', 'Codex', more)]);
  }
  for (const supports_args of ['true', 1, 0, null, {}, []]) {
    assert.throws(() => decodeControl(raw('auth_ack', ack({ supports_args }))), { code: 'invalid_field' }, `supports_args: ${JSON.stringify(supports_args)}`);
  }
});

test('extra arguments travel unchanged, and a request without them has no such field', () => {
  const sent = (more) => JSON.parse(encodeControl('create_agent', { ...CREATE, ...more })).payload;
  for (const extra_args of ['--agent core', '--prompt "hello  world" \'x', '-— “弯” …', 'x'.repeat(5000)]) assert.deepEqual(sent({ extra_args }), { ...CREATE, extra_args });
  assert.deepEqual(sent({}), CREATE);
});

test('a host may refuse with invalid_args; reasons nobody agreed on are still not accepted', () => {
  const failed = (reason) => ({ req_id: 3, ok: false, reason });
  assert.equal(validateFrame('create_agent_result', failed('invalid_args')), null);
  assert.deepEqual(decodeControl(raw('create_agent_result', failed('invalid_args'))).payload, failed('invalid_args'));
  for (const reason of ['invalid_arg', 'bad_args', '', undefined]) assert.notEqual(validateFrame('create_agent_result', failed(reason)), null, String(reason));
});

/* ——— the form ——— */

const LAUNCHERS = [
  launcher('codex', 'Codex', { supports_bypass: true, supports_args: true }),
  launcher('claude_code', 'Claude Code', { supports_bypass: true, supports_args: true }),
  launcher('cursor', 'Cursor', { supports_args: false }),
  launcher('pi', 'Pi'),
  launcher('terminal', '终端', { naming: 'tmux' }),
];
/** Reads and works the form that `dom()` shows. */
function formOf(dom) {
  const input = (name) => all(dom(), (n) => n.tag === 'input' && accessibleName(n) === name)[0];
  const button = (match) => all(dom(), (n) => n.tag === 'button').find(match);
  const form = {
    args: () => input('补充参数'),
    name: () => all(dom(), (n) => n.attrs.id === 'new-agent-name')[0],
    open: () => !!form.name(),
    values: () => [form.name().attrs.value, chosen(), form.args()?.attrs.value],
    choose: (label) => { button((n) => n.attrs['aria-pressed'] !== undefined && text(n).endsWith(label)).props.onClick(); },
    write: (node, value) => { node.props.onChange({ target: { value }, currentTarget: { value } }); },
    writeArgs: (value) => { assert.ok(form.args(), `${chosen()} offers the argument line`); form.write(form.args(), value); },
    cancel: () => button((n) => text(n) === '取消').props.onClick(),
    submit: () => {
      const submit = button((n) => n.attrs.type === 'submit');
      assert.ok(!('disabled' in submit.attrs), 'the form can be submitted');
      all(dom(), (n) => n.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
    },
  };
  const chosen = () => text(button((n) => n.attrs['aria-pressed'] === 'true'));
  return form;
}
/** The form of the running App for a host that offers `launchers`. */
async function start(t, launchers = LAUNCHERS) {
  const f = await fixture(t, { nodes: true, checked: ['A'], layout: setup([tab('one', leaf(uid('A')))]) });
  const a = f.auth('A', [catalog(rows([R]))], launchers);
  await f.catalogVisible(uid('A'));
  const form = formOf(screen(f));
  const open = () => { f.side().onNewAgent(f.side().spaces[0].key); assert.ok(form.open()); };
  open();
  const refuse = (reason) => {
    const { req_id } = a.of('create_agent').at(-1);
    a.onmessage({ data: raw('create_agent_result', { req_id, ok: false, reason }) });
    f.run();
  };
  return { f, a, form, open, refuse, toast: () => f.lookup(f.Toast).message, sent: () => a.of('create_agent') };
}
const PLAIN = ['anchor_ref', 'bypass', 'name', 'provider', 'req_id', 'workspace'];

test('the line is offered only while a launcher that says it takes arguments is chosen', async (t) => {
  const { f, form } = await start(t);
  const offered = LAUNCHERS.map(({ display_name }) => { form.choose(display_name); return [display_name, !!form.args()]; });
  assert.deepEqual(offered, [['Codex', true], ['Claude Code', true], ['Cursor', false], ['Pi', false], ['终端', false]]);
  // A host that advertises nothing gets the built-in launchers, and none of those takes arguments.
  const defaults = live(f.NewAgentDialog, { open: true, spaceName: 'x', launchers: [], onCreate() {}, onCancel() {} });
  const plain = formOf(() => inApp(toElements(defaults.run())));
  for (const label of ['Claude Code', 'Codex', 'Cursor', 'Grok', 'Pi']) { plain.choose(label); assert.equal(plain.args(), undefined, label); }
  defaults.unmount();
});

test('the line is a plain monospaced input below the bypass switch that nothing rewrites while typing', async (t) => {
  const { f, form } = await start(t);
  const line = form.args();
  assert.ok(line, 'the line is offered');
  const everything = all(screen(f)(), () => true);
  const at = (match) => everything.findIndex(match);
  assert.ok(at((n) => n.attrs.role === 'switch') < at((n) => n.tag === 'input' && accessibleName(n) === '补充参数'), 'below the switch');
  assert.ok(everything.some((n) => text(n) === '补充参数（可选）'), 'it is labelled as optional');
  assert.deepEqual([line.attrs.value, line.attrs.placeholder, line.attrs.type ?? 'text'], ['', '例如：--agent core', 'text']);
  const prop = (name) => String(Object.entries(line.props).find(([k]) => k.toLowerCase() === name)?.[1]);
  assert.deepEqual([prop('autocomplete'), prop('autocorrect'), prop('spellcheck')], ['off', 'off', 'false']);
  assert.match(prop('autocapitalize'), /^(off|none)$/);
  for (const env of ENVS) assert.match(computed(line, env).get('font-family') ?? '', /\bmonospace$/, env.label);
});

test('what was typed is sent as typed, only the blanks around it are dropped', async (t) => {
  for (const [typed, want] of [['  --agent core ', '--agent core'], ['--prompt "hello  world"', '--prompt "hello  world"'], ['--prompt "open', '--prompt "open']]) {
    await t.test(typed, async (t2) => {
      const { a, form, sent } = await start(t2);
      form.write(form.name(), 'task');
      form.writeArgs(typed);
      form.submit();
      assert.deepEqual(sent().map((p) => [p.provider, p.name, p.extra_args]), [['codex', 'task', want]]);
      assert.deepEqual(Object.keys(sent()[0]).sort(), [...PLAIN, 'extra_args'].sort());
      assert.equal(a.closeCount, 0);
    });
  }
});

test('blanks alone, or a launcher that takes no arguments, send the request of before', async (t) => {
  for (const [label, typed, launcherName, provider] of [['blank', '   ', 'Codex', 'codex'], ['terminal', '--agent core', '终端', 'terminal'], ['never said', '--agent core', 'Pi', 'pi']]) {
    await t.test(label, async (t2) => {
      const { form, sent } = await start(t2);
      form.write(form.name(), 'task');
      form.writeArgs(typed);
      form.choose(launcherName);
      form.submit();
      assert.deepEqual(sent().map((p) => [p.provider, p.name, Object.keys(p).sort()]), [[provider, 'task', PLAIN]]);
    });
  }
});

test('switching launchers keeps what was typed, and a newly opened form starts empty', async (t) => {
  const { form, open } = await start(t);
  form.write(form.name(), 'task');
  form.writeArgs('--agent core');
  form.choose('Cursor');
  assert.equal(form.args(), undefined);
  form.choose('Codex');
  assert.deepEqual(form.values(), ['task', 'Codex', '--agent core']);
  form.choose('Claude Code');
  form.cancel();
  assert.equal(form.open(), false);
  open();
  assert.deepEqual(form.values(), ['', 'Codex', '']);
});

test('when the host stops offering arguments while the form is open, the line goes and its text is not sent', async (t) => {
  const { f } = await start(t);
  const created = [];
  const props = (supports_args) => ({ open: true, spaceName: 'x', onCreate: (v) => created.push(v), onCancel() {}, launchers: [launcher('codex', 'Codex', { supports_args }), launcher('pi', 'Pi')] });
  const tree = live(f.NewAgentDialog, props(true));
  let now = props(true);
  const form = formOf(() => inApp(toElements(tree.run(now))));
  form.write(form.name(), 'task');
  form.writeArgs('--agent core');
  form.submit();
  now = props(false);
  assert.equal(form.args(), undefined);
  assert.equal(form.name().attrs.value, 'task', 'the rest of the form stays');
  form.submit();
  assert.deepEqual(created.map((v) => [v.provider, v.extraArgs]), [['codex', '--agent core'], ['codex', undefined]]);
  tree.unmount();
});

test('refused arguments can be corrected and sent again on the same connection', async (t) => {
  const { f, a, form, refuse, toast, sent } = await start(t);
  form.write(form.name(), 'task');
  form.writeArgs('--prompt "open');
  form.submit();
  assert.ok('disabled' in form.args().attrs, 'the line cannot be edited while waiting');
  refuse('invalid_args');
  assert.equal(toast(), '补充参数有误，请检查引号是否成对');
  assert.deepEqual(form.values(), ['task', 'Codex', '--prompt "open']);
  assert.ok(!('disabled' in form.args().attrs));
  assert.equal(a.closeCount, 0, 'the device stays connected');
  a.delta({ add: rows([S]) });
  await until(() => f.side().spaces[0].sessions.length === 2, 'the list keeps updating');
  form.writeArgs('--prompt "open"');
  form.submit();
  assert.deepEqual(sent().map((p) => p.extra_args), ['--prompt "open', '--prompt "open"']);
  assert.notEqual(sent()[0].req_id, sent()[1].req_id);
});

test('a failed launch points at the arguments only when some were sent', async (t) => {
  const { form, refuse, toast } = await start(t);
  form.write(form.name(), 'task');
  const attempt = () => { form.submit(); refuse('launch_failed'); return toast(); };
  form.writeArgs('--no-such-flag');
  assert.equal(attempt(), '没能启动，请检查补充参数');
  form.choose('Pi');
  assert.equal(attempt(), 'Agent 创建未确认，请刷新会话列表', 'typed for another launcher, so not sent');
  form.choose('Codex');
  form.writeArgs('  ');
  assert.equal(attempt(), 'Agent 创建未确认，请刷新会话列表');
});

test('the advertised launchers keep four equal tracks with bounded full-name labels at 5, 8 and 9 tiles', async (t) => {
  const { f } = await start(t);
  const names = ['Pi Coding Agent', 'Codex CLI', 'Cursor Agent', 'Grok', 'Claude Code', 'Copilot', 'Antigravity', '纯终端', '名称很长'.repeat(15)];
  for (const count of [5, 8, 9]) {
    const launchers = names.slice(0, count).map((name, i) => launcher('p' + i, name, { supports_args: true }));
    const tree = live(f.NewAgentDialog, { open: true, spaceName: 'x', launchers, onCreate() {}, onCancel() {} });
    const dom = inApp(toElements(tree.run()));
    const tiles = byClass(dom, 'nad-tile');
    assert.deepEqual(tiles.map((tile) => tile.attrs.title), names.slice(0, count));
    assert.deepEqual(tiles.map(accessibleName), names.slice(0, count));
    assert.ok(formOf(() => dom).args());
    const style = (cls) => computed(byClass(dom, cls)[0], ENVS[0]);
    assert.equal(style('nad-grid').get('grid-template-columns'), 'repeat(4, minmax(0, 1fr))');
    assert.equal(style('nad-tile').get('min-width'), '0');
    assert.equal(style('nad-tile-name').get('text-overflow'), 'ellipsis');
    tree.unmount();
  }
});
