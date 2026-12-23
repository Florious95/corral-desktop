import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture,leaf,tab,setup } from './stage1-app-fixture.js';
import { R,OTHER,uid,rows,catalog,storage,until } from './stage1-v2-wire-fixture.js';

const load=()=>import('../src/lib/reportedDirectory.js');

test('file addresses and absolute paths become one normalized absolute path, whatever the host name',async()=>{
  const {parseReportedDirectory}=await load();
  for(const [payload,path] of [
    ['file://host/home/a%20b','/home/a b'],['file:///home/a','/home/a'],['file://other.example/home/a','/home/a'],
    ['file:///C:/x','/mnt/c/x'],['/srv','/srv'],['file://host/%E7%9B%AE%E5%BD%95','/目录'],
  ])assert.equal(parseReportedDirectory(payload),path,payload);
});
test('empty, relative, undecodable and foreign-protocol reports are not directories',async()=>{
  const {parseReportedDirectory}=await load();
  for(const payload of ['','a/b','file://host/bad%zz','http://host/home/a','ssh://host/home/a'])
    assert.equal(parseReportedDirectory(payload),null,payload);
});

test('a reported directory joins the row of another host that already has it',async t=>{
  const data=storage();data.setItem('directoryTracking','true');
  const f=await fixture(t,{data,layout:setup([tab('one',leaf(uid('A')))])});
  f.auth('A',[catalog(rows([R]))]);f.auth('B',[catalog(rows([R],OTHER),OTHER)]);
  await f.catalogVisible(uid('A'));await f.catalogVisible(uid('B'));
  f.terminal(uid('A')).onDirectory(uid('A'),`file://host${OTHER}`);
  const row=()=>f.side().spaces.find(s=>s.key===OTHER);
  await until(()=>row()?.sessions.length===2,'one row holds both');
  assert.deepEqual([f.side().spaces.length,row().count,f.side().selected],[1,2,OTHER]);
});
