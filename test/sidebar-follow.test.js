import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture,leaf,tab,setup,space,domNode,fillRef,agentMenu,pick } from './stage1-app-fixture.js';
import { R,S,CWD,OTHER,uid,rows,catalog,storage,until } from './stage1-v2-wire-fixture.js';
import { mount,elements } from './stage1-v2-component-fixture.js';

const A=uid('A'),AS=uid('A',S),B=uid('B'),HERE=space('A'),THERE=space('A',OTHER);
const split=()=>[catalog(rows([R])),catalog(rows([S],OTHER),OTHER)];
const tabs=()=>setup([tab('one',leaf(A)),tab('two',leaf(AS)),tab('three',leaf(A))]);
const stored=values=>{const data=storage();for(const [k,v] of Object.entries(values))data.setItem(k,JSON.stringify(v));return data;};
const focus=f=>[f.side().selected,f.side().activeUid];
async function start(t,{layout=tabs(),...rest}={}) {
  const f=await fixture(t,{layout,...rest});
  const a=f.auth('A',split());await f.catalogVisible(A);await f.catalogVisible(AS);
  return {f,a};
}

test('with default settings the sidebar aligns on the first listing and on every tab switch',async t=>{
  const {f}=await start(t);
  assert.deepEqual(focus(f),[HERE,A]);
  f.bar().onSelectTab('tab-two');
  assert.deepEqual(focus(f),[THERE,AS]);
});
test('a preview is followed like any other visible session',async t=>{
  const {f}=await start(t,{layout:setup([tab('one',leaf(A))])});
  f.side().onSelect('all');f.side().onOpenAgent(AS);
  assert.equal(f.stage().previewUid,AS);
  assert.deepEqual(focus(f),[THERE,AS]);
});
test('switching between two tabs that show the same session aligns again',async t=>{
  const {f}=await start(t);
  f.side().onSelect('all');
  f.bar().onSelectTab('tab-three');
  assert.deepEqual(focus(f),[HERE,A]);
});
for(const directoryTracking of [false,true]) {
  test(`following never opens collapsed groups or the sidebar (directory tracking ${directoryTracking?'on':'off'})`,async t=>{
    const closed={'corral.spacesOpen':false,'corral.agentsOpen':false,'corral.collapsed':true};
    const {f}=await start(t,{data:stored({directoryTracking,...closed})});
    f.bar().onSelectTab('tab-two');
    assert.equal(f.side().selected,THERE);
    assert.deepEqual([f.side().spacesOpen,f.side().agentsOpen,f.side().collapsed],[false,false,true]);
    assert.deepEqual(Object.keys(closed).map(k=>JSON.parse(f.mem.getItem(k))),[false,false,true]);
  });
}
test('the visible session moving to another directory is followed once',async t=>{
  const {f,a}=await start(t);
  f.side().onSelect('all');
  a.full([catalog(rows([R,S],OTHER),OTHER)]);
  await until(()=>f.side().selected===THERE,'selection follows the move');
  f.side().onSelect('all');
  a.full([catalog(rows([R,S],OTHER),OTHER)]);await new Promise(r=>setTimeout(r,150));
  assert.equal(f.side().selected,'all');
});
test('refresh, rename and leaving then returning in the same directory never pull a manual choice back',async t=>{
  const {f,a}=await start(t);
  assert.equal(f.side().selected,HERE,'following is really on');
  f.side().onSelect(THERE);
  a.full(split());
  const renamed=[{...rows([R])[0],name:'renamed'}];
  a.delta({change:renamed});
  await until(()=>f.stage().agentByKey.get(A)?.title==='renamed','rename is on screen');
  assert.equal(f.side().selected,THERE);
  a.delta({remove:[R]});await until(()=>!f.side().spaces.some(s=>s.key===HERE),'directory left');
  a.delta({add:renamed});await f.catalogVisible(A);
  assert.equal(f.side().selected,THERE);
});
test('a selected directory that vanishes falls back to all and is not selected again when it returns',async t=>{
  const {f,a}=await start(t);f.auth('B',[]);f.run(); // every checked host has said what it has
  assert.equal(f.side().selected,HERE,'following is really on');
  a.delta({remove:[R]});await until(()=>f.side().selected==='all','fallback');
  assert.equal(JSON.parse(f.mem.getItem('corral.selected')),'all');
  a.delta({add:rows([R])});await f.catalogVisible(A);
  assert.equal(f.side().selected,'all');
});

test('the followed session row is scrolled into the visible part of a long list',async t=>{
  const refs=Array.from({length:40},(_,i)=>`${R}${i}`),[first,last]=[refs[0],refs[39]].map(r=>uid('A',r));
  const f=await fixture(t,{layout:setup([tab('one',leaf(first)),tab('two',leaf(last))])});
  f.auth('A',[catalog(refs.map((ref,i)=>({...rows([ref])[0],name:`s${String(i).padStart(2,'0')}`})))]);await f.catalogVisible(last);
  const listProps=()=>elements(mount(f.Sidebar,f.side()).run(),x=>x.type===f.AgentsList)[0].props;
  const list=mount(f.AgentsList,listProps(),fillRef);f.cleanup.push(()=>list.unmount());
  const visible=key=>{
    const tree=list.run(listProps()),view=elements(tree,x=>x.props.className==='agents-viewport')[0].props;
    const row=elements(tree,x=>x.props.agent?.key===key)[0],at=view.ref.current.scrollTop;
    return !!row&&row.props.top>=at&&row.props.top+34<=at+view.style.height;
  };
  assert.deepEqual([visible(first),visible(last)],[true,false]);
  f.bar().onSelectTab('tab-two');
  assert.equal(visible(last),true);
});

/* Directory reported by the terminal */
const spaceOf=(f,key)=>f.side().spaces.find(s=>s.sessions.some(x=>x.uid===key))?.key;
function report(f,payload,key=A) {
  const {onDirectory}=f.terminal(key);
  assert.equal(typeof onDirectory,'function','the pane accepts reported directories');
  onDirectory(key,payload);
}
const beyondLevel2=wire=>wire.sent.filter(x=>!x.type.startsWith('level2_')).length;
const NEWDIR='/qa/reported dir',NEWSPACE=space('A',NEWDIR),PAYLOAD='file://some-host/qa/reported%20dir';

test('with tracking on, a reported directory moves the session until its own host lists again',async t=>{
  const {f,a}=await start(t,{data:stored({directoryTracking:true}),layout:setup([tab('one',leaf(A)),tab('two',leaf(B))])});
  const b=f.auth('B',[catalog(rows([R]))]);await f.catalogVisible(B);
  pick(agentMenu(f,A),'收藏').onClick();
  const isFav=()=>f.stage().agentByKey.get(A).fav;assert.equal(isFav(),true);
  const sent=[beyondLevel2(a),beyondLevel2(b)],bindings=JSON.stringify(f.dataOf().sessionBindings);
  assert.ok(bindings?.includes(CWD),'the workspace has a recorded directory to protect');
  report(f,PAYLOAD);
  await until(()=>spaceOf(f,A)===NEWSPACE,'the row moved');
  assert.equal(f.side().selected,NEWSPACE,'and the sidebar followed');
  assert.equal(isFav(),true,'a favourite stays a favourite');
  assert.deepEqual([beyondLevel2(a),beyondLevel2(b)],sent,'the report stays on this machine');
  assert.equal(JSON.stringify(f.dataOf().sessionBindings),bindings,'the saved directory record is untouched');
  b.delta({change:[{...rows([R])[0],name:'b-renamed'}]});
  await until(()=>f.stage().agentByKey.get(B)?.title==='b-renamed','other host refreshed');
  assert.equal(spaceOf(f,A),NEWSPACE,'another host does not end it');
  a.delta({change:[{...rows([R])[0],name:'a-renamed'}]});
  await until(()=>spaceOf(f,A)===HERE,'its own host ends it');
  assert.equal(f.side().selected,HERE);
});
test('a full listing from the host also ends a reported directory',async t=>{
  const {f,a}=await start(t,{data:stored({directoryTracking:true})});
  report(f,PAYLOAD);await until(()=>spaceOf(f,A)===NEWSPACE,'the row moved');
  a.full(split());await until(()=>spaceOf(f,A)===HERE,'the listing wins');
});
test('with tracking off, or for an unrecognized report, nothing moves',async t=>{
  for(const [directoryTracking,payload] of [[false,PAYLOAD],[true,'relative/dir'],[true,'http://host/qa/x']]) {
    await t.test(`tracking ${directoryTracking}: ${payload}`,async t=>{
      const {f}=await start(t,{data:stored({directoryTracking})});
      report(f,payload);await new Promise(r=>setTimeout(r,150));
      assert.equal(spaceOf(f,A),HERE);
      assert.equal(f.side().selected,HERE);
    });
  }
});
test('the terminal hands every directory report up as raw text, with tracking off',async t=>{
  const {f}=await start(t);const seen=[];
  const node=Object.assign(domNode(),{isConnected:true,realBuffer:true});
  const pane=mount(f.TerminalPane,{...f.terminal(A),onDirectory:(...args)=>seen.push(args)},
    e=>{if(e.type==='div')e.props.ref.current=node;});
  f.cleanup.push(()=>pane.unmount());pane.run();
  await new Promise(done=>node.view.term.write(`\x1b]7;${PAYLOAD}\x07\x1b]7;relative\x1b\\`,done));
  assert.deepEqual(seen,[[A,PAYLOAD],[A,'relative']]);
});
