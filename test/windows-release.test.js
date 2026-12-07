import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publishRelease, releaseIdentity, releaseVersion, stageRelease } from '../scripts/windows-release.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha = 'a'.repeat(40);
const identity = releaseIdentity('1.2.3', sha, sha);
const tagRef = `/git/ref/tags/${identity.tag}`;

function draftFixture() {
  const files = identity.names.map((name) => [name, Buffer.from(name)]);
  const manifest = Buffer.from(files.map(([name, bytes]) => `${digest(bytes)}  ${name}\n`).join(''));
  const assets = [...files, ['SHA256SUMS', manifest]].map(([name, bytes], id) => ({ id, name, state: 'uploaded', digest: `sha256:${digest(bytes)}` }));
  const draft = { id: 12, draft: true, tag_name: identity.tag, target_commitish: sha, assets };
  return { draft, files, manifest, acceptedSha: digest(manifest) };
}

test('Windows release versions agree and the dispatched SHA cannot substitute another revision', async () => {
  assert.match(await releaseVersion(), /^\d+\.\d+\.\d+$/);
  assert.throws(() => releaseIdentity('1.2.3', 'b'.repeat(40), sha), /exact workflow commit/);
});

test('candidate creates a draft and uploads exact bytes without creating a public tag', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'corral-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { draft, files, manifest, acceptedSha } = draftFixture();
  for (const [name, bytes] of files) await writeFile(join(dir, name), bytes);
  const pending = new Map([...files, ['SHA256SUMS', manifest]]);
  let created = false;
  const api = async (path, options = {}) => {
    if (path === tagRef && !options.method) return null;
    if (path === '/releases?per_page=100&page=1') return [];
    if (path === '/releases' && options.method === 'POST') {
      assert.equal(options.data.draft, true);
      assert.equal(options.data.target_commitish, sha);
      assert.equal(options.data.tag_name, identity.tag);
      created = true;
      return draft;
    }
    if (path.startsWith('/releases/12/assets?name=') && options.method === 'POST') {
      assert.ok(created);
      const name = new URL(`https://example.invalid${path}`).searchParams.get('name');
      assert.deepEqual(options.bytes, pending.get(name));
      pending.delete(name);
      return draft.assets.find((asset) => asset.name === name);
    }
    if (path === '/releases/12' && !options.method) return draft;
    assert.fail(`Unexpected candidate call: ${options.method} ${path}`);
  };
  assert.deepEqual(await stageRelease(api, identity, dir), { id: 12, checksumsSha256: acceptedSha });
  assert.equal(pending.size, 0);
});

function publishFixture({ changeDraft, tag, digestOverride } = {}) {
  const { draft, manifest, acceptedSha } = draftFixture();
  changeDraft?.(draft);
  const writes = [];
  return {
    writes,
    run: () => publishRelease(async (path, options = {}) => {
      if (options.method) writes.push([path, options.data]);
      if (path === '/releases/12' && !options.method) return draft;
      if (path === '/releases/assets/3' && options.download) return manifest;
      if (path === tagRef) return tag ?? null;
      if (path === '/git/refs') return {};
      if (path === '/releases/12' && options.method === 'PATCH') return { ...draft, draft: false, html_url: 'published' };
      assert.fail(`Unexpected publish call: ${path}`);
    }, identity, '12', digestOverride ?? acceptedSha),
  };
}

test('promotion only tags and flips the verified draft, with no build or upload', async () => {
  const { run, writes } = publishFixture();
  assert.equal(await run(), 'published');
  assert.deepEqual(writes, [
    ['/git/refs', { ref: `refs/tags/${identity.tag}`, sha }],
    ['/releases/12', { draft: false, make_latest: 'false' }],
  ]);
});

for (const [label, input, error] of [
  ['already published', { changeDraft: (draft) => { draft.draft = false; } }, /unpublished draft/],
  ['wrong source', { changeDraft: (draft) => { draft.target_commitish = 'c'.repeat(40); } }, /unpublished draft/],
  ['wrong manifest SHA', { digestOverride: '0'.repeat(64) }, /manifest does not match/],
  ['replaced package', { changeDraft: (draft) => { draft.assets[0].digest = `sha256:${'0'.repeat(64)}`; } }, /package digests/],
  ['extra asset', { changeDraft: (draft) => { draft.assets.push({ name: 'extra.zip' }); } }, /asset set/],
  ['conflicting tag', { tag: { object: { type: 'commit', sha: 'c'.repeat(40) } } }, /different source/],
]) {
  test(`promotion fails closed: ${label}`, async () => {
    const { run, writes } = publishFixture(input);
    await assert.rejects(run, error);
    assert.deepEqual(writes, []);
  });
}
