// Defects first seen in the running app; each is replayed through the production App.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getLeaves } from '../src/lib/workspaceLayout.js';
import { fixture,leaf,tab,setup,box,agentMenu,pick } from './stage1-app-fixture.js';
import { mount,signals,elements,event } from './stage1-v2-component-fixture.js';
import { R,uid,rows,catalog,until } from './stage1-v2-wire-fixture.js';

const A=uid('A'),B=uid('B');
const one=()=>[catalog(rows([R]))];

test('Ctrl+T opens a blank tab even while the terminal swallows keys, and Ctrl+Alt+T stays with the terminal',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A))])});
  f.auth('A',one());await f.catalogVisible(A);
  // DOM order with the terminal focused: window capture, then xterm (which stops the key), then window bubble.
  const press=over=>{
    let stopped=false,terminalGotIt=false;
    const e=event({key:'t',ctrlKey:true,keyCode:84,target:{closest:()=>null,matches:()=>false},stopPropagation(){stopped=true;},...over});
    f.win.emit('keydown',e,true);
    if(!stopped){terminalGotIt=true;e.stopPropagation();}
    if(!stopped)f.win.emit('keydown',e,false);
    return {terminalGotIt,prevented:!!e.defaultPrevented};
  };
  assert.deepEqual(press({altKey:true}),{terminalGotIt:true,prevented:false});
  assert.equal(f.dataOf().tabs.length,1);
  assert.deepEqual(press(),{terminalGotIt:false,prevented:true});
  const {tabs,activeTabId}=f.dataOf();
  assert.deepEqual(tabs.map(x=>getLeaves(x.root)),[[A],[]]);
  assert.equal(activeTabId,tabs[1].id);
});

test('closing the session on screen keeps its own notice, and the next tab switch still clears it',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('two',leaf(B))])});
  const a=f.auth('A',one());f.auth('B',one());await f.catalogVisible(A);await f.catalogVisible(B);
  assert.equal(f.stage().activeUid,A);
  pick(agentMenu(f,A),'关闭').onClick();
  f.lookup(f.CloseAgentDialog).onConfirm();
  const [close]=a.of('close_session');
  a.receive('close_session_result',{req_id:close.req_id,ok:true});
  a.delta({remove:[R]});
  await until(()=>f.stage().activeUid!==A,'the closed session leaves the screen');
  assert.equal(f.lookup(f.Toast).message,'Agent 已关闭');
  f.bar().onSelectTab('tab-two');
  assert.equal(f.lookup(f.Toast).message,null);
});

test('a first session opened before the model lists it resizes its stream instead of subscribing again',async t=>{
  const f=await fixture(t);
  const a=f.auth('A',one());
  assert.equal(f.stage().activeUid,A,'the first listing opened it');
  assert.ok(!f.side().spaces.length,'the model has not listed it yet');
  const host=Object.assign(box(0,0,400,300),signals(),{closest:()=>null,isConnected:true,exactGrid:true});
  const stage=mount(f.splitComponent,f.stage(),e=>{if(e.props['data-stage'])e.props.ref.current=f.stageEl;});
  const paneProps=()=>elements(stage.run(f.stage()),e=>e.type===f.TerminalPane)[0].props;
  const pane=mount(f.TerminalPane,paneProps(),e=>{if(e.type==='div')e.props.ref.current=host;});
  f.cleanup.push(()=>{pane.unmount();stage.unmount();});
  pane.run();
  await f.catalogVisible(A);pane.run(paneProps());
  const grid=type=>a.of(type).map(x=>[x.ref,x.rows,x.cols]);
  assert.deepEqual([grid('subscribe'),grid('resize')],[[[R,21,50]],[]]);
  host.clientWidth=480;f.measure(host);
  assert.deepEqual([grid('subscribe'),grid('resize')],[[[R,21,50]],[[R,21,60]]]);
});
