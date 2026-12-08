// Code-level component/transport boundary: inspect props and call exported handlers.
// No browser, DOM renderer, OS input, UI automation, app install, or remote endpoint.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/utils';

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
  s.deps=deps;(layout?current.layout:current.effects).push(()=>{s.cleanup?.();s.cleanup=fn();});
}
export const useEffect=(fn,deps)=>effect(fn,deps,false);
export const useLayoutEffect=(fn,deps)=>effect(fn,deps,true);
export const memo=fn=>fn;
export const Fragment=Symbol('Fragment');
export const jsx=(type,props)=>({type,props});
export const jsxs=jsx;
export const jsxDEV=jsx;
export default {createElement:(type,props,...children)=>jsx(type,{...props,...(children.length?{children}: {})}),Fragment};

/** Only replace platform boundaries: React execution host, opaque assets and xterm fit. */
export function loadComponentModules(t) {
  const noAsset='data:text/javascript,export%20default%20%22fixture-asset%22';
  const self=import.meta.url;
  const handle=registerHooks({
    resolve(spec,context,next){
      if (spec==='react'||spec.startsWith('react/jsx-')||spec.endsWith('/term/TerminalView.js')) return {url:self,shortCircuit:true};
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
export function mount(Component,props={},refs=()=>{}) {
  const host={slots:[],dirty:true};
  let tree;
  function run(next=props) {
    props=next;
    for(let i=0;i<35;i++){
      Object.assign(host,{index:0,dirty:false,layout:[],effects:[]});
      current=host;
      try{tree=Component(props);}finally{current=null;}
      for(const node of elements(tree,x=>x.props.ref)) refs(node);
      for(const f of [...host.layout,...host.effects])f();
      if(!host.dirty)return tree;
    }
    assert.fail('component unit did not settle');
  }
  return {run,unmount(){for(const x of [...host.slots].reverse())x.cleanup?.();}};
}
export function signals() {
  const m=new Map();
  return {
    addEventListener:(name,fn)=>{if(!m.has(name))m.set(name,new Set());m.get(name).add(fn);},
    removeEventListener:(name,fn)=>m.get(name)?.delete(fn),
    emit(name,arg={}){for(const f of [...(m.get(name)||[])])f(arg);},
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
export class TerminalView {
  constructor(host,opts){this.container=host;this.opts=opts;this.lastFit={};}
  open(){this.opts.onResize?.(this.opts.initialRows||24,this.opts.initialCols||80);}
  fit(){
    this.lastFit={derived_rows:Math.floor(this.container.clientHeight/14),derived_cols:Math.floor(this.container.clientWidth/8)};
    this.opts.onResize?.(this.lastFit.derived_rows,this.lastFit.derived_cols);
  }
  updateFont(){} pauseRendering(){} resumeRendering(){} focus(){} blur(){} dispose(){} setDark(){}
  clearFixedGrid(){} setFixedGrid(){} writeSnapshot(){} writeDelta(){}
}