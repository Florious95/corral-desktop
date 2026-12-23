import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import { fixture,leaf,split,tab,setup,agentMenu,pick,box } from './stage1-app-fixture.js';
import { R,S,uid,rows,catalog,until } from './stage1-v2-wire-fixture.js';

const A=uid('A'),AS=uid('A',S),B=uid('B'),BS=uid('B',S),ADD='添加到当前标签页';
const labels=items=>items.map(x=>x.label);
async function start(t,tabs,size=[900,500]) {
  const f=await fixture(t,{layout:setup(tabs)});
  const a=f.auth('A',[catalog(rows([R,S]))]),b=f.auth('B',[catalog(rows([R,S]))]);
  await f.catalogVisible(A);await f.catalogVisible(BS);
  f.stage().stageRef.current=f.stageEl;resize(f,...size);
  return {f,a,b};
}
function resize(f,width,height) {
  Object.assign(f.stageEl,{clientWidth:width,clientHeight:height,getBoundingClientRect:box(0,60,width,height).getBoundingClientRect});
  f.measure(f.stageEl);f.run();
}
const shares=(node,share=1)=>node.kind==='leaf'?[share]:[...shares(node.first,share*node.ratio),...shares(node.second,share*(1-node.ratio))];

test('the first menu item adds the session to the right of the focused pane and leaves its other tab alone',async t=>{
  const {f,a,b}=await start(t,[tab('one',split(leaf(A),leaf(AS)),A),tab('two',leaf(B))]);
  const items=agentMenu(f,B);
  assert.deepEqual(labels(items),[ADD,'收藏','关闭 agent-cli']);
  pick(items,ADD).onClick();
  assert.deepEqual(f.paneIds(),[['tab-one',[A,B,AS]],['tab-two',[B]]]);
  assert.equal(f.stage().activeUid,B);
  for(const share of shares(f.dataOf().tabs[0].root))assert.ok(Math.abs(share-1/3)<1e-9,'three equal columns');
  assert.deepEqual([...a.of('close_session'),...b.of('close_session')],[]);
  assert.deepEqual(labels(agentMenu(f,B)),['收藏','关闭 agent-cli'],'not offered again');
});
test('the saved focus decides the place, not a preview, and the preview is cleared',async t=>{
  const {f}=await start(t,[tab('one',split(leaf(A),leaf(AS)),A)]);
  f.side().onOpenAgent(BS);assert.equal(f.stage().previewUid,BS);
  pick(agentMenu(f,B),ADD).onClick();
  assert.deepEqual(f.paneIds(),[['tab-one',[A,B,AS]]]);
  assert.equal(f.stage().previewUid,null);
});
test('on a blank tab the added session becomes the only pane',async t=>{
  const {f}=await start(t,[tab('one',null),tab('two',leaf(A))]);
  pick(agentMenu(f,B),ADD).onClick();
  assert.deepEqual(f.paneIds(),[['tab-one',[B]],['tab-two',[A]]]);
});
test('the item is offered at exactly 120 by 60 per pane and absent one pixel below',async t=>{
  const {f}=await start(t,[tab('one',leaf(A))]);
  for(const [width,height,offered] of [[246,60,true],[245,60,false],[246,59,false]]) {
    resize(f,width,height);
    assert.equal(labels(agentMenu(f,B)).includes(ADD),offered,`${width}×${height}`);
  }
});
test('a session on a disconnected host is not offered',async t=>{
  const {f,b}=await start(t,[tab('one',leaf(A))]);
  pick(agentMenu(f,B),ADD);
  b.drop();f.run();
  assert.equal((agentMenu(f,B)??[]).some(x=>x.label===ADD),false);
});
for(const [change,act] of [
  ['the active tab changed',({f})=>f.bar().onSelectTab('tab-two')],
  ['the host went offline',({b})=>b.drop()],
  ['the stage became too narrow',({f})=>resize(f,240,500)],
]) {
  test(`an open menu does nothing when ${change}`,async t=>{
    const s=await start(t,[tab('one',leaf(A)),tab('two',leaf(AS))]);
    const item=pick(agentMenu(s.f,B),ADD);
    act(s);const before=s.f.paneIds();
    item.onClick();
    assert.deepEqual(s.f.paneIds(),before);
    assert.equal(w.getLeaves(s.f.stage().root).includes(B),false);
  });
}
