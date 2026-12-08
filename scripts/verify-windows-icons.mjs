import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// Check the delivered PE icons, not just tauri.conf.json: NSIS loads group 103
// for its window and taskbar button, and Rust embeds the app icon as 32512.
export const SETUP_ICON_GROUP = 103;
export const APP_ICON_GROUP = 32512;
const RT_ICON = 3;
const RT_GROUP_ICON = 14;

/** Frames of an .ico in directory order: the 12 header bytes a PE group entry repeats, and the image. */
export function icoFrames(ico) {
  assert.equal(ico.readUInt16LE(2), 1, 'expected an .ico file');
  return Array.from({ length: ico.readUInt16LE(4) }, (_, i) => {
    const entry = 6 + 16 * i;
    const offset = ico.readUInt32LE(entry + 12);
    return { header: ico.subarray(entry, entry + 12), image: ico.subarray(offset, offset + ico.readUInt32LE(entry + 8)) };
  });
}

/** Entries of one resource type in directory order, each with the data of its first language. */
function resourceEntries(pe, type) {
  assert.equal(pe.toString('ascii', 0, 2), 'MZ', 'expected a Windows executable');
  const header = pe.readUInt32LE(0x3c);
  assert.equal(pe.readUInt32LE(header), 0x00004550, 'expected a PE header');
  const optional = header + 24;
  const resourceRva = pe.readUInt32LE(optional + (pe.readUInt16LE(optional) === 0x20b ? 112 : 96) + 16);
  const sectionTable = optional + pe.readUInt16LE(header + 20);
  const sections = Array.from({ length: pe.readUInt16LE(header + 6) }, (_, i) => {
    const at = sectionTable + 40 * i;
    return { va: pe.readUInt32LE(at + 12), size: Math.max(pe.readUInt32LE(at + 8), pe.readUInt32LE(at + 16)), raw: pe.readUInt32LE(at + 20) };
  });
  const fileOffset = (rva) => {
    const section = sections.find(({ va, size }) => rva >= va && rva < va + size);
    assert.ok(section, `RVA 0x${rva.toString(16)} is outside every section`);
    return rva - section.va + section.raw;
  };
  const base = fileOffset(resourceRva);
  const children = (dir) => Array.from(
    { length: pe.readUInt16LE(base + dir + 12) + pe.readUInt16LE(base + dir + 14) },
    (_, i) => ({ id: pe.readUInt32LE(base + dir + 16 + 8 * i), child: pe.readUInt32LE(base + dir + 20 + 8 * i) }),
  );
  const typeEntry = children(0).find(({ id }) => id === type);
  if (!typeEntry) return [];
  return children(typeEntry.child & 0x7fffffff).map(({ id, child }) => {
    const leaf = base + children(child & 0x7fffffff)[0].child;
    const start = fileOffset(pe.readUInt32LE(leaf));
    return { id, data: pe.subarray(start, start + pe.readUInt32LE(leaf + 4)) };
  });
}

/** Asserts that the shell's icon group is `groupId` and equals `ico` frame by frame. */
export function verifyIconGroup(pe, groupId, ico) {
  const groups = resourceEntries(pe, RT_GROUP_ICON);
  assert.equal(groups[0]?.id, groupId, `the first icon group, which Windows shows, must be ${groupId}`);
  const icons = new Map(resourceEntries(pe, RT_ICON).map(({ id, data }) => [id, data]));
  const group = groups[0].data;
  const expected = icoFrames(ico);
  assert.equal(group.readUInt16LE(4), expected.length, 'icon frame count differs from icon.ico');
  expected.forEach(({ header, image }, i) => {
    const entry = group.subarray(6 + 14 * i, 20 + 14 * i);
    // A resource compiler may store the planes count 0 that PNG frames carry in an .ico as 1.
    const normalized = Buffer.from(header);
    if (normalized.readUInt16LE(4) === 0 && entry.readUInt16LE(4) === 1) normalized.writeUInt16LE(1, 4);
    assert.deepEqual(entry.subarray(0, 12), normalized, `icon frame ${i} header differs from icon.ico`);
    assert.deepEqual(icons.get(entry.readUInt16LE(12)), image, `icon frame ${i} image differs from icon.ico`);
  });
  return expected.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const nsis = 'src-tauri/target/release/bundle/nsis';
  const setups = process.argv[2] ? [process.argv[2]] : readdirSync(nsis).filter((name) => name.endsWith('-setup.exe')).map((name) => join(nsis, name));
  assert.equal(setups.length, 1, `expected exactly one NSIS installer, found ${setups.length}`);
  const app = process.argv[3] || 'src-tauri/target/release/corral-desktop.exe';
  const ico = readFileSync('src-tauri/icons/icon.ico');
  for (const [path, group] of [[setups[0], SETUP_ICON_GROUP], [app, APP_ICON_GROUP]]) {
    const frames = verifyIconGroup(readFileSync(path), group, ico);
    console.log(`${path}: icon group ${group} equals src-tauri/icons/icon.ico (${frames} frames)`);
  }
}
