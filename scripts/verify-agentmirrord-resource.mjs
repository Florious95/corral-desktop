import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const resource = resolve('src-tauri/resources/agentmirrord-linux-amd64');
const stat = statSync(resource, { throwIfNoEntry: false });
if (!stat?.isFile() || stat.size === 0) {
  throw new Error(`missing bundled Linux service: ${resource}`);
}

function checkStaticLinuxX64(name, bytes) {
  assert.ok(bytes.length >= 64 && bytes.subarray(0, 6).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
    && bytes.readUInt16LE(18) === 0x3e, `${name} must be little-endian ELF64 x86-64`);
  const programHeaders = Number(bytes.readBigUInt64LE(32));
  const entrySize = bytes.readUInt16LE(54);
  const count = bytes.readUInt16LE(56);
  assert.ok(programHeaders >= 64 && entrySize >= 56 && count > 0
    && programHeaders + entrySize * count <= bytes.length, `${name} must have an ELF program header table`);
  for (let i = 0; i < count; i++) {
    assert.notEqual(bytes.readUInt32LE(programHeaders + i * entrySize), 3, `${name} must not require an ELF interpreter`);
  }
}
const contents = readFileSync(resource);
checkStaticLinuxX64('agentmirrord-linux-amd64', contents);
// This is the exact go:embed input, not a separately maintained list of hashes.
const manifestBytes = readFileSync(resolve('src-tauri/resources/agentmirrord-nodeprobe-manifest.json'));
assert.ok(contents.includes(manifestBytes), 'daemon does not embed the accepted manifest bytes');
const manifest = JSON.parse(manifestBytes);
assert.equal(manifest.platform, 'linux/amd64');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const check = (name, coordinate) => {
  const bytes = readFileSync(resolve('src-tauri/resources', name));
  assert.equal(digest(bytes), coordinate.sha256, `${name} differs from daemon capability`);
  if (coordinate.size != null) assert.equal(bytes.length, coordinate.size, `${name} size differs`);
  return bytes;
};
checkStaticLinuxX64('nodeprobe-linux-amd64', check('nodeprobe-linux-amd64', manifest.binary));
const installerSource = readFileSync(resolve('src-tauri/src/wsl.rs'), 'utf8');
assert.equal(installerSource.match(/const NODEPROBE_SHA256: &str = "([a-f0-9]{64})";/)?.[1], manifest.binary.sha256,
  'WSL upgrade must expect the same probe as the accepted manifest');
check('nodeprobe-pi-activity.js', manifest.pi_extension);
assert.equal(manifest.corpora.length, 2);
for (const [source, resourceName] of [
  ['tools/nodeprobe/fixtures/titles.tsv', 'nodeprobe-titles.tsv'],
  ['tools/nodeprobe/fixtures/providers.tsv', 'nodeprobe-providers.tsv'],
]) {
  const coordinate = manifest.corpora.find((item) => item.path === source);
  assert.ok(coordinate, `missing canonical corpus ${source}`);
  check(resourceName, coordinate);
}
const build = JSON.parse(readFileSync(resolve('src-tauri/resources/agentmirrord-build.json')));
assert.equal(build.repository, 'https://github.com/Florious95/corral-core');
assert.match(build.base_commit, /^[0-9a-f]{40}$/, 'expected an exact Core base commit');
assert.equal(installerSource.match(/const AGENTMIRRORD_VERSION: &str = concat!\(env!\("CARGO_PKG_VERSION"\), "([^"]+)"\);/)?.[1],
  `+wsl-${build.base_commit.slice(0, 8)}-v1`, 'WSL version must identify the bundled Core base');
assert.equal(installerSource.match(/sha256sum "\$src" [^\n]*\)" = "([a-f0-9]{64})"/)?.[1], build.sha256,
  'WSL upgrade must expect the recorded daemon digest');
assert.match(build.commit, /^[0-9a-f]{40}$/, 'expected an exact daemon source commit');
assert.match(build.tree, /^[0-9a-f]{40}$/, 'expected an exact daemon source tree');
assert.equal(digest(contents), build.sha256, 'daemon differs from recorded build');
assert.equal(contents.length, build.size, 'daemon size differs from recorded build');
check('Corral-WSL-ThirdPartyNotices.txt', build.notices);
console.log(`Bundled agentmirrord verified (${build.commit}, ${stat.size} bytes); all nodeprobe resources match.`);
