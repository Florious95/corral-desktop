import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAst } from 'vite';

const source = readFileSync(new URL('../src/components/sidebar/AgentsList.jsx', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');

/* The syntax tree is judged, not the text: line breaks and spacing are free, the structure is not. */
const nodes = (x) => (!x || typeof x !== 'object' ? [] : [...(typeof x.type === 'string' ? [x] : []), ...Object.values(x).flatMap(nodes)]);
const calls = (x, name) => nodes(x).filter((n) => n.type === 'CallExpression' && n.callee.name === name);
/** Is `x` the call `object.method(…)`? */
const isCallOn = (x, object, method) => x?.type === 'CallExpression' && x.callee.object?.name === object && x.callee.property?.name === method;
/** The names a piece of code reads; property names are not reads. */
function reads(x) {
  if (!x || typeof x !== 'object') return [];
  if (x.type === 'Identifier') return [x.name];
  if (x.type === 'MemberExpression') return [...reads(x.object), ...(x.computed ? reads(x.property) : [])];
  if (x.type === 'Property') return [...(x.computed ? reads(x.key) : []), ...reads(x.value)];
  return Object.values(x).flatMap(reads);
}
/** The names a parameter or a declaration introduces. */
const introduced = (p) => (!p ? [] : p.type === 'Identifier' ? [p.name]
  : [p.left, p.argument, ...(p.elements ?? []), ...(p.properties ?? []).map((x) => x.value ?? x)].flatMap(introduced));

test('AgentsList derives its rows and their positions once per change and draws only the window', () => {
  const program = parseAst(source, { lang: 'jsx' });
  const component = program.body.find((n) => n.type === 'ExportDefaultDeclaration').declaration;
  const declared = component.body.body.filter((n) => n.type === 'VariableDeclaration').flatMap((n) => n.declarations);
  const valueOf = (name) => declared.find((d) => d.id.name === name)?.init;
  // Props and everything the component computes: what can differ from one render to the next.
  const changing = new Set([...component.params, ...declared.map((d) => d.id)].flatMap(introduced));
  /** The function behind a value that useMemo recomputes when, and only when, something it reads has changed. */
  const memoized = (name) => {
    const init = valueOf(name);
    assert.ok(init?.type === 'CallExpression' && init.callee.name === 'useMemo', `${name} is kept with useMemo`);
    const [compute, deps] = init.arguments;
    assert.equal(deps?.type, 'ArrayExpression', `the useMemo of ${name} lists its dependencies`);
    assert.deepEqual(deps.elements.map((n) => n.name).sort(), [...new Set(reads(compute))].filter((n) => changing.has(n)).sort(), `${name} depends on exactly what it reads`);
    return compute;
  };

  const derivations = calls(program, 'teamRows');
  assert.equal(derivations.length, 1, 'the rows, headings included, come from one call of teamRows');
  const rows = declared.find((d) => nodes(d.init).includes(derivations[0]))?.id.name;
  assert.ok(rows, 'the component keeps that result');
  assert.equal(memoized(rows).body, derivations[0], `${rows} is the result of teamRows itself`);
  const [sessions, arrangement] = derivations[0].arguments;
  assert.equal(sessions.name, 'agents', 'teamRows gets the sessions as they arrive');
  assert.ok(reads(arrangement).length > 0, 'teamRows is told how to arrange them');
  for (const name of ['sortAgents', 'orderRows']) assert.equal(calls(program, name).length, 0, `the order has one source, not ${name} as well`);

  const positions = memoized('tops').body;
  assert.ok(positions.type === 'NewExpression' && positions.callee.name === 'Map' && isCallOn(positions.arguments[0], rows, 'map'), `tops is a Map over all ${rows}`);

  const windowed = valueOf('windowed');
  assert.ok(isCallOn(windowed, rows, 'slice'), `windowed is a slice of ${rows}`);
  assert.deepEqual(windowed.arguments.map((n) => n.name), ['start', 'end'], 'the slice is the visible window');
  const drawn = nodes(component).filter((n) => n.type === 'JSXExpressionContainer' && n.expression.callee?.property?.name === 'map');
  assert.deepEqual(drawn.map((n) => n.expression.callee.object.name), ['windowed'], 'only the window is drawn');
  const agentRow = program.body.filter((n) => n.type === 'VariableDeclaration').flatMap((n) => n.declarations).find((d) => d.id.name === 'AgentRow')?.init;
  assert.ok(agentRow?.callee?.name === 'memo' && agentRow.arguments[0].type === 'FunctionExpression', 'a session row is drawn again only when it changes');
});

test('App memoizes the sidebar favourite count', () => {
  assert.match(appSource, /const favCount = useMemo\(\(\) => allAgents\.reduce\(/);
});
