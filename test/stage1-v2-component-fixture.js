// Code-level component/transport boundary: inspect props and call exported handlers.
// No browser, DOM renderer, OS input, UI automation, app install, or remote endpoint.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/utils';
import { Terminal } from '@xterm/xterm/lib/xterm.mjs';
import { TerminalView as ProductionTerminalView } from '../src/term/TerminalView.js';

let current;
const same = (a,b) => a && b && a.length===b.length && a.every((x,i)=>Object.is(x,b[i]));
const slot = create => {
  assert.ok(current,'production hook ran outside component unit');
  const index=current.index++;
  return current.slots[index] ??= create();
};
export function useRef(value) {return slot(()=>({current:value}));}
export function useState(value) {
  const host=current;
  const s=slot(()=>({value:typeof value==='function'?value():value}));
  s.set ??= next=>{const v=typeof next==='function'?next(s.value):next;if(!Object.is(v,s.value)){s.value=v;host.dirty=true;}};
  return [s.value,s.set];
}
export function useMemo(fn,deps) {
  const s=slot(()=>({}));
  if(!same(s.deps,deps)){s.value=fn();s.deps=deps;}
  return s.value;
}
export const useCallback=(fn,deps)=>useMemo(()=>fn,deps);
function effect(fn,deps,layout) {
  const s=slot(()=>({}));
  if(same(s.deps,deps)) return;
  // Taken up only when the render is committed: a render that set its own state never is.
  (layout?current.layout:current.effects).push(()=>{s.deps=deps;s.cleanup?.();s.cleanup=fn();});
}
export const useEffect=(fn,deps)=>effect(fn,deps,false);
export const useLayoutEffect=(fn,deps)=>effect(fn,deps,true);
export const useReducer=(reduce,value,init)=>{const [state,set]=useState(()=>init?init(value):value);return [state,useCallback(action=>set(s=>reduce(s,action)),[])];};
let lastId=0;
export const useId=()=>useState(()=>`:unit-${++lastId}:`)[0];
export function useSyncExternalStore(subscribe,getSnapshot) {
  const [,redraw]=useState(null);
  const value=getSnapshot();
  useEffect(()=>{redraw(getSnapshot);return subscribe(()=>redraw(getSnapshot));},[subscribe]);
  return value;
}
export const memo=fn=>fn;
export const Fragment=Symbol('Fragment');
export const jsx=(type,props,key)=>({type,props,key});
export const Portal=Symbol('Portal');
/** Shows its children inside `container` (live-tree.js); other walkers see them in place. */
export const createPortal=(children,container,key)=>({type:Portal,props:{children,container},key});
export const jsxs=jsx;
export const jsxDEV=jsx;
export default {createElement:(type,props,...children)=>jsx(type,{...props,...(children.length?{children}: {})}),Fragment,memo};

/** Only replace platform boundaries: React execution host, opaque assets and xterm fit. */
export function loadComponentModules(t) {
  const noAsset='data:text/javascript,export%20default%20%22fixture-asset%22';
  const self=import.meta.url;
  const handle=registerHooks({
    resolve(spec,context,next){
      if (spec==='react'||spec==='react-dom'||spec.startsWith('react/jsx-')||spec.endsWith('/term/TerminalView.js')) return {url:self,shortCircuit:true};
      if (/\.(css|svg|png)$/.test(spec)) return {url:noAsset,shortCircuit:true};
      return next(spec,context);
    },
    load(url,context,next){
      if(!url.endsWith('.jsx')||!url.startsWith('file:'))return next(url,context);
      const result=transformSync(fileURLToPath(url),readFileSync(new URL(url),'utf8'),{jsx:{runtime:'automatic'}});
      assert.deepEqual(result.errors,[], 'JSX transpilation must succeed');
      return {format:'module',source:result.code,shortCircuit:true};
    },
  });
  t.after(()=>handle.deregister());
}

export function elements(x, predicate) {
  if(Array.isArray(x))return x.flatMap(y=>elements(y,predicate));
  if(!x?.props)return [];
  return [...(predicate(x)?[x]:[]),...elements(x.props.children,predicate)];
}
/** One render to commit. As in React, a render that sets its own state is thrown away and done again before any effect runs. */
function render(host,Component,props) {
  for(let i=0;i<25;i++){
    Object.assign(host,{index:0,dirty:false,layout:[],effects:[]});
    const outer=current;
    current=host;
    let tree;
    try{tree=Component(props);}finally{current=outer;}
    if(!host.dirty)return tree;
  }
  assert.fail('component sets its own state on every render');
}
export function mount(Component,props={},refs=()=>{},beforeEffects=()=>{}) {
  const host={slots:[],dirty:true};
  let tree;
  function run(next=props) {
    props=next;
    for(let i=0;i<35;i++){
      tree=render(host,Component,props);
      for(const node of elements(tree,x=>x.props.ref)) refs(node);
      beforeEffects(tree);
      for(const f of [...host.layout,...host.effects])f();
      if(!host.dirty)return tree;
    }
    assert.fail('component unit did not settle');
  }
  return {run,unmount(){for(const x of [...host.slots].reverse())x.cleanup?.();}};
}
/**
 * The elements of a tree that match, wherever the components put them: a component that gets its children as a
 * function is always looked into, any other one only when the match is not in the tree itself.
 */
export function find(tree,match) {
  const inside=x=>{const host=mount(x.type,x.props);try{return find(host.run(),match);}finally{host.unmount();}};
  const seen=elements(tree,x=>match(x)||(typeof x.type==='function'&&typeof x.props.children==='function')).flatMap(x=>match(x)?[x]:inside(x));
  return seen.length?seen:elements(tree,x=>typeof x.type==='function'&&typeof x.props.children!=='function').flatMap(inside);
}
export const drawn=(tree,type)=>find(tree,x=>x.type===type);
export function signals() {
  const m=new Map();
  const key=(name,options)=>`${options===true||options?.capture?'capture':'bubble'}:${name}`;
  return {
    addEventListener(name,fn,options){const id=key(name,options);if(!m.has(id))m.set(id,new Set());m.get(id).add(fn);},
    removeEventListener:(name,fn,options)=>m.get(key(name,options))?.delete(fn),
    emit(name,arg={},capture){
      for(const phase of capture===undefined?[true,false]:[capture]){
        for(const f of [...(m.get(key(name,phase))||[])])f(arg);
      }
    },
    dispatchEvent(e){this.emit(e.type,e);return !e.defaultPrevented;},
  };
}
export function override(init) {
  const original=Object.fromEntries(Object.keys(init).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  for(const [k,value] of Object.entries(init))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value});
  return ()=>{for(const [k,v] of Object.entries(original))if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];};
}
export function event(props={}) {
  return {button:0,key:'',pointerId:1,preventDefault(){this.defaultPrevented=true;},stopPropagation(){},...props};
}
// The renderer is bypassed, not the installed xterm parser, buffer or mouse handler.
class BufferTerminal extends Terminal {
  open(host){
    if(!host.bindRealMouse)return;
    const target=Object.assign(signals(),{classList:{add(){},remove(){}}});
    const core=this._core;
    core.element=target;
    core._document=signals();
    core._selectionService={enable(){},disable(){},shouldForceSelection(){return false;}};
    core.textarea={focus:()=>host.noteTextareaFocus(),blur(){}};
    core.bindMouse(); // actual @xterm/xterm v6 target listener, including textarea.focus()
    host.xtermTarget=target;
  }
}
export class TerminalView {
  constructor(host,opts){
    if(host.realBuffer) {
      const view=new ProductionTerminalView(host,{...opts,TerminalCtor:BufferTerminal,disableWebgl:true,
        initialCols:Math.floor(host.clientWidth/8),initialRows:Math.floor(host.clientHeight/14),cellMetrics:{w:8,h:14}});
      host.view=view;
      return view;
    }
    this.container=host;this.opts=opts;this.lastFit={};host.view=this;
  }
  open(){
    if(this.container.exactGrid) this.measure();
    else this.opts.onResize?.(this.opts.initialRows||24,this.opts.initialCols||80);
  }
  measure(){
    this.lastFit={derived_rows:Math.floor(this.container.clientHeight/14),derived_cols:Math.floor(this.container.clientWidth/8)};
    this.opts.onResize?.(this.lastFit.derived_rows,this.lastFit.derived_cols);
  }
  fit({immediate=false,sync=false}={}){
    const measure=()=>this.measure();
    if(this.container.deferFit && !immediate && !sync) this.container.deferFit(measure);
    else measure();
  }
  updateFont(){} pauseRendering(){} resumeRendering(){} blur(){} dispose(){} setDark(){}
  focus(){this.container.focusCalls=(this.container.focusCalls??0)+1;}
  clearFixedGrid(){} setFixedGrid(){}
  /** At the local top in these tests; the real conditions are TerminalView's own. */
  handleHistoryWheel(deltaY){if(deltaY>=0)return false;this.opts.onHistoryBoundary?.();return true;}
  writeSnapshot(bytes){this.container.paint?.('snapshot',bytes);}
  writeDelta(bytes){this.container.paint?.('delta',bytes);}
}