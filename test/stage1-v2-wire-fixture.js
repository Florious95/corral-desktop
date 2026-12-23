// Code-level transport fixture, never used by an installed app or on 5090.
import assert from 'node:assert/strict';
import { encodeControl } from '../src/core/protocol.js';
import { BINARY_KIND, encodeBinary } from '../src/core/binary.js';

export const R = '/tmp/tmux-1000/s1v2\x1f%0';
export const R2 = '/tmp/tmux-1000/s1v2-after\x1f%9';
export const S = '/tmp/tmux-1000/s1v2\x1f%1';
export const CWD = '/qa/cwd', OTHER = '/qa/other';
export const uid = (host, ref = R) => `${host}::${ref}`;
export const rows = (refs, cwd = CWD) => refs.map((ref, i) => ({
  ref, cwd, name: ref === R || ref === R2 ? 'same-name' : `other-${i}`, title:'', rows:24, cols:80,
}));
export const catalog = (sessions, cwd = CWD) => ({cwd,session_count:sessions.length,sessions});
export const devices = Object.freeze(['A','B'].map(id=>Object.freeze({id,name:id,url:`ws://${id.toLowerCase()}.qa.invalid/ws`,token:'synthetic-test-pairing'})));
export const storage = () => {
  const m = new Map();
  return { getItem:key=>m.get(key)??null,setItem:(key,v)=>m.set(key,String(v)),removeItem:key=>m.delete(key) };
};

export class MemoryWire {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  sent = [];
  seq = 0;
  closeCount = 0;
  constructor(url) { this.url=url; }
  send(frame) { assert.equal(this.readyState,1); this.sent.push(JSON.parse(frame)); }
  open() { this.readyState=1; this.onopen?.({}); }
  receive(type,payload) { this.onmessage?.({data:encodeControl(type,payload)}); }
  accept(launchers=[{provider:'pi',display_name:'Pi',naming:'cli',supports_bypass:false}]) { this.receive('auth_ack',{ok:true,agent_launchers:launchers}); }
  full(workspaces, {req,seq=++this.seq}={}) {
    req ??= this.of('list').at(-1)?.req_id;
    assert.ok(req, 'fixture must answer an actual list request');
    this.receive('listing',{req_id:req,seq,workspaces});
  }
  delta({ add=[],remove=[],change=[],seq=++this.seq }={}) {
    this.receive('list_delta',{seq,added_sessions:add,removed_refs:remove,changed_sessions:change,changed_workspaces:[],removed_workspaces:[]});
  }
  binary(ref, text, handler=this.onmessage, kind=BINARY_KIND.DELTA) {
    handler?.({data:encodeBinary({kind,ref,data:new TextEncoder().encode(text)})});
  }
  snapshot(ref,text) { this.binary(ref,text,this.onmessage,BINARY_KIND.SNAPSHOT); }
  close() { ++this.closeCount; this.readyState=3; this.onclose?.({code:1000}); }
  drop() { this.readyState=3; this.onclose?.({code:1006}); }
  of(type) { return this.sent.filter(f=>f.type===type).map(f=>f.payload); }
}

export function wires() {
  const all = [];
  const factory = url => { const ws = new MemoryWire(url); all.push(ws); return ws; };
  const forHost = host => all.filter(ws=>new URL(ws.url).hostname===`${host.toLowerCase()}.qa.invalid`);
  return { all,factory,forHost,last:host=>forHost(host).at(-1) };
}

export async function until(fn, label, ms=1500) {
  const until = Date.now()+ms;
  do { const value=fn(); if(value) return value; await new Promise(r=>setTimeout(r,10)); } while (Date.now()<until);
  assert.fail(`timed out: ${label}`);
}
