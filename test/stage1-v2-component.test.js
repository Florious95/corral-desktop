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

async function fixture(t,{platform='qa-web',layout,checked=['A','B'],data,wsl,fetchImpl,width=900}={}){
  loadComponentModules(t);
  const mem=data??storage(),win=Object.assign(signals(),{screen:{availWidth:1280,availHeight:780},outerWidth:900,outerHeight:600}),watched=new Map(),raf=new Map(),sockets=[],native=[];
  const managers=new Set();
  const connectAll=DeviceManager.prototype.connectAll;
  t.mock.method(DeviceManager.prototype,'connectAll',function(...args){managers.add(this);return connectAll.apply(this,args);});
  const cleanup=[];
  let lastRaf=0;
  const stageEl=Object.assign(box(0,60,width,500),signals());
  const strip=Object.assign(box(0,0,720,48),{querySelectorAll:()=>[]});
  const doc=Object.assign(signals(),{documentElement:{setAttribute(){},getAttribute(){return null;},style:{}},activeElement:null,querySelector:s=>s==='.tb-tabbar'?strip:null});
  const WebSocket=class extends MemoryWire {constructor(url){super(url);sockets.push(this);}};
  const ResizeObserver=class{
    constructor(cb){this.cb=cb;this.owned=new Set();}
    observe(target){this.owned.add(target);if(!watched.has(target))watched.set(target,new Set());watched.get(target).add(this.cb);}
    disconnect(){for(const target of this.owned)watched.get(target)?.delete(this.cb);}
  };
  const restore=override({window:win,document:doc,WebSocket,ResizeObserver,localStorage:mem,
    ...(fetchImpl?{fetch:fetchImpl}:{}),
    requestAnimationFrame:fn=>{raf.set(++lastRaf,fn);return lastRaf;},cancelAnimationFrame:id=>raf.delete(id)});
  setNativeEngineForTests({platform,wsl:{checkEnvironment:async()=>{native.push('checkEnvironment');return {wsl_installed:false,ubuntu_installed:false};},...wsl}});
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
  function toggle(id,checked){
    if(!lookup(DevicesPopover))side().onToggleDevices();
    lookup(DevicesPopover).onToggle(id,checked);
    app.run();
  }
  return {win,doc,native,mem,lookup,side,stage,bar,terminal,dataOf,paneIds,wire,auth,catalogVisible,stageEl,strip,cleanup,
    toggle,manager:()=>[...managers][0],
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

async function geometryFixture(t,layout=setup([tab('one',split(leaf(A),leaf(B),.5),A)]), options={}){
  const f=await fixture(t,{layout,width:options.width});
  const a=f.auth('A',one(R)),b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  const terminals=new Map();
  const updateSize=(host,props)=>{host.clientWidth=props.containerWidth;host.clientHeight=props.containerHeight;};
  const stage=mount(f.splitComponent,f.stage(),x=>{if(x.props['data-stage'])x.props.ref.current=f.stageEl;}, tree=>{
    // In a commit the viewport is laid out before layout effects signal the divider phase.
    if(options.exactGrid)for(const node of elements(tree,x=>x.type===f.TerminalPane)){
      const resident=terminals.get(node.props.agent.key);
      if(resident)updateSize(resident.host,node.props);
    }
  });
  let tree=stage.run();
  const children=()=>elements(tree,x=>x.type===f.TerminalPane);
  function projectTerminals(){
    const nodes=children(), live=new Set(nodes.map(node=>node.props.agent.key));
    for(const [key,{term}] of terminals)if(!live.has(key)){term.unmount();terminals.delete(key);}
    for(const node of nodes){
      const key=node.props.agent.key;
      if(!terminals.has(key)){
        const painted=[];
        const host=Object.assign(box(0,0,node.props.containerWidth,node.props.containerHeight),signals(),{
          closest:s=>s==='.terminal-stage'?f.stageEl:null,exactGrid:options.exactGrid,
          realBuffer:options.realBuffer,isConnected:true,
          paint:(kind,bytes)=>painted.push([kind,new TextDecoder().decode(bytes)]),painted,
        });
        const term=mount(f.TerminalPane,node.props,el=>{if(el.type==='div')el.props.ref.current=host;});
        terminals.set(key,{term,host});
      }
      const {host,term}=terminals.get(key);
      updateSize(host,node.props);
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
  return {f,sep,render,counts,children,host:key=>terminals.get(key).host,a,b};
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

// Second blind batch: deterministic interleavings on installed-code callbacks only.
const singleA=()=>setup([tab('one',leaf(A))]);
const dualAB=()=>setup([tab('one',split(leaf(A),leaf(B)),A)]);
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const microtasks=()=>new Promise(r=>setImmediate(r));
async function pairAB(f){
  const a=f.auth('A',one(R)),b=f.auth('B',one(R));
  await f.catalogVisible(A);await f.catalogVisible(B);
  return [a,b];
}

test('V2R 1a/H2: accepted removal invalidates A text before debounced React projection', async t=>{
  const f=await fixture(t,{layout:dualAB()}); const [a,b]=await pairAB(f);
  const beforeRender=f.side();const oldResponder=f.terminal(A);
  assert.ok(beforeRender.agents.some(x=>x.key===A));
  a.delta({remove:[R]});
  assert.equal(f.manager().agent(A),undefined,'actual accepted catalog already removed A');
  // Same turn: do not run React or advance the 100 ms model debounce.
  oldResponder.onText?.('expired-before-model-flush');
  assert.deepEqual([a.of('input').map(x=>x.text),b.of('input')],[[],[]], 'neither the stale A socket nor equal-ref B can receive the text');
});

test('V2R 1a/K1: accepted removal invalidates the open create dialog anchor before model flush', async t=>{
  const f=await fixture(t,{layout:dualAB()}); const [a,b]=await pairAB(f);
  f.side().onNewAgent(uid('A',CWD));
  const form=f.lookup(f.NewAgentDialog);
  assert.equal(form.open,true,'creation dialog really anchored on live A');
  a.delta({remove:[R]});
  assert.equal(f.manager().agent(A),undefined,'this is a catalog removal, not just a filter');
  form.onCreate({provider:'pi',name:'stale-anchor',bypass:false});
  assert.deepEqual([a.of('create_agent').map(x=>x.anchor_ref),b.of('create_agent')],[[],[]], 'submission must revalidate exact A against the accepted catalog');
});

test('V2R 1b/H2: late positive ACK after A is absent cannot release a waiting bare Enter', async t=>{
  const f=await fixture(t,{layout:dualAB()}); const [a,b]=await pairAB(f);
  const pane=f.terminal(A);pane.onText('before-removal');
  const [sent]=a.of('input'); assert.equal(sent?.text,'before-removal');
  const pending=pane.onEnter();
  assert.equal(a.of('input').length,1,'bare Enter is truly held by the ACK gate');
  a.delta({remove:[R]});
  await until(()=>!f.side().spaces.some(x=>x.key===uid('A',CWD)),'App model has removed A while socket stays ready');
  a.receive('input_ack',{req_id:sent.req_id,ok:true});
  await pending;
  assert.deepEqual(a.of('input'),[sent],'a matching ACK is not permission to send to the removed ref');
  assert.deepEqual(b.of('input'),[]);
});

test('V2R 1c/H1/H2: deferred image conversion and queued text cannot cross A link retirement/recheck', async t=>{
  const converted=deferred(), entered=deferred(), uploads=[];
  const f=await fixture(t,{layout:dualAB(),fetchImpl:async url=>{
    uploads.push(new URL(url).hostname);
    return {ok:true,json:async()=>({path:'/qa/private.png'})};
  }});
  const [a,b]=await pairAB(f);
  const bFrames=[];const off=f.terminal(B).client.onBinary(x=>bFrames.push(new TextDecoder().decode(x.data)));
  f.cleanup.push(off);
  const pane=f.terminal(A);
  const image=pane.onPaste({clipboardData:{files:[{name:'held.png',type:'image/png',arrayBuffer(){entered.resolve();return converted.promise;}}]}});
  await entered.promise; // actual conversion is already underway while A is live
  const queued=pane.onPaste({clipboardData:{getData:()=> 'queued-on-retired-link'}});
  assert.deepEqual(a.of('input'),[],'plain text is queued behind image');
  f.toggle('A',false);assert.equal(a.readyState,MemoryWire.CLOSED);
  b.binary(R,'B while A is deselected');
  f.toggle('A',true);
  const next=f.auth('A',one(R));assert.notEqual(next,a,'fresh authenticated A link, exact same raw ref');
  await f.catalogVisible(A);
  converted.resolve(new Uint8Array([0x89,0x50,0x4e,0x47]).buffer);
  await Promise.all([image,queued]);
  assert.deepEqual({uploads,newText:next.of('input').map(x=>x.text),attach:next.of('attach_preview'),unrelated:b.of('input'),bFrames},
    {uploads:[],newText:[],attach:[],unrelated:[],bFrames:['B while A is deselected']},'neither old upload nor old queued text belongs to the new connection');
  f.terminal(A).onText('new generation consent');
  assert.equal(next.of('input').at(-1)?.text,'new generation consent');
});

test('V2R 1d/H2: missing terminal rejects mouse-focus even when its host is still connected', async t=>{
  const f=await fixture(t,{layout:dualAB()}); const [a]=await pairAB(f);
  a.delta({remove:[R]});
  await until(()=>!f.side().spaces.some(x=>x.key===uid('A',CWD)),'A missing from the accepted model');
  const dead=f.terminal(A);
  assert.equal(dead.focused,false);
  const termHost=Object.assign(box(0,0,400,300),signals(),{closest:()=>null});
  const pane=mount(f.TerminalPane,dead,e=>{if(e.type==='div')e.props.ref.current=termHost;});
  f.cleanup.push(()=>pane.unmount());
  const node=elements(pane.run(),x=>x.props.className==='terminalpane')[0];
  const before=termHost.focusCalls??0;
  node.props.onMouseDown(evt(100,100));
  assert.equal(termHost.focusCalls??0,before,'missing placeholder is never a keyboard responder');
});

test('V2R 2a/H1: unchecking Local cancels each remaining WSL heal step after in-flight environment check', async t=>{
  const checked=deferred(),calls=[];
  const f=await fixture(t,{platform:'windows',checked:['local'],layout:singleA(),wsl:{
    checkEnvironment(){calls.push('check');return checked.promise;},
    async installService(){calls.push('install');},async startService(){calls.push('start');},
    async readServiceToken(){calls.push('read-token');return 'synthetic-test-credential';},
  }});
  assert.deepEqual(calls,['check']);
  f.toggle('local',false);
  checked.resolve({wsl_installed:true,ubuntu_installed:true,service_installed:false});
  await microtasks();f.run();
  assert.deepEqual(calls,['check'],'an earlier selection cannot authorize later install, start or token read');
  assert.equal(f.lookup(f.WslBootstrapCard),undefined,'no fake outage overlay for unchecked local');
});

test('V2R 2b/H3: directory tracking cannot reselect a Space on mere catalog reappearance after reset', async t=>{
  const data=storage();data.setItem('directoryTracking','true');
  const f=await fixture(t,{layout:dualAB(),data});
  const a=f.auth('A',one(R));f.auth('B',one(R));await f.catalogVisible(A);
  assert.ok(f.manager().agent(B),'B is live even while tracking projects only A’s Space');
  const key=uid('A',CWD);
  f.side().onSelect(key);assert.equal(f.side().selected,key);
  const activeId=f.bar().activeTabId;
  a.delta({remove:[R]});
  await until(()=>f.side().selected==='all','vanished selected Space resets to All');
  assert.equal(JSON.parse(data.getItem('corral.selected')),'all');
  a.delta({add:rows([R])});
  await f.catalogVisible(A);
  assert.deepEqual([f.side().selected,JSON.parse(data.getItem('corral.selected')),f.bar().activeTabId,f.stage().activeUid],
    ['all','all',activeId,A], 'no user navigation; restored live A is not a new directory-follow action');
});

test('V2R 2c/W2: next accepted nonempty catalog on the same link fills implicit blank after last-Tab close', async t=>{
  const f=await fixture(t,{layout:singleA()});
  const a=f.auth('A',one(R));await f.catalogVisible(A);
  f.bar().onCloseTab(f.bar().activeTabId);
  const blank=f.dataOf().tabs[0];
  assert.ok(blank.isImplicitBlank&&blank.root===null,'first catalog already consumed and close left implicit blank');
  const lists=a.of('list').length;
  a.delta({seq:a.seq+2}); // skipped sequence asks on the same authenticated socket, no fake reconnect
  assert.ok(a.of('list').length>lists);
  a.full([catalog(rows([S],OTHER),OTHER),catalog(rows([R]))]);
  await f.catalogVisible(AS);
  assert.equal(a.of('auth').length,1);
  assert.deepEqual(f.paneIds(),[[blank.id,[AS]]],'wire-first A session fills the same newly implicit tab durably');
  assert.equal(f.stage().previewUid,null);
});

test('V2R 2d/W3: local close menu is enabled for single-leaf preview and returns to durable pane', async t=>{
  const f=await fixture(t,{layout:singleA()}); const [a,b]=await pairAB(f);
  f.side().onOpenAgent(B);
  assert.equal(f.stage().previewUid,B);
  f.stage().onPaneMenu(evt(220,150),B);
  const item=f.lookup(f.ContextMenu).items.find(x=>x.key==='close-pane');
  assert.ok(item,'existing pane close action exists');
  assert.notEqual(item.disabled,true,'single ephemeral leaf can be closed, unlike last durable pane');
  item.onClick();
  assert.equal(f.stage().previewUid,null);
  assert.deepEqual(f.paneIds(),[['tab-one',[A]]]);
  assert.deepEqual([a.of('close_session'),b.of('close_session')],[[],[]]);
});

function moveDivider(g,pixels,{release=true}={}){
  const start=parseFloat(g.sep().style.left);
  g.sep().onPointerDown(evt(start,180));g.render();
  g.sep().onPointerMove(evt(start+pixels,180));g.f.flushRaf();g.render();
  assert.equal(parseFloat(g.sep().style.left),start+pixels,'local preview really moved');
  if(release){g.sep().onPointerUp(evt(start+pixels,180));g.render();}
  return start;
}

test('V2R 3a/D1: genuine resize paints fresh snapshot before continuing deltas; stale-size bytes are never painted (guard)',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,width:916});
  g.a.snapshot(R,'original-size');g.a.binary(R,'original-ordered');
  assert.deepEqual(g.host(A).painted,[['snapshot','original-size'],['delta','original-ordered']]);
  moveDivider(g,80);
  assert.equal(g.a.of('resize').length,1);
  assert.equal(g.a.of('subscribe').length,1,'real positive resize does not cycle subscribe');
  g.a.binary(R,'stale-size-in-flight');
  assert.deepEqual(g.host(A).painted,[['snapshot','original-size'],['delta','original-ordered']]);
  g.a.snapshot(R,'size-verified-reflow');g.a.binary(R,'new-ordered');
  assert.deepEqual(g.host(A).painted,[['snapshot','original-size'],['delta','original-ordered'],['snapshot','size-verified-reflow'],['delta','new-ordered']]);
});

test('V2R 3a/D1/W4: Go same-size no-snapshot resize cannot strand a live terminal waiting forever',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,width:916});
  const {rows:height,cols:oldWidth}=g.a.of('subscribe')[0];
  assert.equal(oldWidth,56);
  // Another desktop already settled the PTY to the final width. The authenticated
  // catalog reports that physical size, not a synthetic resize result or snapshot.
  const serverWidth=66;
  t.mock.timers.enable({apis:['setTimeout']});
  g.a.snapshot(R,'before-peer-resize');
  g.a.delta({change:[{ref:R,rows:height,cols:serverWidth}]});
  assert.equal(g.f.manager().agent(A)?.cols,serverWidth);
  t.mock.timers.tick(110);g.render();
  moveDivider(g,80);
  assert.deepEqual(g.a.of('resize').map(({rows,cols})=>[rows,cols]),[[height,serverWidth]],'client requests one grid, but actual host is already there');
  const paint=g.host(A).painted;
  let lists=g.a.of('list').length,subs=g.a.of('subscribe').length;
  for(let i=0;i<30&&!paint.some(([kind,s])=>kind==='delta'&&s.startsWith('fresh-no-op-'));i++){
    g.a.binary(R,`fresh-no-op-${i}`); // Go returns normally and continues deltas; no resize SNAPSHOT.
    t.mock.timers.tick(100);await Promise.resolve();g.render();
    const asks=g.a.of('list').length;
    if(asks>lists){g.a.full([catalog([{...rows([R])[0],rows:height,cols:serverWidth}])]);lists=asks;}
    const resubs=g.a.of('subscribe').length;
    if(resubs>subs){
      // Existing explicit mirror recovery may obtain a snapshot for its own subscribe;
      // never invent a SNAPSHOT as the response to the no-op resize itself.
      assert.equal(resubs,2,'at most one exceptional reacquire, not subscribe churn');
      assert.equal(g.a.of('subscribe').at(-1).cols,serverWidth);
      g.a.snapshot(R,'explicit-recovery-snapshot');subs=resubs;
    }
  }
  assert.ok(paint.some(([kind,s])=>kind==='delta'&&s.startsWith('fresh-no-op-')),
    `fresh delta stream stranded after an unacknowledged, no-snapshot no-op; painted=${JSON.stringify(paint)}`);
  assert.equal(g.a.of('resize').length,1);
});

test('V2R 3a/D1: a queued fit firing while held/cancelled cannot discard any committed-grid deltas',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,width:916});
  g.a.snapshot(R,'A committed');g.b.snapshot(R,'B committed');
  const aView=g.host(A),q=[];
  aView.deferFit=fn=>q.push(fn);
  // RO can queue a fit before a divider gesture starts; its later result is not an
  // authorization to change the committed receive grid while holding that grip.
  aView.clientWidth+=4;g.f.measure(aView);
  assert.equal(q.length,1,'a real observer path queued the delayed fit');
  const before=g.counts();
  const start=moveDivider(g,80,{release:false});
  q.shift()();
  g.a.binary(R,'held A delta');g.b.binary(R,'unaffected B delta');
  g.f.win.emit('keydown',event({key:'Escape'}));g.render();
  for(const fit of q.splice(0))fit();
  g.a.binary(R,'after cancel A delta');
  assert.equal(parseFloat(g.sep().style.left),start);
  assert.deepEqual(g.counts(),before,'neither held preview nor Escape produced wire geometry');
  assert.deepEqual(g.host(B).painted,[['snapshot','B committed'],['delta','unaffected B delta']]);
  assert.deepEqual(aView.painted,[['snapshot','A committed'],['delta','held A delta'],['delta','after cancel A delta']],
    'cancel restores geometry but is not allowed to lose bytes during the discarded preview');
});

test('V2R 3b/D1: 455→456 logical px keyboard commit crosses 56→57 cols and sends only A resize',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,width:916});
  const [left,right]=[g.a.of('subscribe')[0],g.b.of('subscribe')[0]];
  assert.deepEqual([parseFloat(g.sep().style.left),left.cols,right.cols],[455,56,56]);
  g.sep().onKeyDown(event({key:'ArrowRight'}));g.render();
  assert.equal(parseFloat(g.sep().style.left),456,'the keyboard adapter committed one logical pixel');
  assert.deepEqual(g.a.of('resize').map(({ref,rows,cols})=>[ref,rows,cols]),[[R,left.rows,57]],'quantized grid change cannot be suppressed by two-pixel debounce');
  assert.deepEqual(g.b.of('resize'),[],'455→454 is still 56 columns');
  assert.deepEqual(g.counts(),[[1,1,0],[1,0,0]]);
});

test('V2R 4a/G2: release seven pixels below real strip and above stage cannot commit r1',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('source',leaf(B))])});
  await pairAB(f);
  f.stage().stageRef.current=f.stageEl;
  const before=f.paneIds(),edge=f.strip.getBoundingClientRect().height+7;
  assert.ok(edge<f.stageEl.getBoundingClientRect().top,'actual release is in the dead zone');
  f.side().onAgentPointerDown(evt(8,150),f.side().agents.find(x=>x.key===B));
  f.win.emit('pointermove',evt(214,25));f.flushRaf();
  assert.equal(f.bar().draggingUid,B,'r1 card was lifted and last pointer was on strip');
  f.win.emit('pointerup',evt(214,edge));
  assert.deepEqual(f.paneIds(),before,'final physical strip bounds, not an enlarged historical hit or a prior highlight');
  assert.equal(f.stage().activeUid,A);
});

test('V2R 4b/G1: valid stage drop over preview B adds the source beside durable A and clears preview',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('source',leaf(AS))])});
  f.auth('A',two());f.auth('B',one(R));await f.catalogVisible(AS);await f.catalogVisible(B);
  f.side().onOpenAgent(B);
  assert.equal(f.stage().previewUid,B);
  assert.deepEqual(f.paneIds(),[['tab-one',[A]],['tab-source',[AS]]]);
  f.stage().stageRef.current=f.stageEl;
  f.side().onAgentPointerDown(evt(8,150),f.side().agents.find(x=>x.key===AS));
  f.win.emit('pointermove',evt(845,300));f.flushRaf();
  assert.equal(f.bar().draggingUid,AS);
  f.win.emit('pointerup',evt(845,300));
  assert.deepEqual(f.paneIds(),[['tab-one',[A,AS]],['tab-source',[AS]]],'actual edge drop uses durable A as its anchor, not the dismissed preview B');
  assert.equal(f.stage().activeUid,AS);
  assert.equal(f.stage().previewUid,null);
});

// Third independent batch. Only requirements, no guesses about an eventual fix.
test('V2R3 1/D1: same-size/no-snapshot resize retains UNIQUE arriving inside the reflow wait',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,width:916});
  const first=g.a.of('subscribe')[0];
  g.a.delta({change:[{ref:R,cols:first.cols,rows:first.rows}]});
  assert.equal(g.f.manager().agent(A).cols,56,'catalog starts at old width');
  g.a.snapshot(R,'committed-old-view');
  assert.deepEqual(g.host(A).painted,[['snapshot','committed-old-view']]);
  t.mock.timers.enable({apis:['setTimeout']});
  const physical={rows:first.rows,cols:66}; // independent desktop has already resized, catalog has NOT refreshed
  moveDivider(g,80);
  assert.deepEqual(g.a.of('resize'),[{ref:R,...physical}], 'requested size already equals the physical PTY; Go emits no snapshot');
  assert.equal(g.f.manager().agent(A).cols,56,'accepted catalog is deliberately still old');
  assert.deepEqual(g.counts()[0],[1,1,0]);
  t.mock.timers.tick(100);g.a.binary(R,'UNIQUE'); // sole copy: can paint later, but cannot discard it
  t.mock.timers.tick(1000);await Promise.resolve(); // 1100ms permits Core’s 800ms server wait and overhead
  g.a.binary(R,'AFTER-1100MS');
  await Promise.resolve();g.render();
  assert.deepEqual(g.counts()[0],[1,1,0], 'no replacement subscription or repeated resize');
  const painted=g.host(A).painted.filter(([kind])=>kind==='delta').map(([,data])=>data).join('');
  assert.equal(painted,'UNIQUEAFTER-1100MS','continued live output must include the pre-deadline delta in order, once');
});

test('V2R3 2/D1: delayed fit while held and Escape leave the real xterm STATIC-LINE at 56 cols',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,realBuffer:true,width:916});
  const host=g.host(A),view=host.view;
  const line=()=>view.term.buffer.active.getLine(0)?.translateToString(true);
  assert.deepEqual([host.clientWidth,view.term.cols,g.a.of('subscribe')[0].cols],[455,56,56]);
  g.a.snapshot(R,'STATIC-LINE');
  await until(()=>line()==='STATIC-LINE','real xterm parser populated line 0');
  const before=g.counts();
  t.mock.timers.enable({apis:['setTimeout']});
  host.clientWidth=459;g.f.measure(host); // production ResizeObserver schedules TerminalView's own 120ms fit
  assert.equal(view.term.cols,56,'not resized synchronously');
  g.sep().onPointerDown(evt(455,180));g.render();
  g.sep().onPointerMove(evt(459,180));g.f.flushRaf();g.render();
  assert.equal(parseFloat(g.sep().style.left),459,'held visual preview moved');
  t.mock.timers.tick(119);
  assert.equal(line(),'STATIC-LINE','setup still has actual parsed bytes before the fit timer');
  t.mock.timers.tick(1);
  g.f.win.emit('keydown',event({key:'Escape'}));g.render();
  t.mock.timers.tick(120);g.render();
  assert.deepEqual([parseFloat(g.sep().style.left),view.term.cols],[455,56]);
  assert.deepEqual(g.counts(),before,'held and cancelled layout cannot generate any geometry writes');
  assert.equal(line(),'STATIC-LINE','cancelling cannot reset the real installed xterm buffer');
});

test('V2R3 3/H1/H2: pending ESC and raw X10 bytes cannot flush across an authenticated ref-reusing link',async t=>{
  const f=await fixture(t,{layout:dualAB()});
  let [current,b]=await pairAB(f);
  const host=Object.assign(box(0,0,400,300),signals(),{closest:()=>null});
  const terminal=mount(f.TerminalPane,f.terminal(A),e=>{if(e.type==='div')e.props.ref.current=host;});
  f.cleanup.push(()=>terminal.unmount());terminal.run();
  t.mock.timers.enable({apis:['setTimeout']});
  const leaks={};
  for(const [key,channel,payload] of [['escape','onData','\x1b'],['bytes','onBinary','\x1b[M ']]){
    const oldEpoch=f.manager().liveEpoch(A);assert.notEqual(oldEpoch,null);
    const oldInputs=current.of('input').length;
    host.view.opts[channel](payload);
    assert.equal(current.of('input').length,oldInputs,'the production input pump must genuinely defer this sequence');
    f.toggle('A',false);terminal.run(f.terminal(A));
    f.toggle('A',true);
    const previous=current;current=f.auth('A',one(R));
    const epoch=f.manager().liveEpoch(A);assert.notEqual(epoch,null);assert.notEqual(epoch,oldEpoch);assert.notEqual(current,previous);
    terminal.run(f.terminal(A));
    t.mock.timers.tick(100);await Promise.resolve();
    leaks[key]=current.of('input').map(({req_id,...p})=>p);
  }
  assert.deepEqual(b.of('input'),[],'B’s equal wire ref is never an input fallback');
  const before=current.of('input').length;
  host.view.opts.onData('\r');await microtasks();
  assert.deepEqual(current.of('input').slice(before).map(({req_id,...p})=>p),[{ref:R}],'fresh Enter remains canonical with no keys, bytes or attachment');
  assert.deepEqual(leaks,{escape:[],bytes:[]},'both timer flush paths must retire their old input, not target the new A socket');
});

test('V2R3 4/H2/W3/G2: accepted removal fences stale focus, menu add and strip release before React flush',async t=>{
  const f=await fixture(t,{layout:setup([tab('one',leaf(A)),tab('two',leaf(B))])});
  const [a,b]=await pairAB(f);
  const before=f.paneIds();
  f.stage().stageRef.current=f.stageEl;
  const h=Object.assign(box(0,0,400,300),signals(),{closest:()=>null});
  const terminal=mount(f.TerminalPane,f.terminal(A),e=>{if(e.type==='div')e.props.ref.current=h;});
  f.cleanup.push(()=>terminal.unmount());
  const node=elements(terminal.run(),x=>x.props.className==='terminalpane')[0];
  const initialFocus=h.focusCalls??0;
  a.delta({remove:[R]});assert.equal(f.manager().liveEpoch(A),null);
  const click=evt(110,200);
  node.props.onMouseDownCapture?.(click);
  node.props.onMouseDown?.(click);
  const focus={prevented:!!click.defaultPrevented,newFocus:(h.focusCalls??0)-initialFocus};
  a.delta({add:rows([R])});await f.catalogVisible(A);

  f.side().onAgentMenu(evt(220,150),B);
  const item=f.lookup(f.ContextMenu).items.find(x=>x.key==='add-to-tab'||x.label==='添加到当前标签页');
  assert.ok(item&&!item.disabled,'B live when its add menu opens');
  b.delta({remove:[R]});assert.equal(f.manager().liveEpoch(B),null);
  item.onClick();
  const add=f.paneIds();
  if(add[0][1].includes(B)){f.stage().onClosePane(B);assert.deepEqual(f.paneIds(),before);}
  b.delta({add:rows([R])});const agent=await f.catalogVisible(B);

  f.side().onAgentPointerDown(evt(8,150),agent);
  f.win.emit('pointermove',evt(214,25));f.flushRaf();
  assert.equal(f.bar().draggingUid,B,'B actually lifted over the strip while live');
  b.delta({remove:[R]});assert.equal(f.manager().liveEpoch(B),null);
  f.win.emit('pointerup',evt(214,25));
  const drop=f.paneIds();
  assert.deepEqual({focus,add,drop},{focus:{prevented:false,newFocus:0},add:before,drop:before},
    'all three actual actions run after the accepted removal, before the model projection catches up');
});

test('V2R3 5/K1: accepted same-ref directory move invalidates the originally selected New Agent Space',async t=>{
  const f=await fixture(t,{layout:dualAB()});const [a,b]=await pairAB(f);
  f.side().onSelect(uid('A',CWD));
  f.side().onNewAgent(uid('A',CWD));
  const form=f.lookup(f.NewAgentDialog);assert.equal(form.open,true);
  const epoch=f.manager().liveEpoch(A);assert.notEqual(epoch,null);
  const before=a.of('list').length;
  a.delta({seq:a.seq+2});assert.ok(a.of('list').length>before,'actual request for fresh full catalog');
  a.full([catalog(rows([R],OTHER),OTHER)]);
  assert.equal(f.manager().liveEpoch(A),epoch,'same live ref and generation, not a reconnect/removal test');
  assert.equal(f.manager().agent(A).cwd,OTHER,'authoritative accepted catalog moved the same ref');
  form.onCreate({provider:'pi',name:'stale-directory',bypass:false}); // deliberately before React debounce
  assert.deepEqual([a.of('create_agent'),b.of('create_agent')],[[],[]],
    'accepted Space identity must be revalidated at submission; never create in stale /qa/cwd or retarget');
});

test('V2R4 a/H2: fresh X10 onBinary works with no onData in either epoch, but old held bytes never replay',async t=>{
  const f=await fixture(t,{layout:dualAB()});const [a,b]=await pairAB(f);
  const host=Object.assign(box(0,0,400,300),signals(),{closest:()=>null});
  const pane=mount(f.TerminalPane,f.terminal(A),e=>{if(e.type==='div')e.props.ref.current=host;});
  f.cleanup.push(()=>pane.unmount());pane.run();
  t.mock.timers.enable({apis:['setTimeout']});
  const old=f.manager().liveEpoch(A);assert.notEqual(old,null);
  const raw='\x1b[M !!', expected={ref:R,bytes:Buffer.from(raw,'latin1').toString('base64')}; // valid left-press X10
  const payloads=s=>s.of('input').map(({req_id,...payload})=>payload);
  host.view.opts.onBinary(raw); // real TerminalPane callback → NativeInputPump; no preceding onData at all
  const first=payloads(a);
  host.view.opts.onBinary('\x1b[M '); // genuinely held until the incomplete-input timer
  assert.deepEqual(payloads(a),first,'only complete raw input can reach the wire immediately');
  f.toggle('A',false);pane.run(f.terminal(A));f.toggle('A',true);
  const next=f.auth('A',one(R));assert.notEqual(next,a);
  const epoch=f.manager().liveEpoch(A);assert.notEqual(epoch,null);assert.notEqual(epoch,old);
  pane.run(f.terminal(A));t.mock.timers.tick(100);await Promise.resolve();
  assert.deepEqual(payloads(next),[],'with no earlier onData, pre-uncheck bytes are still from the retired epoch');
  host.view.opts.onBinary(raw);
  assert.deepEqual(payloads(b),[]);
  assert.deepEqual({first,after:payloads(next)},{first:[expected],after:[expected]},
    'a fresh raw press must reach each live socket immediately, with no Enter/text primer');
});

test('V2R4 b/H2: real installed xterm target cannot focus a missing A through the capture→target→bubble path',async t=>{
  const f=await fixture(t,{layout:dualAB()});const [a]=await pairAB(f);
  const calls=[];let phase='mount';
  const h=Object.assign(box(0,0,455,500),signals(),{
    closest:()=>null,isConnected:true,realBuffer:true,bindRealMouse:true,noteTextareaFocus:()=>calls.push(phase),
  });
  const mounted=mount(f.TerminalPane,f.terminal(A),e=>{if(e.type==='div')e.props.ref.current=h;});
  f.cleanup.push(()=>mounted.unmount());
  const pane=elements(mounted.run(),x=>x.props.className==='terminalpane')[0];
  assert.ok(h.xtermTarget,'installed xterm bound its own target listener');
  function press(){
    calls.length=0;
    let stopped=false;
    const e=evt(70,155);e.type='mousedown';e.stopPropagation=()=>{stopped=true;};
    phase='capture';pane.props.onMouseDownCapture?.(e);
    if(!stopped)h.emit('mousedown',e,true); // ancestor DOM capture registered by TerminalPane
    if(!stopped){phase='target';h.xtermTarget.emit('mousedown',e);}
    if(!stopped){phase='bubble';h.emit('mousedown',e,false);}
    if(!stopped)pane.props.onMouseDown?.(e);
    return [...calls];
  }
  assert.deepEqual(press().filter(p=>p==='target'),['target'],'live positive control focuses once from xterm’s installed target');
  a.delta({remove:[R]});assert.equal(f.manager().liveEpoch(A),null);
  assert.deepEqual(press(),[],'after catalog removal but before React rerender, no phase may invoke textarea.focus');
});

const terminalLine=(host,row)=>host.view.term.buffer.active.getLine(row)?.translateToString(true);
function flushXterm(g,t){g.f.flushRaf();t.mock.timers.tick(1);}

test('V2R4 c/D1/W4: real xterm keeps untouched STATIC-LINE on a silent 56→66 resize and paints UNIQUE on row 3',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,realBuffer:true,width:916});
  const host=g.host(A), old=g.a.of('subscribe')[0], target={rows:old.rows,cols:66};
  assert.equal(host.view.term.cols,56);
  g.a.delta({change:[{ref:R,rows:old.rows,cols:56}]});
  assert.equal(g.f.manager().agent(A).cols,56,'catalog is old; remote PTY is already at target');
  g.a.snapshot(R,'\x1b[1;1HSTATIC-LINE');
  await until(()=>terminalLine(host,0)==='STATIC-LINE','installed xterm displays untouched row 1 before release');
  t.mock.timers.enable({apis:['setTimeout']});
  moveDivider(g,80);
  assert.deepEqual(g.a.of('resize'),[{ref:R,...target}]);
  t.mock.timers.tick(100);g.a.binary(R,'\x1b[3;1HUNIQUE'); // no resize snapshot; this cursor-addressed delta never rewrites row 1
  t.mock.timers.tick(1000);flushXterm(g,t);
  assert.deepEqual(g.counts()[0],[1,1,0]);
  assert.deepEqual([host.view.term.cols,terminalLine(host,0),terminalLine(host,2)],
    [66,'STATIC-LINE','UNIQUE'],'a silent same-size server operation is not permission to wipe unmodified xterm rows');
});

test('V2R4 c/D1/W4: genuine 650ms reflow does not paint OLD-SIZE-ONLY before the verified snapshot',async t=>{
  const g=await geometryFixture(t,dualAB(),{exactGrid:true,realBuffer:true,width:916});
  const host=g.host(A);
  g.a.snapshot(R,'BASELINE');
  await until(()=>terminalLine(host,0)==='BASELINE','real installed xterm original snapshot');
  t.mock.timers.enable({apis:['setTimeout']});
  moveDivider(g,80);assert.deepEqual(g.counts()[0],[1,1,0]);
  t.mock.timers.tick(100);g.a.binary(R,'\x1b[4;1HOLD-SIZE-ONLY'); // bytes already in flight at the old grid
  t.mock.timers.tick(450);flushXterm(g,t); // t=551, beyond old 500ms, but BEFORE actual reflow proof
  const beforeSnapshot=terminalLine(host,3);
  t.mock.timers.tick(99); // t=650, an allowed Go reflow completion
  let parsed=false;
  const observer=host.view.term.onWriteParsed(()=>{
    parsed=terminalLine(host,0)==='VERIFIED-66-COLS'&&terminalLine(host,2)==='FRESH-DELTA';
  });
  try{
    g.a.snapshot(R,'VERIFIED-66-COLS');
    g.a.binary(R,'\x1b[3;1HFRESH-DELTA');
    // The stale-delta observation and receipt times are fixed above. Drain xterm's
    // actual parser after delivery: a canceled fake grace timer may delay its next turn.
    for(let i=0;i<3&&!parsed;i++){t.mock.timers.tick(1000);flushXterm(g,t);await microtasks();}
  }finally{observer.dispose();}
  assert.ok(parsed,'xterm completed parsing the verified snapshot and fresh delta');
  assert.deepEqual([host.view.term.cols,terminalLine(host,0),terminalLine(host,2)],[66,'VERIFIED-66-COLS','FRESH-DELTA']);
  assert.deepEqual(g.counts()[0],[1,1,0]);
  assert.ok(!beforeSnapshot?.includes('OLD-SIZE-ONLY'),'no 500ms silence heuristic may paint the known old-width delta before a genuine late snapshot');
});