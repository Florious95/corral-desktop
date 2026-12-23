import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture,leaf,tab,setup,sleep,evt,agentMenu } from './stage1-app-fixture.js';
import { R,uid,rows,catalog,storage } from './stage1-v2-wire-fixture.js';
import { elements } from './stage1-v2-component-fixture.js';

/* Controller, on fake timers */
async function controller(t,state={}) {
  const {createSidebarPeek}=await import('../src/lib/sidebarPeek.js');
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const s={can:true,busy:false,inside:false,calls:[],...state};
  s.peek=createSidebarPeek({canOpen:()=>s.can,isBusy:()=>s.busy,isInside:()=>s.inside,onChange:open=>s.calls.push(open)});
  s.wait=ms=>{for(let i=0;i<ms;i++)t.mock.timers.tick(1);};
  s.leave=()=>{s.inside=false;s.peek.hover(false);s.peek.moved();};
  s.enter=()=>{s.inside=true;s.peek.moved();};
  s.opened=()=>{s.inside=true;s.peek.hover(true);s.wait(120);assert.equal(s.peek.open,true);return s;};
  return s;
}

test('the sidebar floats after 120 ms on the button, not sooner, and reports the change once',async t=>{
  const s=await controller(t,{inside:true});
  s.peek.hover(true);s.wait(119);
  assert.deepEqual([s.peek.open,s.calls],[false,[]]);
  s.wait(1);
  assert.deepEqual([s.peek.open,s.calls],[true,[true]]);
  s.peek.hover(true);s.wait(500);
  assert.deepEqual(s.calls,[true]);
});
test('sweeping across the button never floats the sidebar',async t=>{
  const s=await controller(t);
  s.peek.hover(true);s.wait(119);s.peek.hover(false);s.wait(1000);
  assert.deepEqual([s.peek.open,s.calls],[false,[]]);
});
test('nothing floats when floating is not allowed as the wait ends',async t=>{
  const s=await controller(t,{inside:true});
  s.peek.hover(true);s.wait(60);s.can=false;s.wait(1000);
  assert.deepEqual([s.peek.open,s.calls],[false,[]]);
});
test('leaving closes at 250 ms only when the pointer is really outside then',async t=>{
  const s=(await controller(t)).opened();
  s.leave();s.wait(249);assert.equal(s.peek.open,true);
  s.inside=true;s.wait(1000);
  assert.deepEqual(s.calls,[true],'back inside at the deadline keeps it');
  s.leave();s.wait(249);assert.equal(s.peek.open,true);
  s.wait(1);assert.deepEqual([s.peek.open,s.calls],[false,[true,false]]);
});
test('coming back inside starts a fresh 250 ms at the next exit',async t=>{
  const s=(await controller(t)).opened();
  s.leave();s.wait(200);s.enter();s.wait(20);s.leave();s.wait(249);
  assert.equal(s.peek.open,true);
  s.wait(1);assert.equal(s.peek.open,false);
});
for(const inside of [false,true]) {
  test(`while something holds it the sidebar stays, then within 0.5 s it ${inside?'stays under':'closes without'} the pointer without any move`,async t=>{
    const s=(await controller(t)).opened();
    s.busy=true;s.leave();s.wait(5000);
    assert.equal(s.peek.open,true);
    s.inside=inside;s.busy=false;s.wait(500);
    assert.deepEqual([s.peek.open,s.calls],[inside,inside?[true]:[true,false]]);
  });
}
test('close is immediate, cancels a pending float and reports only real changes',async t=>{
  const s=await controller(t,{inside:true});
  s.peek.close();s.peek.hover(true);s.wait(60);s.peek.close();s.wait(1000);
  assert.deepEqual([s.peek.open,s.calls],[false,[]]);
  s.peek.hover(false);s.opened();s.peek.close();
  assert.deepEqual([s.peek.open,s.calls],[false,[true,false]]);
  s.wait(1000);assert.deepEqual(s.calls,[true,false]);
});
test('after dispose no timer calls back',async t=>{
  const opening=await controller(t,{inside:true});
  opening.peek.hover(true);opening.peek.dispose();opening.wait(1000);
  assert.deepEqual(opening.calls,[]);
  t.mock.timers.reset();
  const closing=(await controller(t)).opened();
  closing.leave();closing.peek.dispose();closing.wait(1000);
  assert.deepEqual(closing.calls,[true]);
});

/* Production App, on real timers */
const A=uid('A'),B=uid('B');
const has=(name,cls)=>name.split(/\s+/).includes(cls);
async function start(t) {
  const data=storage();data.setItem('corral.collapsed','true');
  const f=await fixture(t,{data,nodes:true,layout:setup([tab('one',leaf(A))])});
  const a=f.auth('A',[catalog(rows([R]))]),b=f.auth('B',[catalog(rows([R]))]);
  await f.catalogVisible(A);await f.catalogVisible(B);
  const byClass=cls=>elements(f.run(),e=>typeof e.props.className==='string'&&has(e.props.className,cls))[0]?.props.className;
  const button=()=>elements(f.run(),e=>e.props['aria-label']==='展开侧栏')[0]?.props;
  return Object.assign(f,{a,b,button,
    floating:()=>has(byClass('app-left'),'is-floating'),
    rootCollapsed:()=>has(byClass('app-root'),'is-collapsed'),
    async hover(props={}) {
      assert.equal(typeof button()?.onPointerEnter,'function','the expand button notices the pointer');
      button().onPointerEnter({...evt(20,20),type:'pointerenter',buttons:0,pointerType:'mouse',...props});
      await sleep(220);
    },
    away() {
      button()?.onPointerLeave?.({...evt(800,400),type:'pointerleave',buttons:0,pointerType:'mouse'});
      for(const target of [f.win,f.doc])target.emit('pointermove',{...evt(800,400),type:'pointermove',buttons:0,pointerType:'mouse'});
    },
  });
}

test('floating changes neither layout, saved preference nor host traffic, and leaving takes it back',async t=>{
  const f=await start(t);
  const sent=()=>JSON.stringify([f.a.sent,f.b.sent]),layout=()=>JSON.stringify([f.dataOf(),JSON.parse(f.mem.getItem('corral.collapsed'))]);
  const before=[sent(),layout()];
  await f.hover();
  assert.deepEqual([f.floating(),f.rootCollapsed()],[true,true]);
  f.away();await sleep(120);
  assert.equal(f.floating(),true,'still there inside the grace period');
  await sleep(300);
  assert.deepEqual([f.floating(),f.rootCollapsed()],[false,true]);
  assert.deepEqual([sent(),layout()],before);
});
test('clicking the button while floating pins the sidebar open and saves that',async t=>{
  const f=await start(t);
  await f.hover();assert.equal(f.floating(),true);
  f.button().onClick(evt(20,20));
  assert.deepEqual([f.floating(),f.rootCollapsed(),f.side().collapsed],[false,false,false]);
  assert.equal(JSON.parse(f.mem.getItem('corral.collapsed')),false);
});
test('an inactive window neither floats the sidebar nor keeps it',async t=>{
  const f=await start(t);
  f.doc.hasFocus=()=>false;await f.hover();
  assert.equal(f.floating(),false);
  f.button().onPointerLeave({...evt(20,60),type:'pointerleave',buttons:0});
  f.doc.hasFocus=()=>true;await f.hover();
  assert.equal(f.floating(),true);
  f.doc.hasFocus=()=>false;f.win.emit('blur',{});await sleep(600);
  assert.equal(f.floating(),false);
});
for(const [what,open,close] of [
  ['a menu',f=>agentMenu(f,A),f=>f.lookup(f.ContextMenu).onClose()],
  ['a dialog',f=>f.side().onNewAgent(f.side().spaces[0].key),f=>f.lookup(f.NewAgentDialog).onCancel()],
]) {
  test(`${what} blocks floating, and holds a sidebar that already floats until it closes`,async t=>{
    const f=await start(t);
    open(f);f.run();await f.hover();
    assert.equal(f.floating(),false);
    f.button().onPointerLeave({...evt(20,60),type:'pointerleave',buttons:0});close(f);f.run();
    await f.hover();assert.equal(f.floating(),true);
    open(f);f.run();f.away();await sleep(700);
    assert.equal(f.floating(),true);
    close(f);f.run();await sleep(600);
    assert.equal(f.floating(),false,'re-judged without another pointer move');
  });
}
test('a pointer that arrives with a button held does not float the sidebar',async t=>{
  const f=await start(t);
  const held={...evt(300,20),buttons:1,pointerType:'mouse'};
  for(const target of [f.win,f.doc])target.emit('pointerdown',{...held,type:'pointerdown'});
  await f.hover({buttons:1});
  assert.equal(f.floating(),false);
  for(const target of [f.win,f.doc])target.emit('pointerup',{...held,type:'pointerup',buttons:0});
  f.button().onPointerLeave({...evt(20,60),type:'pointerleave',buttons:0});await f.hover();
  assert.equal(f.floating(),true);
});
