// The sidebar follows the visible session whether or not directory tracking is on;
// a manual choice stays until the user navigates. Driven through the production App.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture,leaf,tab,setup,space } from './stage1-app-fixture.js';
import { R,S,OTHER,uid,rows,catalog,storage } from './stage1-v2-wire-fixture.js';

const A=uid('A'),AS=uid('A',S),HERE=space('A'),THERE=space('A',OTHER);
const listing=()=>[catalog(rows([R])),catalog(rows([S],OTHER),OTHER)];

for(const tracking of ['false','true']) {
  test(`#204 cold start alignment, manual Space retention and tab switching with directory tracking ${tracking}`,async t=>{
    const data=storage();data.setItem('directoryTracking',tracking);
    const f=await fixture(t,{data,layout:setup([tab('one',leaf(A)),tab('two',leaf(AS))])});
    assert.equal(f.side().selected,'all','no directory is known before the listing arrives');
    const a=f.auth('A',listing());await f.catalogVisible(A);await f.catalogVisible(AS);
    assert.equal(f.side().selected,HERE,'the first listing aligns the restored session');

    f.side().onSelect(THERE);
    assert.equal(f.side().selected,THERE,'a manual directory click is kept');
    a.full([catalog(rows([R,`${R}9`])),listing()[1]]);await f.catalogVisible(uid('A',`${R}9`));
    assert.equal(f.side().selected,THERE,'a listing refresh does not snap back');

    f.bar().onSelectTab('tab-two');assert.equal(f.side().selected,THERE);
    f.side().onSelect(HERE);assert.equal(f.side().selected,HERE);
    f.bar().onSelectTab('tab-one');assert.equal(f.side().selected,HERE);
    f.bar().onSelectTab('tab-two');assert.equal(f.side().selected,THERE,'switching tabs aligns with the new session');
  });
}
