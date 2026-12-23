import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeviceManager, CLOSE_MAYBE_UNSUPPORTED } from '../src/core/devices.js';
import { Client } from '../src/core/client.js';
import { Client as PinnedClient } from '../deps/corral-core/web/js/client.js';
import { encodeControl } from '../src/core/protocol.js';
import { KEYS, loadCheckedDevices } from '../src/core/store.js';
import { ACK_CLEARED,createInputAckGate,submitPaneEnter } from '../src/term/inputAckGate.js';
import { R,R2,S,CWD,OTHER,uid,rows,catalog,devices,storage,wires,until } from './stage1-v2-wire-fixture.js';

const initial = [catalog(rows([R,S]))];
function rig(t, { checked,timeout=10000 }={}) {
  const ws=wires(), persisted=storage(), seen={ errors:[],closes:[],ack:[],binary:[],catalogs:[],creates:[],presence:[] };
  if (checked !== undefined) persisted.setItem(KEYS.checkedDevices,JSON.stringify(checked));
  const dm=new DeviceManager({
    seedDevices:devices,storage:persisted,wsFactory:ws.factory,autoLocal:false,modelDebounceMs:3,
    lifecycleTimeoutMs:timeout,backoff:{baseMs:15,maxMs:15,factor:1,jitter:0},
    onError:e=>seen.errors.push(e),onCloseOutcome:e=>seen.closes.push(e),onInputResult:e=>seen.ack.push(e),
    onBinary:e=>seen.binary.push(e),onWorkspaceCatalog:e=>seen.catalogs.push(e),onLifecycleResult:e=>seen.creates.push(e),
    onPresenceUpdate:e=>seen.presence.push(e),
  });
  t.after(()=>dm.disconnectAll());
  const authenticate = (host,workspaces=initial) => {
    const s=ws.last(host); assert.ok(s, `no socket for ${host}`); s.open(); assert.equal(s.of('auth').length,1);
    s.accept(); s.full(workspaces);return s;
  };
  function start() { dm.connectAll(); return [authenticate('A'),authenticate('B')]; }
  return { dm,ws,persisted,seen,start,authenticate };
}

test('H1 existing connectAll: explicitly empty persisted selection rejects startup and targeted attempts; stopped toggles only persist', t=>{
  const {dm,ws,persisted,authenticate}=rig(t,{checked:[]});
  assert.equal(dm.setChecked('no-such-device',true),false);
  assert.equal(dm.setChecked('A',false),false);
  assert.equal(dm.setChecked('A',true),true);
  assert.deepEqual(ws.all,[]);
  assert.equal(dm.setChecked('A',false),true);
  dm.connectAll();dm.connect('A');dm.reconnect('B');
  assert.deepEqual(ws.all.map(x=>x.url),[],'saved none cannot spawn A or B, even through connect/reconnect');
  assert.deepEqual(loadCheckedDevices(persisted),[]);
  assert.equal(dm.setChecked('B',true),true);
  assert.equal(ws.forHost('B').length,1);
  assert.equal(dm.setChecked('B',true),false);
  dm.connectAll(); dm.connect('B');
  assert.equal(ws.forHost('B').length,1,'one eligible attempt per checked device');
  authenticate('B');
  assert.ok(dm.agent(uid('B')));
  assert.equal(dm.agent(uid('A')),undefined);
});

test('H1/H2 existing wire: deselection retires only A, no offline wire or stale callback; recheck replays retained intent once', async t=>{
  const {dm,ws,start,authenticate,seen,persisted}=rig(t);
  const [a,b]=start();
  dm.subscribe(uid('A'),24,80); dm.subscribe(uid('A',S),20,70); dm.subscribe(uid('B'),24,80);
  assert.deepEqual([a.of('subscribe').length,b.of('subscribe').length],[2,1]);
  const btext=dm.input(uid('B'),'survivor'),atext=dm.input(uid('A'),'must-not-replay');
  const aclose=dm.closeSession(uid('A'));
  const acreate=dm.createAgent({deviceId:'A',workspace:CWD,anchorRef:S,provider:'pi',name:'must-not-replay'});
  assert.ok(btext&&atext&&aclose&&acreate);
  const late={open:a.onopen,message:a.onmessage,close:a.onclose};
  assert.equal(dm.setChecked('A',false),true);
  assert.deepEqual([a.closeCount,b.closeCount,dm.isReady('A'),dm.isReady('B')],[1,0,false,true], 'one A socket retired without touching B');
  assert.deepEqual(loadCheckedDevices(persisted),['B']);
  assert.equal(dm.agent(uid('A')),undefined);
  assert.ok(dm.agent(uid('B')));
  const bBefore=b.sent.length;
  assert.equal(dm.input(uid('A'),'offline explicitly'),null);
  assert.equal(dm.closeSession(uid('A')),null);
  assert.equal(b.sent.length,bBefore,'equal raw ref must never retarget');
  dm.unsubscribe(uid('A',S));
  b.receive('input_ack',{req_id:btext.reqId,ok:true}); b.binary(R,'B is still live');
  assert.ok(seen.ack.some(e=>e.deviceId==='B'&&e.reqId===btext.reqId&&e.ok));
  assert.ok(seen.binary.some(e=>e.uid===uid('B')&&new TextDecoder().decode(e.frame.data)==='B is still live'));
  assert.deepEqual(seen.closes.map(e=>[e.uid,e.outcome]),[[uid('A'),'disconnected']]);
  const marks=Object.fromEntries(Object.entries(seen).map(([key,value])=>[key,value.length]));
  for (const [type,payload] of [
    ['auth_ack',{ok:true}],['listing',{req_id:1,seq:5,workspaces:[catalog(rows([R2]))]}],
    ['close_session_result',{req_id:aclose.reqId,ok:true}],
    ['create_agent_result',{req_id:acreate.reqId,ok:true,ref:R2,name:'must-not-replay',naming:'cli'}],
    ['input_ack',{req_id:atext.reqId,ok:true}],['error',{code:'unsupported_type',reason:'unknown frame type'}],
    ['presence_update',{ref:R,has_mobile:true,mobile_count:1,desktop_count:0}],
  ]) late.message?.({data:encodeControl(type,payload)});
  late.open?.({});late.close?.({code:1006}); a.binary(R,'retired binary',late.message);
  assert.deepEqual(Object.fromEntries(Object.entries(seen).map(([key,value])=>[key,value.length])),marks,'old socket callbacks must be inert');
  assert.equal(dm.setChecked('A',true),true);
  const next=authenticate('A');
  assert.notEqual(next,a);
  assert.deepEqual(next.of('subscribe').map(p=>p.ref),[R]);
  assert.deepEqual(next.sent.filter(x=>['input','create_agent','close_session'].includes(x.type)),[],'uncertain requests are never replayed');
  const fresh=dm.input(uid('A'),'fresh explicitly typed');
  next.receive('input_ack',{req_id:fresh.reqId,ok:true});
  assert.ok(seen.ack.some(e=>e.deviceId==='A'&&e.reqId===fresh.reqId&&e.ok));
  assert.equal(ws.forHost('B').length,1);
});

test('H2 existing ACK gate: retiring A clears its waiters/early ACK/text without canceling B text→ACK→Enter', async ()=>{
  const g=createInputAckGate({timeoutMs:500});
  const a={deviceId:'A',reqId:3}, b={deviceId:'B',reqId:3};
  const enter=[];
  g.noteText(uid('A'),a); g.noteText(uid('B'),b);
  const submit=(s) => submitPaneEnter({ready:true,pending:s,waitAck:g.waitAck,sendBareEnter:()=>{enter.push(s.deviceId);return true;},onToast:()=>{}});
  const aEnter=submit(a), bEnter=submit(b);
  g.onInputResult({deviceId:'A',reqId:4,ok:false,reason:'old A'});
  g.onInputResult({deviceId:'B',reqId:4,ok:true});
  g.flush(ACK_CLEARED,'A');
  g.onInputResult({...b,ok:true});
  const bResult=await bEnter, aResult=await aEnter;
  try {
    assert.deepEqual(aResult,{sent:false,reason:ACK_CLEARED});
    assert.deepEqual(bResult,{sent:true},'retiring A must not clear B waiter even when req_id collides');
    assert.deepEqual(enter,['B']);
    assert.equal(g.takePending(uid('A')),undefined);
    assert.deepEqual(g.takePending(uid('B')),b);
    assert.equal((await g.waitAck({deviceId:'B',reqId:4})).ok,true);
    assert.equal(g.snapshot().acks,0,'early A result was removed, not moved to B');
  } finally {g.flush();}
});

test('H2 existing all-host flush remains a distinct operation and a pending offline Enter cannot send', async ()=>{
  const g=createInputAckGate({timeoutMs:300});
  const wait=g.waitAck({deviceId:'A',reqId:1});g.flush();
  assert.equal((await wait).reason,ACK_CLEARED);
  const toasts=[];
  assert.deepEqual(await submitPaneEnter({ready:false,pending:null,waitAck:g.waitAck,sendBareEnter:()=>assert.fail('offline Enter wrote'),onToast:v=>toasts.push(v)}),{sent:false,reason:'not_ready'});
  assert.equal(toasts.length,1);
});

test('C1/C2 frozen close and transport seam: matching host with equal req_id, pre-OK generic warning, removal-first and independent B receipt', t=>{
  assert.equal(Object.getPrototypeOf(Client.prototype),PinnedClient.prototype);
  assert.equal(CLOSE_MAYBE_UNSUPPORTED,'close_maybe_unsupported');
  const {dm,start,seen}=rig(t);
  const [a,b]=start();
  const aReq=dm.closeSession(uid('A')), bReq=dm.closeSession(uid('B'));
  assert.equal(aReq.reqId,bReq.reqId,'fixture really hits the collision');
  const n=aReq.reqId;
  a.receive('error',{code:'unsupported_type',reason:'unknown frame type'});
  assert.ok(seen.errors.some(e=>e.deviceId==='A'&&e.code===CLOSE_MAYBE_UNSUPPORTED));
  b.delta({remove:[R]});
  a.receive('close_session_result',{req_id:n,ok:true});
  assert.deepEqual(seen.closes,[],'B removal cannot finish even an accepted A close');
  a.receive('close_session_result',{req_id:n,ok:false,reason:'unsupported_type'});
  b.receive('close_session_result',{req_id:n,ok:false,reason:'unsupported_type'});
  assert.deepEqual(seen.closes.map(e=>[e.uid,e.outcome]),[[uid('B'),'unsupported']]);
  a.delta({remove:[R]});
  a.receive('close_session_result',{req_id:n,ok:true});
  assert.deepEqual(seen.closes.map(e=>[e.uid,e.outcome]),[[uid('B'),'unsupported'],[uid('A'),'closed']]);
});

test('C1 callback sees a complete wire-ordered catalog only after freshness/evidence, carrying entering close fence', t=>{
  const {dm,ws,seen}=rig(t);
  dm.connectAll();const a=ws.last('A');a.open();a.accept();
  a.delta({add:rows([R2]),seq:11});
  assert.deepEqual(seen.catalogs,[],'unbased delta does not publish a transaction');
  a.full([catalog(rows([S],OTHER),OTHER),catalog(rows([R]))],{seq:1});
  assert.deepEqual(seen.catalogs.at(-1)?.sessions.map(x=>[x.deviceId,x.uid,x.ref,x.cwd,x.name]),[
    ['A',uid('A',S),S,OTHER,'other-0'],['A',uid('A'),R,CWD,'same-name'],
  ],'production accepted catalog callback sees both directories in wire order');
  const close=dm.closeSession(uid('A'));
  a.receive('close_session_result',{req_id:close.reqId,ok:true});
  const count=seen.catalogs.length;
  a.delta({remove:[R],seq:4});
  assert.equal(seen.catalogs.length,count,'gap is not a reconciliation transaction');
  a.full([catalog(rows([S],OTHER),OTHER),catalog(rows([R2]))],{seq:4});
  assert.deepEqual(seen.closes.map(e=>[e.uid,e.outcome]),[[uid('A'),'closed']]);
  assert.ok(seen.catalogs.at(-1).pendingCloseUids.has(uid('A')),'same transaction cannot resurrect just-closed leaf under R2');
  assert.deepEqual(seen.catalogs.at(-1).sessions.map(x=>x.ref),[S,R2]);
  assert.ok(!seen.catalogs.at(-1).pendingCloseUids.has(uid('B')));
  const newer=seen.catalogs.length;
  a.full([catalog(rows([R]))],{seq:3});
  assert.equal(seen.catalogs.length,newer,'regressed full listing never reaches reducer');
});

test('C1/C2 freshness, one delayed fresh list, old presence veto, timeout and low-seq socket resync (carried guard)', async t=>{
  const {dm,ws,start,seen}=rig(t,{timeout:120});
  const [a]=start();
  dm._clients.get('A').list(); // issue an actual pre-close list through the existing production Client
  const pre=a.of('list').at(-1).req_id;
  const close=dm.closeSession(uid('A'));
  a.delta({remove:[R]});
  a.full(initial,{req:pre,seq:3}); // newer accepted presence answering the older request
  const n=a.of('list').length;
  a.receive('close_session_result',{req_id:close.reqId,ok:true});
  a.receive('close_session_result',{req_id:close.reqId,ok:true});
  assert.equal(a.of('list').length,n+1,'exactly one follow-up for the accepted close');
  assert.deepEqual(seen.closes,[]);
  a.full([catalog(rows([S]))],{req:pre,seq:4});
  assert.deepEqual(seen.closes,[],'coalesced pre-close omission is not evidence');
  await until(()=>seen.closes.length===1,'normal close deadline');
  assert.deepEqual(seen.closes.map(e=>[e.uid,e.outcome]),[[uid('A'),'timeout']]);
  a.receive('close_session_result',{req_id:close.reqId,ok:true});
  a.full([catalog(rows([S]))],{seq:5});
  assert.equal(seen.closes.length,1);
  const retired=a.onmessage; a.drop();
  await until(()=>ws.forHost('A').length===2,'automatic same-client reconnect');
  const newSocket=ws.last('A');newSocket.open();newSocket.accept();
  newSocket.delta({remove:[R],seq:77});
  assert.ok(newSocket.of('list').length>=2,'unbased first delta forces full resync');
  newSocket.full(initial,{seq:1});
  retired?.({data:encodeControl('listing',{req_id:1,seq:200,workspaces:[]})});
  assert.ok(dm.agent(uid('A')));
  assert.ok(dm.agent(uid('B')));
});
