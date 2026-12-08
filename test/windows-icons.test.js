import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { APP_ICON_GROUP, SETUP_ICON_GROUP, icoFrames, verifyIconGroup } from '../scripts/verify-windows-icons.mjs';

const ico = readFileSync(new URL('../src-tauri/icons/icon.ico', import.meta.url));

/** A minimal PE32+ whose only section holds RT_ICON and RT_GROUP_ICON resources. */
function peWithIconGroups(groups) {
  const icons = [];
  const groupResources = groups.map(({ id, frames }) => {
    const data = Buffer.alloc(6 + 14 * frames.length);
    data.writeUInt16LE(1, 2);
    data.writeUInt16LE(frames.length, 4);
    frames.forEach(({ header, image }, i) => {
      header.copy(data, 6 + 14 * i);
      icons.push({ id: icons.length + 1, data: image });
      data.writeUInt16LE(icons.length, 18 + 14 * i);
    });
    return { id, data };
  });
  const types = [[3, icons], [14, groupResources]];
  const dirSize = (count) => 16 + 8 * count;
  let size = dirSize(types.length);
  const place = (bytes) => { const at = size; size += bytes; return at; };
  const typeDirs = types.map(([, items]) => place(dirSize(items.length)));
  const langDirs = types.map(([, items]) => items.map(() => place(dirSize(1))));
  const leaves = types.map(([, items]) => items.map(() => place(16)));
  const blobs = types.map(([, items]) => items.map(({ data }) => place(data.length)));
  const rsrc = Buffer.alloc(size);
  const dir = (at, entries) => {
    rsrc.writeUInt16LE(entries.length, at + 14);
    entries.forEach(([id, child], i) => { rsrc.writeUInt32LE(id, at + 16 + 8 * i); rsrc.writeUInt32LE(child, at + 20 + 8 * i); });
  };
  dir(0, types.map(([type], t) => [type, 0x80000000 + typeDirs[t]]));
  types.forEach(([, items], t) => {
    dir(typeDirs[t], items.map(({ id }, i) => [id, 0x80000000 + langDirs[t][i]]));
    items.forEach(({ data }, i) => {
      dir(langDirs[t][i], [[1033, leaves[t][i]]]);
      rsrc.writeUInt32LE(0x1000 + blobs[t][i], leaves[t][i]);
      rsrc.writeUInt32LE(data.length, leaves[t][i] + 4);
      data.copy(rsrc, blobs[t][i]);
    });
  });
  const pe = Buffer.alloc(0x200 + rsrc.length);
  pe.write('MZ', 0, 'ascii');
  pe.writeUInt32LE(0x40, 0x3c);
  pe.writeUInt32LE(0x4550, 0x40);
  pe.writeUInt16LE(1, 0x46);
  pe.writeUInt16LE(240, 0x54);
  pe.writeUInt16LE(0x20b, 0x58);
  pe.writeUInt32LE(0x1000, 0x58 + 128);
  pe.writeUInt32LE(rsrc.length, 0x58 + 132);
  const section = 0x58 + 240;
  pe.write('.rsrc', section, 'ascii');
  pe.writeUInt32LE(rsrc.length, section + 8);
  pe.writeUInt32LE(0x1000, section + 12);
  pe.writeUInt32LE(rsrc.length, section + 16);
  pe.writeUInt32LE(0x200, section + 20);
  rsrc.copy(pe, 0x200);
  return pe;
}

const frames = () => icoFrames(ico).map(({ header, image }) => ({ header: Buffer.from(header), image: Buffer.from(image) }));

test('icon gate accepts installer and app icon groups equal to icon.ico frame by frame', () => {
  assert.equal(verifyIconGroup(peWithIconGroups([{ id: SETUP_ICON_GROUP, frames: frames() }]), SETUP_ICON_GROUP, ico), 6);
  // rc.exe stores the planes count 0 of PNG frames as 1, as the Rust-built app does.
  const app = frames().map(({ header, image }) => { header.writeUInt16LE(1, 4); return { header, image }; });
  assert.equal(verifyIconGroup(peWithIconGroups([{ id: APP_ICON_GROUP, frames: app }]), APP_ICON_GROUP, ico), 6);
});

test('icon gate rejects a stale, altered, reordered, incomplete or shadowed icon', () => {
  const check = (groups, pattern) => assert.throws(() => verifyIconGroup(peWithIconGroups(groups), SETUP_ICON_GROUP, ico), pattern);
  const altered = frames();
  altered[5].image[altered[5].image.length - 1] ^= 1;
  check([{ id: SETUP_ICON_GROUP, frames: altered }], /frame 5 image differs/);
  const [first, second, ...rest] = frames();
  check([{ id: SETUP_ICON_GROUP, frames: [second, first, ...rest] }], /frame 0 header differs/);
  check([{ id: SETUP_ICON_GROUP, frames: frames().slice(1) }], /frame count differs/);
  check([{ id: 1, frames: frames() }, { id: SETUP_ICON_GROUP, frames: frames() }], /first icon group, which Windows shows, must be 103/);
  check([], /first icon group, which Windows shows, must be 103/);
  const wrongBits = frames();
  wrongBits[2].header.writeUInt16LE(8, 6);
  check([{ id: SETUP_ICON_GROUP, frames: wrongBits }], /frame 2 header differs/);
});
