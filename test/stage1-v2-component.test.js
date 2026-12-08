import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import { setNativeEngineForTests,resetNativeEngineForTests } from '../src/core/nativeCapabilities.js';
import { DeviceManager } from '../src/core/devices.js';
import { KEYS } from '../src/core/store.js';
import { HOLD_DELAY_MS } from '../src/lib/tabDrag.js';
import { loadComponentModules,mount,signals,elements,override,event } from './stage1-v2-component-fixture.js';
import { MemoryWire,R,R2,S,CWD,OTHER,uid,rows,catalog,devices,storage,until } from './stage1-v2-wire-fixture.js';

const A=uid('A'),B=uid('B'),A2=uid('A',R2), AS=uid('A',S), BS=uid('B',S);
const leaf=uid=>({kind:'leaf',uid});
const split=(a,b,ratio=.5)=>({kind:'split',axis:'x',ratio,first:a,second:b});
const tab=(label,root,activeUid=w.getLeaves(root)[0]??null,pinned=false)=>({id:`tab-${label}`,uid:`tab-${label}`,root,activeUid,pinned,name:label,isCustomTitle:true,isBlank:root===null});
const setup=(tabs,id='one')=>w.createMultiWorkspace({tabs,activeTabId:`tab-${id}`});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const evt=(x,y)=>event({clientX:x,clientY:y,currentTarget:{setPointerCapture(){},releasePointerCapture(){}},target:{closest:()=>null}});
const box=(left,top,width,height)=>({clientWidth:width,clientHeight:height,getBoundingClientRect:()=>({left,top,width,height})});

async function fixture(t,{platform='qa-web',layout,checked=['A','B'],data}={}){
  loadComponentModules(t);
  const mem=data??storage(),win=Object.assign(signals(),{screen:{availWidth:1280,availHeight:780},outerWidth:900,outerHeight:600}),watched=new Map(),raf=new Map(),sockets=[],native=[];
  const managers=new Set();
  const connectAll=DeviceManager.prototype.connectAll;
  t.mock.method(DeviceManager.prototype,'connectAll',function(...args){managers.add(this);return connectAll.apply(this,args);});
  const cleanup=[];
  let lastRaf=0;
  const stageEl=Object.assign(box(0,60,900,500),signals());
  const strip=Object.assign(box(0,0,720,48),{querySelectorAll:()=>[]});
  const doc=Object.assign(signals(),{documentElement:{setAttribute(){},style:{}},activeElement:null,querySelector:s=>s==='.tb-tabbar'?strip:null});
  const WebSocket=class extends MemoryWire {constructor(url){super(url);sockets.push(this);}};
  const ResizeObserver=class{
    constructor(cb){this.cb=cb;this.owned=new Set();}
    observe(target){this.owned.add(target);if(!watched.has(target))watched.set(target,new Set());watched.get(target).add(this.cb);}
    disconnect(){for(const target of this.owned)watched.get(target)?.delete(this.cb);}
  };
  const restore=override({window:win,document:doc,WebSocket,ResizeObserver,localStorage:mem,
    requestAnimationFrame:fn=>{raf.set(++lastRaf,fn);return lastRaf;},cancelAnimationFrame:id=>raf.delete(id)});
  setNativeEngineForTests({platform,wsl:{checkEnvironment:async()=>{native.push('checkEnvironment');return {wsl_installed:false,ubuntu_installed:false};}}});
  t.after(async()=>{
    await Promise.resolve();
    try {for(const fn of cleanup.reverse())fn();for(const dm of managers)dm.disconnectAll();}
    finally{resetNativeEngineForTests();restore();}
  });
  const local={id:'local',name:'Local QA',url:'ws://127.0.0.1:9900/ws',token:''};
  const seedDevices=[...devices,local];
  mem.setItem(KEYS.checkedDevices,JSON.stringify(checked));
  if(layout)mem.setItem(w.MULTI_WORKSPACE_STORAGE_KEY,w.serializeWorkspace(layout));
  const [{default:App},{default:Sidebar},{default:SplitPanes},{default:AgentsList},{default:TerminalPane},{default:TabBar},
    {default:DevicesPopover},{default:NewAgentDialog},{default:CloseAgentDialog},{default:ContextMenu},{default:Toast},
    {default:AddDeviceDialog},{default:WslBootstrapCard}] = await Promise.all([
    import('../src/App.jsx'),import('../src/components/sidebar/Sidebar.jsx'),import('../src/components/terminal/SplitPanes.jsx'),
    import('../src/components/sidebar/AgentsList.jsx'),import('../src/components/terminal/TerminalPane.jsx'),import('../src/components/chrome/TabBar.jsx'),
    import('../src/components/chrome/DevicesPopover.jsx'),import('../src/components/chrome/NewAgentDialog.jsx'),import('../src/components/chrome/CloseAgentDialog.jsx'),
    import('../src/components/chrome/ContextMenu.jsx'),import('../src/components/chrome/Toast.jsx'),import('../src/components/chrome/AddDeviceDialog.jsx'),
    import('../src/components/chrome/WslBootstrapCard.jsx'),
  ]);
  const app=mount(App,{seedDevices},e=>{ if(e.props.ref?.current===null) e.props.ref.current={style:{}}; });
  cleanup.push(()=>app.unmount());
  const lookup=type=>elements(app.run(),e=>e.type===type)[0]?.props;
  app.run();
  const side=()=>lookup(Sidebar), stage=()=>lookup(SplitPanes), bar=()=>lookup(TabBar);
  const wire=id=>sockets.filter(s=>new URL(s.url).hostname===`${id.toLowerCase()}.qa.invalid`).at(-1);
  function auth(host,spaces){const socket=wire(host);assert.ok(socket,`expected opened ${host} transport attempt`);socket.open();socket.accept();socket.full(spaces);return socket;}
  async function catalogVisible(key){return until(()=>side().agents.find(a=>a.key===key&&(!side().closing[a.key])),'fresh sidebar listing');}
  const terminal=key=>{const st=stage();const ag=st?.agentByKey.get(key);assert.ok(ag,`fixture expected live or retained ${key}`);return st.renderPane(ag,{containerWidth:400,containerHeight:300,isVisible:true}).props;};
  const dataOf=()=>{app.run();return JSON.parse(mem.getItem(w.MULTI_WORKSPACE_STORAGE_KEY));};
  const paneIds=()=>dataOf().tabs.map(x=>[x.id,w.getLeaves(x.root)]);
  return {win,doc,native,mem,lookup,side,stage,bar,terminal,dataOf,paneIds,wire,auth,catalogVisible,stageEl,strip,cleanup,
    splitComponent:SplitPanes,Sidebar,TerminalPane,AgentsList,DevicesPopover,NewAgentDialog,CloseAgentDialog,ContextMenu,Toast,WslBootstrapCard,AddDeviceDialog,
    run:()=>app.run(),
    flushRaf(){for(const [id,fn] of [...raf]){raf.delete(id);fn();}},
    measure(target){for(const cb of watched.get(target)||[])cb([{target,contentRect:{width:target.clientWidth,height:target.clientHeight}}]);},
  };
}
const one=ref=>[catalog(rows([ref]))];
const two=()=>[catalog(rows([R,S]))];

test('H1 production App: explicitly no selected devices never invokes WSL heal or overlays its retained workspace', async t=>{
  const f=await fixture(t,{platform:'windows',checked:[],layout:setup([tab('one',leaf(A))])});
  await Promise.resolve();f.run();
  assert.deepEqual(f.native,[],'actual Windows startup took an unauthorized local-heal action for unchecked Local');
  assert.equal(f.lookup(f.WslBootstrapCard),undefined);
  assert.deepEqual(f.paneIds(),[['tab-one',[A]]]);
  assert.ok(f.side().onToggleDevices);
});

test('W2 production first accepted listing uses the first wire session, not sorted sidebar or an explicit blank', async t=>{
  const f=await fixture(t);
  f.auth('A',[catalog(rows([S],OTHER),OTHER),catalog(rows([R]))]);
  await f.catalogVisible(A);
  assert.deepEqual(f.paneIds().map(([,keys])=>keys),[[AS]],'implicit blank must receive first real session in wire order');
  const oldTab=f.bar().activeTabId;
  f.bar().onCreateTab();
  assert.notEqual(f.bar().activeTabId,oldTab);
  f.auth('B',one(R));
  await f.catalogVisible(B);
  assert.deepEqual(w.getLeaves(f.stage().root),[],'explicit blank stays blank when another selected host lists');
  assert.equal(f.stage().previewUid,null);
});

test('B1–B3 production listing: a same-host drift restores shared saved identity and actual wire input, not B', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',split(leaf(A),leaf(B),.31),A,true),tab('two',leaf(A))])});
  const a=f.auth('A',one(R)), b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  const original=f.dataOf();
  a.delta({remove:[R],add:rows([R2])});
  await f.catalogVisible(A2);
  assert.deepEqual(f.paneIds(),[['tab-one',[A2,B]],['tab-two',[A2]]],'a real accepted catalog must rebind durable shape before navigation');
  assert.deepEqual(f.dataOf().tabs.map(x=>[x.name,x.pinned]),original.tabs.map(x=>[x.name,x.pinned]));
  assert.equal(f.dataOf().tabs[0].root.ratio,.31);
  assert.equal(f.dataOf().tabs[0].activeUid,A2);
  const bCount=b.of('input').length;
  f.terminal(A2).onText('fresh after real accepted listing');
  assert.equal(a.of('input').at(-1)?.ref,R2);
  assert.equal(b.of('input').length,bCount);
  assert.ok(f.dataOf().sessionBindings.some(entry=>entry.uid===A2&&entry.name==='same-name'));
});

test('B1/B3 user ownership action saves an exact already-visible row without waiting for another catalog frame', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A))])});
  f.auth('A',one(R));const b=f.auth('B',[catalog([{...rows([R])[0],cwd:'/qa/working/session'}],OTHER)]);
  await f.catalogVisible(A);await f.catalogVisible(B);
  f.bar().onCreateTab();
  const target=f.bar().activeTabId;
  f.side().onOpenAgent(B);
  const before=b.seq;
  assert.deepEqual(f.paneIds().find(([id])=>id===target)?.[1],[B]);
  assert.deepEqual(f.dataOf().sessionBindings?.find(x=>x.uid===B),{uid:B,deviceId:'B',cwd:'/qa/working/session',name:'same-name'});
  assert.equal(b.seq,before,'no unrelated later catalog is required for persistence');
});

test('C1/C2 production confirm path: absence before matching typed result preserves layouts; real close prunes only A globally (carried guard)', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',split(leaf(A),split(leaf(B),leaf(AS),.30),.32),B,true),tab('two',leaf(A))])});
  const a=f.auth('A',two()),b=f.auth('B',one(R));await f.catalogVisible(A);await f.catalogVisible(B);
  f.side().onAgentMenu(evt(210,150),A);
  f.lookup(f.ContextMenu).items.find(item=>item.label==='关闭').onClick();
  assert.equal(f.lookup(f.CloseAgentDialog).open,true);
  f.lookup(f.CloseAgentDialog).onConfirm();
  const close=a.of('close_session').at(-1);assert.equal(close?.ref,R);
  a.delta({remove:[R]});
  await until(()=>!f.side().agents.some(x=>x.key===A&&!f.side().closing[x.key]),'actual A catalog omission');
  assert.deepEqual(f.paneIds(),[['tab-one',[A,B,AS]],['tab-two',[A]]]);
  b.receive('close_session_result',{req_id:close.req_id,ok:true});
  assert.deepEqual(f.paneIds(),[['tab-one',[A,B,AS]],['tab-two',[A]]]);
  a.receive('close_session_result',{req_id:close.req_id,ok:true});
  assert.deepEqual(f.paneIds(),[['tab-one',[B,AS]],['tab-two',[]]]);
  assert.deepEqual([f.dataOf().tabs[0].root.ratio,f.stage().activeUid,f.dataOf().tabs[0].pinned],[.30,B,true]);
  assert.equal(b.of('close_session').length,0);
});

test('H3 production App sidebar selection persists fallback after a real host directory disappears and returns', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A))])});
  const a=f.auth('A',one(R));f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  f.side().onSelect(uid('A',CWD));
  assert.equal(f.side().selected,uid('A',CWD));
  a.delta({remove:[R]});
  await until(()=>!f.side().spaces.some(x=>x.key===uid('A',CWD)),'A Space actually absent from UI projection');
  assert.equal(f.side().selected,'all','real selected Space must be reset, not only display a fallback');
  assert.equal(JSON.parse(f.mem.getItem('corral.selected')),'all');
  a.delta({add:rows([R])});await f.catalogVisible(A);
  assert.equal(f.side().selected,'all');
  assert.deepEqual(f.paneIds(),[['tab-one',[A]]]);
});

test('H2 production App: missing catalog leaf releases responder and never writes input to same ref on either host', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',split(leaf(A),leaf(B),.31),A,true)])});
  const a=f.auth('A',one(R)),b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  assert.equal(f.terminal(A).focused,true);
  a.delta({remove:[R]});
  await until(()=>!f.side().spaces.some(x=>x.key===uid('A',CWD)),'owner really missing despite still authenticated socket');
  const prior=[a.of('input').length,b.of('input').length];
  f.terminal(A).onText?.('must not send to missing A');
  assert.deepEqual([a.of('input').length,b.of('input').length],prior,'explicit input into absent leaf must not write, even on ready socket');
  assert.equal(f.terminal(A).focused,false);
  assert.equal(f.terminal(B).focused,false,'no automatic transfer to adjacent B');
  assert.deepEqual(f.paneIds(),[['tab-one',[A,B]]]);
});

test('H2 production App: B in-flight Enter survives actual A socket loss', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',split(leaf(A),leaf(B),.31),B)])});
  const a=f.auth('A',one(R)),b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  f.terminal(B).onText('B live in flight');
  const tx=b.of('input').at(-1);assert.ok(tx?.req_id);
  const pending=f.terminal(B).onEnter();
  a.drop();b.receive('input_ack',{req_id:tx.req_id,ok:true});
  await pending;
  assert.deepEqual(b.of('input').map(({req_id,...payload})=>payload),
    [{ref:R,text:'B live in flight'},{ref:R}], 'A state callback must not prevent B’s canonical bare Enter');
  assert.equal(a.of('input').length,0);
});

test('K1 production Windows key action opens dialog on selected real Space, never sends on keydown/cancel; guard modifiers/editor', async t=>{
  const f=await fixture(t,{platform:'windows',layout:setup([tab('one',leaf(A))])});
  // Existing user action starts selected remote test links even on a host with no local WSL.
  f.lookup(f.AddDeviceDialog)?.onSubmit({name:'Extra QA',url:'ws://extra.qa.invalid/ws',token:'synthetic-only'});
  const a=f.wire('A')?.of('list').length ? f.wire('A') : f.auth('A',one(R));
  const b=f.wire('B')?.of('list').length ? f.wire('B') : f.auth('B',[catalog(rows([R],OTHER),OTHER)]);
  await f.catalogVisible(A);await f.catalogVisible(B);
  f.side().onSelect(uid('B',OTHER));f.run();
  const key=(over={})=>event({key:'n',ctrlKey:true,keyCode:78,target:{closest:()=>null,matches:()=>false},...over});
  for(const extra of [{altKey:true},{shiftKey:true},{metaKey:true},{repeat:true},{isComposing:true},{keyCode:229},
    {target:{tagName:'INPUT',closest:()=>({tagName:'INPUT'}),matches:()=>true}}]){
    f.win.emit('keydown',key(extra));assert.equal(f.lookup(f.NewAgentDialog).open,false);
  }
  f.win.emit('keydown',key());
  let form=f.lookup(f.NewAgentDialog);
  assert.equal(form.open,true,'real key handler enters the existing creation dialog');
  assert.deepEqual([a.of('create_agent').length,b.of('create_agent').length],[0,0]);
  form.onCancel();assert.equal(f.lookup(f.NewAgentDialog).open,false);
  assert.deepEqual([a.of('create_agent').length,b.of('create_agent').length],[0,0]);
  f.win.emit('keydown',key());form=f.lookup(f.NewAgentDialog);
  form.onCreate({provider:'pi',name:'s1-qa',bypass:false});
  assert.deepEqual(b.of('create_agent').map(x=>[x.anchor_ref,x.workspace]),[[R,OTHER]]);
  assert.equal(a.of('create_agent').length,0);
});

test('W3 production Agent menu adds a live session from another Tab without removing its source owner', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('two',leaf(B))])});
  const a=f.auth('A',one(R)),b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  f.stage().stageRef.current=f.stageEl;
  f.side().onAgentMenu(evt(200,150),B);
  const added=f.lookup(f.ContextMenu).items.find(item=>item.label==='添加到当前标签页');
  assert.ok(added,'existing Agent context menu must offer the real Add To Current Tab action');
  added.onClick();
  assert.deepEqual(f.paneIds(),[['tab-one',[A,B]],['tab-two',[B]]]);
  assert.equal(f.stage().activeUid,B);
  f.stage().onClosePane(B);
  assert.deepEqual(f.paneIds(),[['tab-one',[A]],['tab-two',[B]]]);
  assert.deepEqual([a.of('close_session').length,b.of('close_session').length],[0,0]);
});

test('G1 production header release obtains durable live UID; invalid gutter release cannot reorder', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('two',split(leaf(B),leaf(BS)),BS)])});
  f.auth('A',one(R));f.auth('B',two());
  await f.catalogVisible(A);await f.catalogVisible(BS);
  f.stage().stageRef.current=f.stageEl;
  const start=evt(212,25);
  f.bar().onPointerDown(start,f.bar().tabs.find(x=>x.id==='tab-two'),'two');
  await sleep(HOLD_DELAY_MS+25);f.flushRaf();
  f.win.emit('pointermove',evt(845,300));f.flushRaf();
  f.win.emit('pointerup',evt(845,300));
  assert.deepEqual(f.paneIds(),[['tab-one',[A,BS]],['tab-two',[B,BS]]],'source Tab ID is never a pane UID; focused BS shared');
  assert.equal(f.stage().activeUid,BS);
  const committed=f.paneIds();
  f.bar().onPointerDown(start,f.bar().tabs.find(x=>x.id==='tab-two'),'two');
  await sleep(HOLD_DELAY_MS+25);
  f.win.emit('pointermove',evt(850,300));f.flushRaf();
  f.win.emit('pointerup',evt(450,280)); // 6 px inter-leaf gutter
  assert.deepEqual(f.paneIds(),committed,'last highlight cannot commit on final gutter');
});

test('G2 production card-to-strip remains r1 in the active Tab and never creates a new Tab (carried guard)', async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('two',leaf(B))])});
  f.auth('A',one(R));f.auth('B',one(R));
  const b=await f.catalogVisible(B);await f.catalogVisible(A);
  f.stage().stageRef.current=f.stageEl;
  f.side().onAgentPointerDown(evt(10,150),b);
  f.win.emit('pointermove',evt(214,25));f.flushRaf();
  f.win.emit('pointerup',evt(214,25));
  assert.deepEqual(f.paneIds(),[['tab-one',[B]],['tab-two',[B]]]);
  assert.equal(f.stage().activeTabId,'tab-one');
});

async function geometryFixture(t,layout=setup([tab('one',split(leaf(A),leaf(B),.5),A)])){
  const f=await fixture(t,{layout});
  const a=f.auth('A',one(R)),b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  const stage=mount(f.splitComponent,f.stage(),x=>{if(x.props['data-stage'])x.props.ref.current=f.stageEl;});
  let tree=stage.run(); const terminals=new Map();
  const children=()=>elements(tree,x=>x.type===f.TerminalPane);
  function projectTerminals(){
    const nodes=children(), live=new Set(nodes.map(node=>node.props.agent.key));
    for(const [key,{term}] of terminals)if(!live.has(key)){term.unmount();terminals.delete(key);}
    for(const node of nodes){
      const key=node.props.agent.key;
      if(!terminals.has(key)){
        const host=Object.assign(box(0,0,node.props.containerWidth,node.props.containerHeight),signals(),{closest:s=>s==='.terminal-stage'?f.stageEl:null});
        const term=mount(f.TerminalPane,node.props,el=>{if(el.type==='div')el.props.ref.current=host;});
        terminals.set(key,{term,host});
      }
      const {host,term}=terminals.get(key);
      host.clientWidth=node.props.containerWidth;host.clientHeight=node.props.containerHeight;
      term.run(node.props);
      f.measure(host);
    }
  }
  function render(){tree=stage.run(f.stage());projectTerminals();}
  const sep=()=>elements(tree,x=>x.props.role==='separator')[0]?.props;
  f.cleanup.push(()=>{for(const {term} of terminals.values())term.unmount();stage.unmount();});
  render();
  assert.deepEqual([a.of('subscribe').length,b.of('subscribe').length],[1,1], 'fixture starts already-subscribed desktop owners');
  const counts=()=>[a,b].map(s=>[s.of('subscribe').length,s.of('resize').length,s.of('unsubscribe').length]);
  return {f,sep,render,counts,children};
}

test('D1 production JSX/control boundary: held divider changes local projection, not measured-terminal control traffic', async t=>{
  const g=await geometryFixture(t);
  const original=g.counts(),root=g.f.dataOf().tabs[0].root;
  const start=parseFloat(g.sep().style.left);
  g.sep().onPointerDown(evt(start,180));g.render();
  g.sep().onPointerMove(evt(start+108,180));g.f.flushRaf();g.render();
  assert.notEqual(parseFloat(g.sep().style.left),start,'preview actually moved');
  assert.deepEqual(g.f.dataOf().tabs[0].root,root,'only local preview while held');
  assert.deepEqual(g.counts(),original,'fit callbacks while held must not emit substitute subscribe or resize');
  g.sep().onPointerUp(evt(start+108,180));g.render();
  assert.notEqual(g.f.dataOf().tabs[0].root.ratio,root.ratio);
  assert.deepEqual(g.counts(),original.map(([s,r,u])=>[s,r+1,u]),'one resize only for each genuinely changed subscribed grid');
});

test('D1 actual separator accessibility: logical-pixel extent, focusable, directional one-pixel commit; perpendicular no-op', async t=>{
  const g=await geometryFixture(t);
  const sep=g.sep();const start=parseFloat(sep.style.left);
  assert.equal(sep['aria-orientation'],'vertical');
  assert.ok(Number.isInteger(sep.tabIndex)&&sep.tabIndex>=0,'separator is keyboard-focusable');
  assert.equal(Number(sep['aria-valuenow']),start,'value is the first logical pixel extent, not a percentage');
  const before=g.counts();
  sep.onKeyDown(event({key:'ArrowUp'}));g.render();
  assert.equal(parseFloat(g.sep().style.left),start);
  assert.deepEqual(g.counts(),before);
  sep.onKeyDown(event({key:'ArrowRight'}));g.render();
  assert.equal(parseFloat(g.sep().style.left),start+1);
});

test('W1 real Agent-row callbacks: first click previews, click→click→double-click creates one regular resident after pins', async t=>{
  const f=await fixture(t,{layout:setup([tab('pin',leaf(AS),AS,true),tab('one',leaf(A))])});
  f.auth('A',two());f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  function agentProps(){
    const sidebar=mount(f.Sidebar,f.side()).run();
    const list=elements(sidebar,x=>x.type===f.AgentsList)[0];assert.ok(list);
    const rendered=mount(list.type,list.props).run();
    const ag=elements(rendered,x=>x.props.agent?.key===B)[0];assert.ok(ag);
    return elements(ag.type(ag.props),x=>x.props['data-agent-key']===B)[0].props;
  }
  agentProps().onClick(event({detail:1}));
  assert.deepEqual(f.paneIds(),[['tab-pin',[AS]],['tab-one',[A]]]);
  assert.equal(f.stage().previewUid,B);
  agentProps().onClick(event({detail:2}));
  agentProps().onDoubleClick?.(event({detail:2}));
  const tabs=f.dataOf().tabs;
  assert.equal(tabs.length,3);
  assert.deepEqual(tabs.map(x=>[x.pinned,w.getLeaves(x.root)]),[[true,[AS]],[false,[B]],[false,[A]]]);
  assert.equal(f.stage().previewUid,null);
});

test('G2 production header drop on other pin class cannot clamp into a reorder (legacy base red)', async t=>{
  const f=await fixture(t,{layout:setup([tab('pin',leaf(AS),AS,true),tab('one',leaf(A)),tab('two',leaf(B))])});
  f.auth('A',two());f.auth('B',one(R));await f.catalogVisible(B);
  f.stage().stageRef.current=f.stageEl;
  f.strip.querySelectorAll=()=>f.bar().tabs.map((x,i)=>Object.assign(box(i*150,0,145,48),{
    style:{},getAttribute:key=>key==='data-tab-uid'?x.id:key==='data-pinned'?String(x.pinned):null,
  }));
  const before=f.paneIds();
  f.bar().onPointerDown(evt(330,25),f.bar().tabs.find(x=>x.id==='tab-two'),'two');
  await sleep(HOLD_DELAY_MS+25);
  f.win.emit('pointermove',evt(40,25));f.flushRaf();
  f.win.emit('pointerup',evt(40,25));
  assert.deepEqual(f.paneIds(),before,'physical destination header is pinned, even if the old mathematics clamps within regulars');
});

test('W4 production stage prewarms first owner when hidden and one stream survives non-last and same-grid warm switches', async t=>{
  const layout=setup([tab('first',split(leaf(A),leaf(B),.30)),tab('later',leaf(A)),tab('one',leaf(B))]);
  const g=await geometryFixture(t,layout);
  const props=uid=>g.children().find(x=>x.props.agent.key===uid)?.props;
  const first=w.projectLayout(layout.tabs[0].root,{x:0,y:0,w:900,h:500}).panes[A];
  assert.equal(props(A).containerWidth,first.w,'background A must prewarm at first owner, not the later full-width owner');
  const old=g.counts();
  g.f.bar().onSelectTab('tab-later');g.render();
  assert.equal(props(A).containerWidth,900,'visible owner wins');
  const visible=g.counts();
  assert.deepEqual(visible.map(([s,,u])=>[s,u]),old.map(([s,,u])=>[s,u]),'normal geometry change does not recycle the terminal stream');
  g.f.bar().onSelectTab('tab-later');g.render();
  assert.deepEqual(g.counts(),visible,'same-grid warm switch emits no wire change');
  g.f.bar().onCloseTab('tab-first');g.render();
  assert.deepEqual(g.counts().map(([s,,u])=>[s,u]),visible.map(([s,,u])=>[s,u]),'removed non-last ownership cannot unsubscribe either UID');
  g.f.bar().onCloseTab('tab-later');g.render();
  assert.equal(g.counts()[0][2],old[0][2]+1,'final A owner releases exactly once');
  assert.equal(g.counts()[1][2],old[1][2],'B still owned and subscribed');
});

test('D1 real separator cancel rejects stale queued fit, performs no durable commit or terminal write', async t=>{
  const g=await geometryFixture(t);
  const original=g.counts(),root=g.f.dataOf().tabs[0].root;
  const x=parseFloat(g.sep().style.left);
  g.sep().onPointerDown(evt(x,180));g.render();
  g.sep().onPointerMove(evt(x+95,180));g.f.flushRaf();g.render();
  assert.notEqual(parseFloat(g.sep().style.left),x);
  g.f.win.emit('keydown',event({key:'Escape'}));g.render();
  g.sep().onPointerUp(evt(x+95,180));g.f.flushRaf();g.render();
  assert.equal(parseFloat(g.sep().style.left),x);
  assert.deepEqual(g.f.dataOf().tabs[0].root,root);
  assert.deepEqual(g.counts(),original,'canceled or delayed fit must not write even when geometry temporarily moved');
});