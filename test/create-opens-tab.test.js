import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import { fixture,leaf,tab,setup } from './stage1-app-fixture.js';
import { R,S,R2,CWD,uid,rows,catalog,until } from './stage1-v2-wire-fixture.js';

const A=uid('A'),B=uid('B'),NEW='/tmp/tmux-1000/s1v2\x1f%7',N=uid('A',NEW);
const one=()=>[catalog(rows([R]))];

async function submit(f) {
  const a=f.auth('A',one()),b=f.auth('B',one());
  await f.catalogVisible(A);await f.catalogVisible(B);
  f.side().onNewAgent(f.side().spaces[0].key);
  const form=f.lookup(f.NewAgentDialog);
  assert.equal(form.open,true);
  form.onCreate({provider:'pi',name:'s1-new',bypass:false});
  const [request]=a.of('create_agent');
  assert.equal(request.workspace,CWD);
  const succeed=()=>{a.receive('create_agent_result',{req_id:request.req_id,ok:true,ref:NEW,name:'s1-new',naming:'cli'});f.run();};
  return {a,b,succeed,dialog:()=>f.lookup(f.NewAgentDialog)};
}
const listed=f=>f.catalogVisible(N);
const pinnedAndOne=()=>setup([tab('pin',leaf(B),B,true),tab('one',leaf(A))]);
function assertOwnTab(f) {
  const {tabs,activeTabId}=f.dataOf();
  assert.deepEqual(tabs.map(x=>[x.pinned,w.getLeaves(x.root)]),[[true,[B]],[false,[N]],[false,[A]]]);
  assert.equal(tabs[1].id,activeTabId);
  assert.deepEqual([f.stage().activeUid,f.stage().previewUid],[N,null]);
}

test('a created session opens its own regular tab after the pinned ones once its result and then its listing arrive',async t=>{
  const f=await fixture(t,{layout:pinnedAndOne()});const c=await submit(f);
  c.succeed();
  assert.deepEqual(f.paneIds(),[['tab-pin',[B]],['tab-one',[A]]],'a result alone opens nothing');
  assert.equal(c.dialog().open,true);
  c.a.delta({add:rows([NEW])});await listed(f);
  assertOwnTab(f);
  assert.equal(c.dialog().open,false);
});
test('the listing may arrive before the result and the session still opens exactly once in its own tab',async t=>{
  const f=await fixture(t,{layout:pinnedAndOne()});const c=await submit(f);
  c.a.delta({add:rows([NEW])});await listed(f);
  assert.deepEqual(f.paneIds(),[['tab-pin',[B]],['tab-one',[A]]],'a listing alone opens nothing');
  c.succeed();assertOwnTab(f);
  c.succeed();c.a.full([catalog(rows([R,NEW]))]);f.run();
  assertOwnTab(f);
});
test('a preview on screen is dropped, not reused, when the created session opens',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A))])});const c=await submit(f);
  f.side().onOpenAgent(B);assert.equal(f.stage().previewUid,B);
  c.a.delta({add:rows([NEW])});await listed(f);c.succeed();
  assert.deepEqual(f.dataOf().tabs.map(x=>w.getLeaves(x.root)),[[N],[A]]);
  assert.deepEqual([f.stage().activeUid,f.stage().previewUid],[N,null]);
});
test('on a blank tab the created session fills that tab',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',null),tab('two',leaf(A))])});const c=await submit(f);
  c.succeed();c.a.delta({add:rows([NEW])});await listed(f);
  assert.deepEqual(f.paneIds(),[['tab-one',[N]],['tab-two',[A]]]);
  assert.deepEqual([f.bar().activeTabId,f.stage().activeUid],['tab-one',N]);
});
test('a created session that a tab already holds is jumped to instead of opened twice',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('two',leaf(N))])});const c=await submit(f);
  c.succeed();c.a.delta({add:rows([NEW])});await listed(f);
  assert.deepEqual(f.paneIds(),[['tab-one',[A]],['tab-two',[N]]]);
  assert.deepEqual([f.bar().activeTabId,f.stage().activeUid],['tab-two',N]);
});
for(const [how,lose] of [['disconnects',(f,c)=>c.a.drop()],['is unchecked',f=>f.toggle('A',false)]]) {
  test(`when the host ${how} the wait ends as unknown and a later listing never opens the session`,async t=>{
    const f=await fixture(t,{layout:setup([tab('one',leaf(A))])});const c=await submit(f);
    c.succeed();lose(f,c);
    await until(()=>f.lookup(f.Toast).message==='连接已断开，创建状态待核','unknown-outcome toast');
    if(how==='is unchecked')f.toggle('A',true);
    await until(()=>f.wire('A')!==c.a,'a new transport attempt',4000);
    const again=f.auth('A',[catalog(rows([R,NEW]))]);await listed(f);
    assert.deepEqual(f.paneIds(),[['tab-one',[A]]]);
    assert.equal(f.stage().previewUid,null);
    assert.equal(again.of('create_agent').length,0,'never replayed');
  });
}
