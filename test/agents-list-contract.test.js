import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/components/sidebar/AgentsList.jsx', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');

test('AgentsList memoizes sorted and tops with every value they read as a dependency and renders only the window', () => {
  const sortedDecl = source.match(/const sorted = useMemo\(\(\) => (.+?), \[([^\]]*)\]\);/);
  assert.ok(sortedDecl, 'sorted must be derived once per change with useMemo');
  const [, derivation, depsText] = sortedDecl;
  assert.match(derivation, /\bsortAgents\(agents\)/, 'sorted must start from sortAgents(agents)');
  const deps = new Set(depsText.split(',').map((dep) => dep.trim()).filter(Boolean));
  // Every value the derivation reads (anything that is not a call) must be a dependency, or the memo goes stale.
  const reads = [...derivation.matchAll(/\b([A-Za-z_$][\w$]*)\b(?!\s*\()/g)].map((m) => m[1]);
  assert.ok(reads.includes('agents'));
  for (const name of reads) assert.ok(deps.has(name), `sorted reads ${name}, so its useMemo must list ${name}`);
  assert.match(source, /const tops = useMemo\(\(\) => new Map\(sorted\.map/);
  assert.match(source, /const windowed = sorted\.slice\(start, end\)/);
  assert.match(source, /const AgentRow = memo\(function AgentRow/);
  assert.doesNotMatch(source, /\{agents\.map\(\(ag\) =>/);
});

test('App memoizes the sidebar favourite count', () => {
  assert.match(appSource, /const favCount = useMemo\(\(\) => allAgents\.reduce\(/);
});
