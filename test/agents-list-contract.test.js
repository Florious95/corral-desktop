import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/components/sidebar/AgentsList.jsx', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');

test('AgentsList derives its rows and their positions once per change and draws only the window', () => {
  const rowsDecl = source.match(/const (\w+) = useMemo\(\(\) => (teamRows\(agents\b[\s\S]*?\)), \[([^\]]*)\]\);/);
  assert.ok(rowsDecl, 'the rows, headings included, must come from teamRows(agents, …) once per change with useMemo');
  const [, rows, derivation, depsText] = rowsDecl;
  const deps = new Set(depsText.split(',').map((dep) => dep.trim()).filter(Boolean));
  // Every value the derivation reads (not a call, a property name or a literal) must be a dependency, or the memo goes stale.
  const reads = [...derivation.replace(/'[^']*'/g, '').matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\b(?!\s*[(:])/g)].map((m) => m[1]).filter((name) => !['true', 'false', 'null', 'undefined'].includes(name));
  assert.ok(reads.includes('agents') && reads.length > 1, `it reads the sessions and how to arrange them: ${reads}`);
  for (const name of reads) assert.ok(deps.has(name), `${rows} reads ${name}, so its useMemo must list ${name}`);
  assert.match(source, new RegExp(`const tops = useMemo\\(\\(\\) => new Map\\(${rows}\\.map`));
  assert.match(source, new RegExp(`const windowed = ${rows}\\.slice\\(start, end\\)`));
  assert.match(source, /const AgentRow = memo\(function AgentRow/);
  assert.doesNotMatch(source, /\{agents\.map\(\(ag\) =>/);
  assert.doesNotMatch(source, /\bsortAgents\(|\borderRows\(/, 'the order has one source');
});

test('App memoizes the sidebar favourite count', () => {
  assert.match(appSource, /const favCount = useMemo\(\(\) => allAgents\.reduce\(/);
});
