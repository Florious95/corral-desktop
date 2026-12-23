import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture,hosts,spaceRows,spaceMenu,pick,space } from './stage1-app-fixture.js';
import { R,S,CWD,OTHER,uid,rows,catalog,storage,until } from './stage1-v2-wire-fixture.js';

const load=()=>import('../src/lib/sidebarPins.js');
const KEY='corral.pinnedDirectories';

test('stored pins are accepted only as a list of non-empty strings, then deduplicated and sorted into a new list',async()=>{
  const {PINS_KEY,normalizePins}=await load();
  assert.equal(PINS_KEY,KEY);
  const stored=Object.freeze(['/b','/a','/b']);
  assert.deepEqual(normalizePins(stored),['/a','/b']);
  const sorted=['/a'];assert.notEqual(normalizePins(sorted),sorted);
  for(const bad of [null,undefined,'/a',{0:'/a'},['/a',''],['/a',1],[null]])assert.deepEqual(normalizePins(bad),[]);
});
test('setting a pin sorts into a new list, and returns the same list when there is nothing to change',async()=>{
  const {setPinned}=await load();
  const pins=Object.freeze(['/a','/c']);
  assert.deepEqual(setPinned(pins,'/b',true),['/a','/b','/c']);
  assert.deepEqual(setPinned(pins,'/a',false),['/c']);
  for(const args of [['/a',true],['/x',false],['',true],['',false]])assert.equal(setPinned(pins,...args),pins);
});
test('pinned directories come first; both groups sort by case-insensitive name, then path, then key',async()=>{
  const {orderSpaces}=await load();
  const s=(name,cwd=`/${name}`,key=`A::${cwd}`)=>Object.freeze({name,cwd,key});
  const names=(spaces,pins)=>orderSpaces(Object.freeze(spaces),Object.freeze(pins)).map(x=>x.name);
  assert.deepEqual(names([s('b'),s('A'),s('c')],['/c']),['c','A','b']);
  assert.deepEqual(names([s('b'),s('A'),s('c')],['/c','/b']),['b','c','A']);
  const same=[s('x','/2/x'),s('x','/1/x','B::/1/x'),s('X','/1/x','A::/1/x')];
  const keys=['A::/1/x','B::/1/x','A::/2/x'];
  assert.deepEqual(orderSpaces(same,[]).map(x=>x.key),keys);
  assert.deepEqual(orderSpaces([...same,s('z')],['/z']).slice(1).map(x=>x.key),keys,'an unrelated pin keeps their order');
});

/* Production App */
const DIRS=['/w/b','/w/A','/w/c'];
const dirCatalog=()=>DIRS.map((cwd,i)=>catalog(rows([`${R}${i}`],cwd),cwd));
const order=f=>spaceRows(f).map(x=>x.props['data-space-key']);
const keys=(...dirs)=>dirs.map(d=>space('A',d));
const saved=f=>JSON.parse(f.mem.getItem(KEY));
async function start(t,options={}) {
  const f=await fixture(t,options);
  const a=f.auth('A',dirCatalog());await f.catalogVisible(uid('A',`${R}2`));
  f.side().onSelect('all');
  return {f,a};
}
const toggle=(f,key,label)=>{pick(spaceMenu(f,key),label).onClick();f.run();};
const pinIcons=(f,key)=>hosts(spaceRows(f).find(x=>x.props['data-space-key']===key).children,
  n=>n.props['aria-label']==='已固定'||n.props.title==='已固定'||(n.type==='title'&&n.children.includes('已固定'))).length;

test('pinning from the directory menu moves the row up, marks and saves it, keeps the selection and tells no host',async t=>{
  const {f,a}=await start(t),c=space('A','/w/c');
  assert.deepEqual(order(f),['all','fav',...keys('/w/A','/w/b','/w/c')]);
  assert.deepEqual(spaceMenu(f,c).map(x=>x.label),['新建 Agent','固定']);
  f.side().onSelect('fav');const sent=a.sent.length;
  toggle(f,c,'固定');
  assert.deepEqual(order(f),['all','fav',...keys('/w/c','/w/A','/w/b')]);
  assert.deepEqual(saved(f),['/w/c']);
  assert.deepEqual([pinIcons(f,c),pinIcons(f,space('A','/w/A'))],[1,0]);
  assert.deepEqual(spaceMenu(f,c).map(x=>x.label),['新建 Agent','取消固定']);
  toggle(f,c,'取消固定');
  assert.deepEqual(order(f),['all','fav',...keys('/w/A','/w/b','/w/c')]);
  assert.deepEqual(saved(f),[]);
  assert.equal(f.side().selected,'fav');
  assert.equal(a.sent.length,sent);
});
test('the two virtual rows have no menu',async t=>{
  const {f}=await start(t);
  assert.ok(spaceMenu(f,space('A','/w/c')).some(x=>x.label==='固定'),'a real row does');
  f.lookup(f.ContextMenu).onClose();
  for(const key of ['all','fav'])assert.equal(spaceMenu(f,key),null);
});
test('saved pins apply at start and bottom-up order puts them right above favourites',async t=>{
  const data=storage();data.setItem(KEY,JSON.stringify(['/w/c']));data.setItem('corral.sidebarOrder',JSON.stringify('bottomUp'));
  const {f}=await start(t,{data});
  assert.deepEqual(order(f),[...keys('/w/b','/w/A','/w/c'),'fav','all']);
  assert.ok(spaceMenu(f,space('A','/w/c')).some(x=>x.label==='取消固定'));
});
test('a stale menu applies the state it promised and never flips it back',async t=>{
  const {f}=await start(t),c=space('A','/w/c');
  const pin=pick(spaceMenu(f,c),'固定');
  toggle(f,c,'固定');pin.onClick();f.run();
  assert.deepEqual(saved(f),['/w/c']);
  const unpin=pick(spaceMenu(f,c),'取消固定');
  toggle(f,c,'取消固定');unpin.onClick();f.run();
  assert.deepEqual(saved(f),[]);
});
test('the same path on two hosts stays two rows that pin and unpin together',async t=>{
  const {f}=await start(t);
  f.auth('B',[catalog(rows([R],'/w/c'),'/w/c')]);await f.catalogVisible(uid('B'));
  const both=[space('A','/w/c'),space('B','/w/c')];
  toggle(f,both[0],'固定');
  assert.deepEqual(order(f).slice(2,4),both);
  assert.deepEqual(both.map(key=>pinIcons(f,key)),[1,1]);
  toggle(f,both[1],'取消固定');
  assert.deepEqual(both.map(key=>pinIcons(f,key)),[0,0]);
  assert.deepEqual(saved(f),[]);
});
test('a drive path is pinned under its mounted path',async t=>{
  const f=await fixture(t);
  f.auth('A',[catalog(rows([R],'C:\\w\\x'),'C:\\w\\x')]);await f.catalogVisible(uid('A'));
  toggle(f,f.side().spaces[0].key,'固定');
  assert.deepEqual(saved(f),['/mnt/c/w/x']);
});
test('a pin outlives its last session and the directory returns pinned',async t=>{
  const {f,a}=await start(t),c=space('A','/w/c');
  toggle(f,c,'固定');
  a.delta({remove:[`${R}2`]});await until(()=>!f.side().spaces.some(s=>s.key===c),'directory left');
  assert.deepEqual(saved(f),['/w/c']);
  a.delta({add:rows([`${R}2`],'/w/c')});await f.catalogVisible(uid('A',`${R}2`));
  assert.equal(order(f)[2],c);
});
test('unreadable saved pins mean no pins, and pinning still works',async t=>{
  for(const raw of ['not json','{}','["/w/c",""]','["/w/c",1]',null]) {
    await t.test(String(raw),async t=>{
      const data=storage();
      if(raw===null){const get=data.getItem;data.getItem=key=>{if(key===KEY)throw new Error('denied');return get(key);};}
      else data.setItem(KEY,raw);
      const {f}=await start(t,{data});
      assert.deepEqual(order(f),['all','fav',...keys('/w/A','/w/b','/w/c')]);
      toggle(f,space('A','/w/b'),'固定');
      assert.deepEqual(order(f)[2],space('A','/w/b'));
    });
  }
});
test('when saving fails the pin still holds for this run and nothing is announced',async t=>{
  const data=storage(),set=data.setItem;
  data.setItem=(key,value)=>{if(key===KEY)throw new Error('quota');set(key,value);};
  const {f}=await start(t,{data});
  const toast=f.lookup(f.Toast).message;
  toggle(f,space('A','/w/c'),'固定');
  assert.equal(order(f)[2],space('A','/w/c'));
  assert.equal(f.lookup(f.Toast).message,toast);
});
