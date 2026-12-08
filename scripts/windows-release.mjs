import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECKSUMS = 'SHA256SUMS';
const HEX256 = /^[a-f\d]{64}$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

export async function releaseVersion() {
  const [{ version }, lock, tauri, cargo, cargoLock] = await Promise.all([
    json('package.json'), json('package-lock.json'), json('src-tauri/tauri.conf.json'),
    readFile('src-tauri/Cargo.toml', 'utf8'), readFile('src-tauri/Cargo.lock', 'utf8'),
  ]);
  const cargoVersion = (text) => text.match(/^name = "corral-desktop"\r?\nversion = "([^"]+)"$/m)?.[1];
  requireThat(/^\d+\.\d+\.\d+$/.test(version) &&
    [lock.version, lock.packages?.['']?.version, tauri.version, cargoVersion(cargo), cargoVersion(cargoLock)]
      .every((value) => value === version), 'Windows release versions do not match');
  requireThat(tauri.identifier === 'com.corral.desktop', 'Windows install identity changed');
  return version;
}

export function releaseIdentity(version, source, workflowSha) {
  requireThat(/^[a-f\d]{40}$/.test(source) && source === workflowSha, 'Use the exact workflow commit on main');
  return {
    source, tag: `windows-v${version}`,
    names: [`Corral_${version}_x64-setup.exe`, `Corral_${version}_x64_en-US.msi`, `Corral-v${version}-windows-x64.zip`],
  };
}

function checkDraft(draft, { tag, source }) {
  requireThat(draft?.draft === true && draft.tag_name === tag && draft.target_commitish === source,
    'Expected an unpublished draft for this version and source SHA');
}

function draftAssets(draft, names) {
  const assets = new Map(draft.assets.map((asset) => [asset.name, asset]));
  requireThat(draft.assets.length === names.length + 1 && [...names, CHECKSUMS].every((name) => assets.get(name)?.state === 'uploaded'),
    'Draft asset set does not match the expected Windows packages');
  return assets;
}

async function requireProtectedEnvironment(api) {
  const path = '/environments/windows-release';
  const env = await api(path, { missing: true });
  const hasReviewer = env?.protection_rules?.some((rule) => rule.type === 'required_reviewers' &&
    rule.prevent_self_review !== true && rule.reviewers?.some(({ type, reviewer }) =>
      type === 'User' && reviewer?.login === 'Florious95'));
  requireThat(hasReviewer, 'Configure windows-release with Florious95 as a required reviewer and allow self-review');
  const policy = env.deployment_branch_policy;
  requireThat(policy?.custom_branch_policies === true && policy.protected_branches === false,
    'Configure windows-release with a selected deployment branch policy for main');
  const { total_count, branch_policies } = await api(`${path}/deployment-branch-policies`);
  requireThat(total_count === 1 && branch_policies?.length === 1 && branch_policies[0].type === 'branch' &&
    branch_policies[0].name === 'main', 'Only the main branch may deploy to windows-release');
}

export async function stageRelease(api, identity, dir, notes = '') {
  const { source, tag, names } = identity;
  const files = await Promise.all(names.map(async (name) => [name, await readFile(join(dir, name))]));
  const checksums = Buffer.from(files.map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`).join(''));
  await writeFile(join(dir, CHECKSUMS), checksums);

  requireThat(!await api(`/git/ref/tags/${tag}`, { missing: true }), 'Release tag already exists');
  for (let page = 1; ; page++) {
    const releases = await api(`/releases?per_page=100&page=${page}`);
    requireThat(!releases.some((release) => release.tag_name === tag), 'A draft or release already exists for this version');
    if (releases.length < 100) break;
  }
  const draft = await api('/releases', { method: 'POST', data: {
    tag_name: tag, target_commitish: source, name: `Corral ${tag.slice('windows-v'.length)} for Windows`, draft: true,
    body: 'Corral desktop for Windows x64.\n\n- NSIS setup executable and MSI installer.\n' +
      '- Portable ZIP: extract the whole archive before opening `Corral.exe`.\n' +
      '- Includes the bundled WSL2 session service.\n\nVerify downloads against `SHA256SUMS`.' +
      (notes.trim() ? `\n\n${notes.trim()}` : ''),
  } });
  checkDraft(draft, identity);
  const uploads = [...files, [CHECKSUMS, checksums]];
  for (const [name, bytes] of uploads) {
    await api(`/releases/${draft.id}/assets?name=${encodeURIComponent(name)}`, { method: 'POST', bytes });
  }
  const staged = await api(`/releases/${draft.id}`);
  checkDraft(staged, identity);
  const assets = draftAssets(staged, names);
  for (const [name, bytes] of uploads) {
    requireThat(assets.get(name).digest === `sha256:${sha256(bytes)}`, `Upload digest mismatch: ${name}`);
  }
  requireThat(!await api(`/git/ref/tags/${tag}`, { missing: true }), 'Unexpected public tag after staging draft');
  return { id: draft.id, checksumsSha256: sha256(checksums) };
}

export async function publishRelease(api, identity, draftId, acceptedDigest) {
  const { source, tag, names } = identity;
  requireThat(/^[1-9]\d*$/.test(draftId) && HEX256.test(acceptedDigest), 'Draft ID and accepted SHA256SUMS digest required');
  await requireProtectedEnvironment(api);
  const draft = await api(`/releases/${draftId}`);
  checkDraft(draft, identity);
  const assets = draftAssets(draft, names);
  const manifest = assets.get(CHECKSUMS);
  const contents = await api(`/releases/assets/${manifest.id}`, { download: true });
  requireThat(sha256(contents) === acceptedDigest, 'Draft checksum manifest does not match acceptance');
  const lines = contents.toString('utf8').trimEnd().split('\n');
  requireThat(lines.length === names.length && names.every((name, i) => {
    const digest = lines[i].slice(0, 64);
    const asset = assets.get(name);
    return HEX256.test(digest) && lines[i] === `${digest}  ${name}` && asset.digest === `sha256:${digest}`;
  }), 'Draft package digests do not match acceptance');

  const ref = await api(`/git/ref/tags/${tag}`, { missing: true });
  if (ref) requireThat(ref.object.type === 'commit' && ref.object.sha === source, 'Existing tag points to different source');
  else await api('/git/refs', { method: 'POST', data: { ref: `refs/tags/${tag}`, sha: source } });
  const published = await api(`/releases/${draftId}`, { method: 'PATCH', data: { draft: false, make_latest: 'true' } });
  requireThat(published.draft === false && published.tag_name === tag, 'Draft was not published');
  return published.html_url;
}

function ghApi(repo, token) {
  requireThat(repo === 'Florious95/corral-desktop' && token, 'Release credential or repository is missing');
  return async (path, { method = 'GET', data, bytes, missing, download } = {}) => {
    const response = await fetch(`https://${bytes ? 'uploads' : 'api'}.github.com/repos/${repo}${path}`, {
      method, headers: {
        Authorization: `Bearer ${token}`, Accept: download ? 'application/octet-stream' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(bytes || data ? { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json' } : {}),
      }, body: bytes ?? (data ? JSON.stringify(data) : undefined),
    });
    if (missing && response.status === 404) return null;
    requireThat(response.ok, `${method} ${path}: GitHub API HTTP ${response.status}`);
    return download ? Buffer.from(await response.arrayBuffer()) : response.json();
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = await releaseVersion();
  const mode = process.argv[2];
  if (mode === 'version') console.log(version);
  else {
    const { RELEASE_SOURCE, GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY, GH_TOKEN, DRAFT_ID, ACCEPTED_SHA256 } = process.env;
    requireThat(GITHUB_REF === 'refs/heads/main', 'Release dispatch must target main');
    const identity = releaseIdentity(version, RELEASE_SOURCE, GITHUB_SHA);
    const api = ghApi(GITHUB_REPOSITORY, GH_TOKEN);
    if (mode === 'stage') console.log(JSON.stringify(await stageRelease(api, identity, 'release', process.env.RELEASE_NOTES)));
    else if (mode === 'publish') console.log(await publishRelease(api, identity, DRAFT_ID, ACCEPTED_SHA256));
    else throw new Error('Expected version, stage or publish');
  }
}
