import { test } from 'node:test';
import assert from 'node:assert/strict';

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
