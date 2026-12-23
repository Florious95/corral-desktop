import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture,expand,hosts,spaceRows,space } from './stage1-app-fixture.js';
import { R,uid,rows,catalog } from './stage1-v2-wire-fixture.js';

const load=()=>import('../src/lib/branchWorkspace.js');

test('a name is a branch workspace when any slash-separated part is branch or feature, or starts with branch- or feature-',async()=>{
  const {isBranchWorkspace}=await load();
  for(const name of ['Feature-login','branch','feature/main','a\\branch-1','BRANCH','main/feature','x/Feature-1/y'])
    assert.equal(isBranchWorkspace(name),true,name);
  for(const name of ['main','branches','my-feature','features/main','feature_login','mybranch-1'])
    assert.equal(isBranchWorkspace(name),false,name);
});
test('a value that is not a non-empty string is not a branch workspace',async()=>{
  const {isBranchWorkspace}=await load();
  for(const value of ['',null,undefined,7,{},['branch']])assert.equal(isBranchWorkspace(value),false);
});
test('real directory rows show the branch or folder icon by their last path part, not by a disambiguated label',async t=>{
  const f=await fixture(t);
  const dirs=['/r/Feature-login','/r/main','/a/feature/main','/x/feature','/y/feature','/feature/app'];
  f.auth('A',dirs.map((cwd,i)=>catalog(rows([`${R}${i}`],cwd),cwd)));
  await f.catalogVisible(uid('A',`${R}5`));
  const labels=Object.fromEntries(f.side().spaces.map(s=>[s.cwd,s.name]));
  assert.equal(labels['/a/feature/main'],'feature/main','the clash really produced a two-part label');
  const icons=Object.fromEntries(spaceRows(f).map(row=>[row.props['data-space-key'],
    hosts(row.children,n=>n.props['data-space-icon']).map(n=>n.props['data-space-icon'])]));
  assert.deepEqual(icons,{all:[],fav:[],
    [space('A','/r/Feature-login')]:['branch'],[space('A','/r/main')]:['folder'],[space('A','/a/feature/main')]:['folder'],
    [space('A','/x/feature')]:['branch'],[space('A','/y/feature')]:['branch'],[space('A','/feature/app')]:['folder']});
});
test('a branch row draws the three-ended branch line icon at 15 px instead of the folder',async t=>{
  const f=await fixture(t);
  f.auth('A',[catalog(rows([R],'/r/branch'),'/r/branch')]);await f.catalogVisible(uid('A'));
  const row=spaceRows(f).find(x=>x.props['data-space-key']===space('A','/r/branch'));
  const svg=hosts(row.children,n=>n.type==='svg')[0];
  assert.equal(hosts([svg],n=>n.type==='circle').length,3);
  assert.deepEqual(hosts([svg],n=>n.type==='path').map(n=>n.props.d),['M6 7v10M6 12h3c4 0 7-1.8 7-4']);
  assert.deepEqual([svg.props.width,svg.props.height],[15,15]);
  const {GitBranchIcon,FolderIcon}=await import('../src/lib/icons.jsx');
  const [branch,folder]=[GitBranchIcon,FolderIcon].map(type=>expand({type,props:{size:15,stroke:'var(--icon)'}})[0]);
  assert.equal(svg.props.stroke,folder.props.stroke,'same colour as the folder icon');
  assert.equal(branch.props.viewBox,folder.props.viewBox);
});
