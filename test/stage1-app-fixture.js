// Shared harness: the production App on a fake React host with in-memory wires.
// No browser, DOM renderer, OS input, installed app or remote endpoint.
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import { setNativeEngineForTests,resetNativeEngineForTests } from '../src/core/nativeCapabilities.js';
import { DeviceManager } from '../src/core/devices.js';
import { KEYS } from '../src/core/store.js';
import { Fragment,Portal,loadComponentModules,mount,signals,elements,find,drawn,override,event } from './stage1-v2-component-fixture.js';
import { MemoryWire,uid,CWD,devices,rows,storage,until } from './stage1-v2-wire-fixture.js';

export const leaf=uid=>({kind:'leaf',uid});
export const split=(a,b,ratio=.5)=>({kind:'split',axis:'x',ratio,first:a,second:b});
export const tab=(label,root,activeUid=w.getLeaves(root)[0]??null,pinned=false)=>({id:`tab-${label}`,uid:`tab-${label}`,root,activeUid,pinned,name:label,isCustomTitle:true,isBlank:root===null});
export const setup=(tabs,id='one')=>w.createMultiWorkspace({tabs,activeTabId:`tab-${id}`});
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export const evt=(x,y)=>event({clientX:x,clientY:y,currentTarget:{setPointerCapture(){},releasePointerCapture(){}},target:{closest:()=>null}});
export const box=(left,top,width,height)=>({clientWidth:width,clientHeight:height,getBoundingClientRect:()=>({left,top,width,height,right:left+width,bottom:top+height})});
/** Sidebar row key and selection: the directory alone, whichever host has it (win:diff/sidebar/scope). */
export const space=(host,cwd=CWD)=>cwd;

/** A tolerant stand-in for a mounted DOM node. */
export const domNode=()=>Object.assign(box(0,0,300,500),signals(),{
  style:{},children:[],scrollTop:0,scrollHeight:500,
  classList:{add(){},remove(){},toggle(){},contains:()=>false},
  contains:()=>false,closest:()=>null,matches:()=>false,querySelector:()=>null,querySelectorAll:()=>[],
  getAnimations:()=>[],setAttribute(){},focus(){},blur(){},click(){},select(){},setSelectionRange(){},scrollIntoView(){},
});
/** DOM nodes handed to callback refs, by callback. */
export const domOf=new WeakMap();
export const fillRef=({props:{ref}})=>{
  if(typeof ref==='function'){if(!domOf.has(ref)){domOf.set(ref,domNode());ref(domOf.get(ref));}}
  else if(ref?.current===null)ref.current=domNode();
};

/** Render nested components down to host elements: [{type,props,children}] and text. */
export function expand(node) {
  if(Array.isArray(node))return node.flatMap(expand);
  if(node===null||node===undefined||typeof node==='boolean')return [];
  if(!node.props)return [String(node)];
  if(node.type===Fragment||node.type===Portal)return expand(node.props.children);
  if(typeof node.type!=='function')return [{type:node.type,props:node.props,children:expand(node.props.children)}];
  const host=mount(node.type,node.props,fillRef);
  const out=expand(host.run());
  host.unmount();
  return out;
}
export const hosts=(nodes,predicate)=>nodes.flatMap(n=>(typeof n==='string'?[]:[...(predicate(n)?[n]:[]),...hosts(n.children,predicate)]));

/** The Spaces list as the user reads it from top to bottom. */
export function spaceRows(f) {
  const list=hosts(expand({type:f.Sidebar,props:f.side()}),n=>n.props.className==='spaces-list')[0];
  assert.ok(list,'the Spaces list is on screen');
  const rows=hosts(list.children,n=>n.props['data-space-key']);
  return list.props.style?.flexDirection==='column-reverse'?rows.reverse():rows;
}
/** Items of the menu a right click opens, or null when no menu opens. */
export function menuItems(f,open) {
  open(f.side());
  const menu=f.lookup(f.ContextMenu);
  return menu.open?menu.items:null;
}
export const spaceMenu=(f,key)=>menuItems(f,s=>s.onSpaceMenu(evt(100,100),key));
export const agentMenu=(f,key)=>menuItems(f,s=>s.onAgentMenu(evt(200,150),key));
export const pick=(items,label)=>{
  const item=items?.find(x=>x.label===label);
  assert.ok(item,`menu offers ${label}; got ${JSON.stringify(items?.map(x=>x.label)??null)}`);
  return item;
};

/** The close item of a session menu, for tests that are not about its wording. */
export const pickClose=items=>pick(items,items?.find(x=>x.label.startsWith('关闭'))?.label??'关闭 agent-cli');

/** The production stage of a running App: what it lays out, and every render it commits. */
export function stageOf(f) {
  const commits=[];
  const has=name=>x=>typeof x.props.className==='string'&&x.props.className.split(' ').includes(name);
  const sepIn=tree=>find(tree,x=>x.props.role==='separator')[0]?.props;
  const stage=mount(f.splitComponent,f.stage(),x=>{if(x.props['data-stage'])x.props.ref.current=f.stageEl;},tree=>commits.push(tree));
  f.cleanup.push(()=>stage.unmount());
  const s={
    render(){commits.length=0;stage.run(f.stage());return s;},
    tree:()=>commits.at(-1),
    sep:()=>sepIn(s.tree()),
    /** The divider in every commit since the last render() began. */
    seps:()=>commits.map(sepIn),
    hosts:()=>find(s.tree(),has('pane-host')).map(x=>x.props),
    closes:host=>find(host.children,has('pane-close-btn')).length,
    terminals:()=>drawn(s.tree(),f.TerminalPane).map(x=>x.props),
  };
  return s.render();
}

/**
 * Hosts that listen on this computer, by port: { token, refs: string[], busy?: true }. Each lets in only who
 * knows its own token and keeps every token it was sent in `got` ('' for a caller that sent none); `calls` counts the
 * connections. serve() answers whatever the App has asked so far; a busy host turns the next caller away.
 */
export function loopbackHosts(f,byPort) {
  const read=new Map();
  for(const h of Object.values(byPort))Object.assign(h,{got:[],calls:0});
  const portOf=s=>new URL(s.url).port;
  return {
    serve(){
      for(const s of f.sockets){
        const host=byPort[portOf(s)];
        if(!host||s.readyState>1)continue;
        if(s.readyState===0){host.calls++;s.open();}
        for(let n=read.get(s)??0;n<s.sent.length&&s.readyState===1;read.set(s,++n)){
          const {type,payload}=s.sent[n];
          if(n===0)host.got.push(type==='auth'?payload.token:'');
          if(type==='auth'){
            const ok=payload.token===host.token&&!host.busy;
            host.busy=false;
            if(ok)s.accept();
            else{s.receive('auth_ack',{ok:false,reason:'invalid token'});s.drop();}
          }
          if(type==='list')s.full([{cwd:CWD,session_count:host.refs.length,sessions:rows(host.refs)}]);
        }
      }
      f.run();
    },
    /** Every connection to a port is lost. */
    drop(port){for(const s of f.sockets)if(portOf(s)===String(port)&&s.readyState===1)s.drop();f.run();},
  };
}

/** WSL as the desktop shell reports it when all is well. `calls` keeps what the App asked for; a gate holds the start. */
export function wslService(token,{installed=true}={}) {
  const s={token,gate:null,calls:[],
    async checkEnvironment(){s.calls.push('check');return {wsl_installed:true,ubuntu_installed:true,ubuntu_running:true,tmux_installed:true,service_installed:installed,service_running:installed,wsl_ip:null};},
    async installService(){s.calls.push('install');installed=true;},
    async startService(name){s.calls.push(`start ${name}`);await s.gate;},
    async readServiceToken(){s.calls.push('token');return s.token;},
  };
  return s;
}

export async function fixture(t,{platform='qa-web',layout,checked=['A','B'],data,wsl,fetchImpl,width=900,nodes=false,shell={},seed=[],records}={}){
  loadComponentModules(t);
  const mem=data??storage(),win=Object.assign(signals(),{screen:{availWidth:1280,availHeight:780},outerWidth:900,outerHeight:600},shell),watched=new Map(),raf=new Map(),sockets=[],native=[];
  const managers=new Set();
  const connectAll=DeviceManager.prototype.connectAll;
  t.mock.method(DeviceManager.prototype,'connectAll',function(...args){managers.add(this);return connectAll.apply(this,args);});
  const cleanup=[];
  let lastRaf=0;
  const stageEl=Object.assign(box(0,60,width,500),signals());
  const strip=Object.assign(box(0,0,720,48),{querySelectorAll:()=>[]});
  const doc=Object.assign(signals(),{documentElement:{...signals(),classList:{add(){},remove(){},toggle(){},contains:()=>false},setAttribute(){},getAttribute(){return null;},style:{}},activeElement:null,hasFocus:()=>true,elementFromPoint:()=>null,querySelector:s=>s==='.tb-tabbar'?strip:null});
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
    await new Promise(setImmediate);
    try {
      for(const fn of cleanup.reverse())fn();for(const dm of managers)dm.disconnectAll();
      await new Promise(setImmediate); // what unmounting starts, such as stopping a scan, still needs the window
    }
    finally{resetNativeEngineForTests();restore();}
  });
  const local={id:'local',name:'Local QA',url:'ws://127.0.0.1:9900/ws',token:''};
  const seedDevices=records??[...devices,local,...seed]; // records: exactly what was saved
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
    import('@tauri-apps/api/window'), // the App loads it when it starts; loaded now, that settles before the fixture is gone
  ]);
  const app=mount(App,{seedDevices},nodes?fillRef:e=>{ if(e.props.ref?.current===null) e.props.ref.current={style:{}}; });
  cleanup.push(()=>app.unmount());
  const lookup=type=>elements(app.run(),e=>e.type===type)[0]?.props;
  app.run();
  const side=()=>lookup(Sidebar), stage=()=>lookup(SplitPanes), bar=()=>lookup(TabBar);
  const wire=id=>sockets.filter(s=>new URL(s.url).hostname===`${id.toLowerCase()}.qa.invalid`).at(-1);
  function auth(host,spaces,launchers){const socket=wire(host);assert.ok(socket,`expected opened ${host} transport attempt`);socket.open();socket.accept(launchers);socket.full(spaces);return socket;}
  // The sidebar list is filtered by the followed Space, so read the unfiltered projection.
  async function catalogVisible(key){return until(()=>side().spaces.some(sp=>sp.sessions.some(x=>x.uid===key))&&!side().closing[key]&&stage().agentByKey.get(key),'fresh sidebar listing');}
  // Same hand-over as SplitPanes: a pane gets its size and the stage's directory callback.
  const terminal=key=>{const st=stage();const ag=st?.agentByKey.get(key);assert.ok(ag,`fixture expected live or retained ${key}`);return drawn(st.renderPane(ag,{containerWidth:400,containerHeight:300,isVisible:true,onDirectory:st.onDirectory}),TerminalPane)[0].props;};
  const dataOf=()=>{app.run();return JSON.parse(mem.getItem(w.MULTI_WORKSPACE_STORAGE_KEY));};
  const paneIds=()=>dataOf().tabs.map(x=>[x.id,w.getLeaves(x.root)]);
  function toggle(id,checked){
    if(!lookup(DevicesPopover))side().onToggleDevices();
    lookup(DevicesPopover).onToggle(id,checked);
    app.run();
  }
  return {win,doc,native,mem,sockets,lookup,side,stage,bar,terminal,dataOf,paneIds,wire,auth,catalogVisible,stageEl,strip,cleanup,
    toggle,manager:()=>[...managers][0],
    splitComponent:SplitPanes,Sidebar,TabBar,TerminalPane,AgentsList,DevicesPopover,NewAgentDialog,CloseAgentDialog,ContextMenu,Toast,WslBootstrapCard,AddDeviceDialog,
    run:()=>app.run(),
    flushRaf(){for(const [id,fn] of [...raf]){raf.delete(id);fn();}},
    measure(target){for(const cb of watched.get(target)||[])cb([{target,contentRect:{width:target.clientWidth,height:target.clientHeight}}]);},
  };
}
