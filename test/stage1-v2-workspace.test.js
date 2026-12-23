import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../src/lib/workspaceLayout.js';
import * as drag from '../src/lib/tabDrag.js';

const leaf = (uid) => ({ kind: 'leaf', uid });
const split = (first, second, ratio = .5, axis = 'x') => ({ kind: 'split', axis, ratio, first, second });
const shared = '/tmp/tmux-1000/qa\x1f%0';
const A = `A::${shared}`, B = `B::${shared}`, A2 = 'A::new-socket\x1f%9';
const C = 'A::opaque:third', D = 'B::opaque:fourth', E = 'A::opaque:fifth';
const area = { x: 0, y: 0, w: 900, h: 500 };
const owned = (s) => s.tabs.map(t => w.getLeaves(t.root));
const getTab = (s, id) => s.tabs.find(t => t.id === id);
const active = s => getTab(s, s.activeTabId);
const tab = (id, root, focus = w.getLeaves(root)[0] ?? null, extra = {}) =>
  ({ id, uid: id, name: id, root, activeUid: focus, pinned: false, isBlank: !root, isCustomTitle: true, ...extra });
const state = (tabs, activeTabId) => w.createMultiWorkspace({ tabs, activeTabId });
function frozen(x) {
  if (x && typeof x === 'object' && !Object.isFrozen(x)) {
    for (const value of Object.values(x)) frozen(value);
    Object.freeze(x);
  }
  return x;
}

// Calls existing exports directly on the exact base; these failures are not import failures.
test('W1 existing open: when a shared UID is already active-tab-owned, stay in that tab', () => {
  const s = frozen(state([tab('earlier', leaf(A), A, { pinned: true }), tab('active', split(leaf(B), leaf(A)), B)], 'active'));
  const next = w.smartOpenSession(s, A, { gesture: 'single' });
  assert.deepEqual([next.activeTabId, active(next).activeUid, next.previewUid], ['active', A, null]);
  assert.deepEqual(owned(next), owned(s));
});

test('W1 existing action: three ephemeral previews followed by double-open insert one regular tab after pinned prefix', () => {
  const s = frozen(state([tab('pin', leaf(B), B, { pinned: true }), tab('host', leaf(A)), tab('other', leaf(C))], 'host'));
  let next = s;
  for (const uid of [D, E, D]) {
    next = w.smartOpenSession(next, uid);
    assert.equal(next.previewUid, uid);
    assert.deepEqual(next.tabs, s.tabs, 'preview never mutates durable focus, title, membership or order');
  }
  const p = frozen(next);
  next = w.smartOpenSession(p, D, { gesture: 'double', tabId: 'resident' });
  assert.deepEqual(next.tabs.map(t => [t.id,t.pinned]), [['pin',true],['resident',false],['host',false],['other',false]]);
  assert.deepEqual([next.activeTabId, active(next).activeUid, next.previewUid], ['resident', D, null]);
  assert.deepEqual(owned(next), [[B],[D],[A],[C]]);
  assert.deepEqual(owned(w.smartOpenSession(next, D, { gesture:'double', tabId:'never' })), owned(next));
});

test('W1/C2 existing close/open: neighbor index, explicit +, implicit last-close, explicit remote-empty', () => {
  const s = state([tab('left',leaf(A)), tab('middle',leaf(B)), tab('right',leaf(C))], 'middle');
  assert.equal(w.closeWorkspaceTab(s, 'middle').activeTabId, 'right');
  assert.equal(w.closeWorkspaceTab(w.switchWorkspaceTab(s, 'right'), 'right').activeTabId, 'middle');
  const blank = w.createWorkspaceTab(s, { id: 'intentional' });
  const opened = w.smartOpenSession(blank, D, { gesture: 'double', tabId: 'not-used' });
  assert.equal(opened.activeTabId, 'intentional');
  assert.deepEqual(w.getLeaves(active(opened).root), [D]);
  assert.equal(opened.tabs.length, s.tabs.length + 1);
  const removed = w.removeSessionFromWorkspace(s, B);
  assert.equal(active(removed).root, null);
  const lastClosed = w.closeWorkspaceTab(state([tab('one', leaf(A))], 'one'), 'one');
  assert.equal(active(lastClosed).isImplicitBlank, true, 'closing last Tab must leave a distinguishable implicit blank');
  const relaunched = w.deserializeWorkspace(w.serializeWorkspace(lastClosed));
  assert.equal(active(relaunched).isImplicitBlank, true, 'a persisted implicit blank must stay eligible to fill on relaunch');
  assert.equal(active(blank).isImplicitBlank ?? false, false);
  assert.equal(active(removed).isImplicitBlank ?? false, false);
});

test('W3 existing pane-close action: preview dismisses, last leaf remains, no owners silently lost', () => {
  const s = state([tab('shared',leaf(A)),tab('other',split(leaf(B),leaf(A)),A)], 'shared');
  const preview = w.smartOpenSession(s,E);
  assert.equal(w.closeWorkspacePane(preview,E).previewUid,null, 'local pane close exits the ephemeral lane');
  assert.deepEqual(owned(w.closeWorkspacePane(s,A)),[[A],[B,A]], 'local pane close cannot empty the last durable leaf');
});

test('B3 existing serializer preserves exact owned bindings across v2 reload and never serializes foreign data; the preview is kept apart from them', () => {
  const s = w.smartOpenSession(state([tab('durable', leaf(A))], 'durable'), E);
  const a = { uid:A, deviceId:'A', cwd:'/mnt/c/QA/Deep', name:'Exact Name' };
  const rest = { uid:E, deviceId:'A', cwd:'/different', name:'ephemeral' };
  const json = w.serializeWorkspace({ ...s, sessionBindings:[a, rest], payload:'must-not-save', input:'private' });
  const saved = JSON.parse(json);
  assert.deepEqual(saved.sessionBindings, [a], 'real v2 artifact should be sufficient to recover after ref drift');
  assert.equal(saved.previewUid, E);
  assert.equal(saved.payload, undefined);
  assert.equal(saved.input, undefined);
  const loaded = w.deserializeWorkspace(json);
  assert.deepEqual(loaded.sessionBindings, [a]);
  assert.equal(loaded.previewUid, E);
  assert.deepEqual(owned(loaded), [[A]]);
});

test('B3 legacy blank has no inferred auto-fill permission; invalid optional entries do not erase any valid layout', () => {
  const original = state([tab('tab-legacy', null),tab('valid',split(leaf(A),leaf(B),.31), B)], 'tab-legacy');
  const raw = JSON.parse(w.serializeWorkspace(original));
  for (const t of raw.tabs) delete t.isImplicitBlank;
  const valid = { uid:B, deviceId:'B', cwd:'/safe/name', name:'B' };
  raw.sessionBindings = [null, { ...valid, uid:A, cwd:'relative' }, { ...valid, uid:E }, { ...valid, uid:A, deviceId:'B' }, valid, valid];
  const result = w.deserializeWorkspace(JSON.stringify(raw));
  assert.deepEqual(owned(result), [[],[A,B]]);
  assert.equal(active(result).isImplicitBlank ?? false, false);
  const bindings = result.sessionBindings ?? [];
  assert.ok(bindings.length <= 1, 'malformed, orphan and duplicate optional bindings must not survive');
  for (const entry of bindings) assert.deepEqual(entry,valid);
});

function row(uid, cwd = '/mnt/c/QA/Deep', name = 'Exact Name') {
  const i = uid.indexOf('::');
  return { uid, deviceId:uid.slice(0,i), ref:uid.slice(i+2), cwd, name };
}
function reconcile(s, host, rows, { selected = ['A','B'], live = rows.map(r=>r.uid), pending = [] } = {}) {
  return w.reconcileWorkspaceListing(frozen(s),host,frozen(rows), {
    selectedDeviceIds:new Set(selected),liveUids:new Set(live),pendingCloseUids:new Set(pending),
  });
}

test('frozen workspace seams export callable reducers and projection', () => {
  for (const fn of ['reconcileWorkspaceListing','addSessionToActiveTab','projectResidentRects']) assert.equal(typeof w[fn], 'function', fn);
  assert.equal(typeof drag.resolveWorkspaceDrop, 'function', 'resolveWorkspaceDrop');
});

const hasListing = typeof w.reconcileWorkspaceListing === 'function';
test('B1/B2 exact trust → one soft replacement in all positions with same-host/full-directory identity', { skip:!hasListing }, () => {
  const s = state([tab('pinned',split(leaf(A),leaf(B),.31), A,{pinned:true}),tab('second',split(leaf(C),leaf(A),.62,'y'), A)],'pinned');
  const {state: learned} = reconcile(s,'A',[row(A,'C:\\QA\\Deep'),row(C,'/other', 'Other')],{live:[A,B,C]});
  assert.deepEqual(learned.sessionBindings.find(x=>x.uid===A), {uid:A,deviceId:'A',cwd:'/mnt/c/QA/Deep',name:'Exact Name'});
  const result = reconcile(learned,'A',[row(A2),row(C,'/other','Other')],{live:[A2,B,C]});
  assert.deepEqual(result.state.tabs.map(t=>[t.id,t.name,t.pinned,t.activeUid,t.root.ratio]), [['pinned','pinned',true,A2,.31],['second','second',false,A2,.62]]);
  assert.deepEqual(owned(result.state),[[A2,B],[C,A2]]);
  assert.deepEqual(w.getLeaves(result.state.root),[A2,B]);
  assert.equal(result.autoOpenUid,null, 'a rebound visible leaf is already live');
  assert.deepEqual(result.state.sessionBindings.find(x=>x.uid===A2),{uid:A2,deviceId:'A',cwd:'/mnt/c/QA/Deep',name:'Exact Name'});
  assert.equal(result.state.sessionBindings.some(x=>x.uid===A),false);
  assert.deepEqual(owned(s),[[A,B],[C,A]]);
});

test('B1/B2 refuses ambiguity, exact ownership stealing, pending closes, cross-hosts and invalid or old tuples', { skip:!hasListing }, () => {
  const s = state([tab('main', leaf(A)),tab('side',leaf(C))],'main');
  const {state: known} = reconcile(s,'A',[row(A),row(C,'/other','Other')]);
  const lists = [
    [row(A2),row(E)], [row(A2),row(A,'/renamed','Changed')], [row(A2,'/tmp/Deep')],
    [row(A2,'/mnt/c/qa/Deep')], [row(A2,undefined,'exact name')], [row(A2,'../QA/Deep')],
    [row(A2,'\\\\other\\share\\QA')], [row(A2,undefined,'')], [row(C)], [],
  ];
  for (const rows of lists) assert.deepEqual(owned(reconcile(known,'A',rows).state),[[A],[C]], JSON.stringify(rows));
  assert.deepEqual(owned(reconcile(known,'B',[row(B)]).state),[[A],[C]]);
  for (const pending of [[A],[A2]]) assert.deepEqual(owned(reconcile(known,'A',[row(A2)],{pending}).state),[[A],[C]]);
  const ambiguousOwners = reconcile(s,'A',[row(A),row(C)]).state;
  assert.deepEqual(owned(reconcile(ambiguousOwners,'A',[row(A2)]).state),[[A],[C]]);
  const renamed = reconcile(known,'A',[row(A,'/renamed','Changed')]).state;
  assert.deepEqual(owned(reconcile(renamed,'A',[row(A2)]).state),[[A],[C]],'exact rename must invalidate prior binding');
  const invalidated = reconcile(known,'A',[row(A,'/mnt/c/QA/Deep','')]).state;
  assert.deepEqual(owned(reconcile(invalidated,'A',[row(A2)]).state),[[A],[C]],'unusable exact name cannot leave an old soft-match key');
  const dupWire = reconcile(known,'A',[row(A2),row(A2)]).state;
  assert.deepEqual(owned(dupWire),[[A2],[C]],'identical listed ref is one distinct replacement');
});

test('W2 reconciles before navigation; only implicit blanks and eligible host first-in-wire-order may auto-open', { skip:!hasListing }, () => {
  const wire = [row(C,'/z','zzz'),row(A,'/a','aaa')];
  const implicit = w.createMultiWorkspace();
  assert.equal(reconcile(implicit,'A',wire).autoOpenUid,C);
  assert.equal(reconcile(implicit,'A',wire,{selected:['B']}).autoOpenUid,null);
  assert.equal(reconcile(implicit,'A',[]).autoOpenUid,null);
  const explicit = w.createWorkspaceTab(implicit,{id:'explicit'});
  assert.equal(reconcile(explicit,'A',wire).autoOpenUid,null);
  const missing = state([tab('keep',leaf(B))],'keep');
  assert.equal(reconcile(missing,'A',wire).autoOpenUid,null,'wait for still-selected B');
  const { state: unaltered, autoOpenUid } = reconcile(missing,'A',wire,{selected:['A']});
  assert.equal(autoOpenUid,C);
  assert.deepEqual(owned(unaltered),[[B]]);
  assert.deepEqual(owned(w.smartOpenSession(unaltered,autoOpenUid)),[[B]],'same tree: candidate is a preview');
  assert.equal(reconcile(missing,'A',wire,{selected:['A','B'],live:[B,C,A]}).autoOpenUid,null,'visible live UID wins');
});

test('W3 add shares against the durable focus under preview, obeys accept/no-fit, and local close leaves other owner', { skip:typeof w.addSessionToActiveTab !== 'function' }, () => {
  const s = frozen(w.smartOpenSession(state([tab('source',leaf(B)),tab('target',split(leaf(A),leaf(C),.4,'y'),C)],'target'),D));
  const denied = w.addSessionToActiveTab(s,B,()=>false);
  assert.deepEqual(denied,s);
  const accepted = w.addSessionToActiveTab(s,B,root => w.findLeaf(root,B) !== null);
  assert.deepEqual(owned(accepted),[[B],[A,C,B]]);
  assert.equal(accepted.previewUid,null);
  assert.equal(active(accepted).activeUid,B);
  assert.equal(accepted.tabs[0].root,s.tabs[0].root);
  assert.deepEqual(w.addSessionToActiveTab(accepted,B,()=>true),accepted);
  const removedLocally = w.closeWorkspacePane(accepted,B);
  assert.deepEqual(owned(removedLocally),[[B],[A,C]]);
  assert.deepEqual(owned(w.closeWorkspacePane(w.switchWorkspaceTab(removedLocally,'source'),B)),[[B],[A,C]],'last durable pane not removable');
  assert.deepEqual(owned(w.closeWorkspacePane(s,D)),owned(s),'local preview dismissal only');
  const blank = w.createWorkspaceTab(s,{id:'blank'});
  assert.deepEqual(owned(w.addSessionToActiveTab(blank,B,()=>true)),[[B],[A,C],[B]]);
});

test('W4 hidden prewarm uses first owner, visible rect overrides and projection deduplicates by full UID', { skip:typeof w.projectResidentRects !== 'function' }, () => {
  const tabs = frozen([tab('first',split(leaf(A),leaf(B),.30)),tab('later',leaf(A)),tab('third',leaf(C))]);
  const hidden = w.projectResidentRects(tabs,tabs[2].root,area);
  const first = w.projectLayout(tabs[0].root,area).panes;
  assert.deepEqual(hidden.get(A),first[A]);
  assert.deepEqual(hidden.get(B),first[B]);
  assert.deepEqual(hidden.get(C),area);
  const visible = w.projectResidentRects(tabs,tabs[1].root,area);
  assert.deepEqual(visible.get(A),area);
  assert.deepEqual([...visible.keys()].sort(),[A,B,C].sort());
  assert.deepEqual(w.projectResidentRects(tabs,leaf(D),area).get(D),area,'preview intent is also a projected stream owner');
});

const dropOpts = { liveUids:new Set([A,B,C,D,E]), accepting:()=>true };
const drop = (s,source,hit,options) => drag.resolveWorkspaceDrop(frozen(s),source,hit,{...dropOpts,...options});
test('G1/G2 real focused UID handoff, refusals, r1 active-tab replacement, r2 pin classes', { skip:typeof drag.resolveWorkspaceDrop !== 'function' }, () => {
  const s = state([tab('pin',leaf(D),D,{pinned:true}),tab('destination',leaf(A)),tab('source',split(leaf(C),leaf(B)),B),tab('fourth',leaf(E))],'destination');
  const head = {kind:'tab',tabId:'source'};
  const hit = {kind:'stage',targetUid:A,edge:'right'};
  const good = drop(s,head,hit);
  assert.deepEqual(owned(good),[[D],[A,B],[C,B],[E]]);
  assert.equal(active(good).activeUid,B);
  assert.equal(good.tabs[2].root,s.tabs[2].root);
  const no = [
    [head,{kind:'none'}], [head,{...hit,targetUid:null}], [head,hit,{stale:true}], [head,hit,{accepting:()=>false}],
    [head,hit,{liveUids:new Set([A,C,D])}], [{...head,tabId:'destination'},hit], [{...head,tabId:'gone'},hit],
    [head,{...hit,targetUid:B}], [head,{kind:'strip',toIndex:0}],
  ];
  for (const [source,target,options] of no) assert.deepEqual(drop(s,source,target,options),s);
  const moved = drop(good,head,{...hit,edge:'left'});
  assert.deepEqual(owned(moved),[[D],[B,A],[C,B],[E]],'already in destination means move, not duplicate');
  const strip = {kind:'strip',toIndex:0};
  const r1 = drop(s,{kind:'agent',uid:B},strip);
  assert.deepEqual(owned(r1),[[D],[B],[C,B],[E]],'header under card does not become destination');
  assert.equal(r1.activeTabId,'destination');
  assert.deepEqual(drop(s,{kind:'agent',uid:B},strip,{stale:true}),s);
  const r2 = drop(s,head,{kind:'strip',toIndex:3});
  assert.deepEqual(r2.tabs.map(t=>t.id),['pin','destination','fourth','source']);
  assert.equal(r2.activeTabId,'destination');
  const blank = w.createWorkspaceTab(s,{id:'blank'});
  assert.deepEqual(owned(drop(blank,head,{kind:'stage',targetUid:null,edge:'full'})).at(-1),[B]);
});

// Imports optional only on the historical base, with required ABI assertions above/below.
const optional = async path => import(path).catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND' && e.url === new URL(path,import.meta.url).href) return {};
  throw e;
});
const intents = await optional('../src/lib/workspaceIntents.js');
const geometry = await optional('../src/term/workspaceGrid.js');

test('frozen sidebar/new-agent and grid seams export callable reducers', () => {
  for (const fn of ['resolveSidebarSelection','resolveNewAgentAnchor','isNewAgentShortcut']) assert.equal(typeof intents[fn],'function',fn);
  assert.equal(typeof geometry.settledWorkspaceResize,'function');
});

test('H3 exact visible Agent retention, virtual Space permanence, and irreversible fallback until click', {skip:!intents.resolveSidebarSelection}, () => {
  const choose = intents.resolveSidebarSelection;
  const as = 'A::/QA', bs = 'B::/QA';
  const selected = frozen({spaceKey:as,agentUid:A});
  assert.deepEqual(choose(selected,new Set([as,bs]),new Set([A,B])),selected);
  assert.deepEqual(choose(selected,new Set([as,bs]),new Set([B])),{spaceKey:as,agentUid:null},'row-only filter retains the Space');
  const fallback = choose(selected,new Set([bs]),new Set([B]));
  assert.deepEqual(fallback,{spaceKey:'all',agentUid:null});
  assert.deepEqual(choose(fallback,new Set([as,bs]),new Set([A,B])),fallback);
  assert.deepEqual(choose({spaceKey:'fav',agentUid:null},new Set(),new Set([A])),{spaceKey:'fav',agentUid:null});
});

test('K1 exact anchored Ctrl+N eligibility and selected-space semantics', {skip:!intents.isNewAgentShortcut || !intents.resolveNewAgentAnchor}, () => {
  const yes = {key:'n',ctrlKey:true,altKey:false,shiftKey:false,metaKey:false,repeat:false,isComposing:false,keyCode:78,editing:false,modal:false};
  assert.equal(intents.isNewAgentShortcut(yes),true);
  assert.equal(intents.isNewAgentShortcut({...yes,key:'N'}),true);
  for (const key of ['altKey','shiftKey','metaKey','repeat','isComposing','editing','modal']) assert.equal(intents.isNewAgentShortcut({...yes,[key]:true}),false,key);
  assert.equal(intents.isNewAgentShortcut({...yes,keyCode:229}),false);
  assert.equal(intents.isNewAgentShortcut({...yes,key:'t'}),false);
  assert.equal(intents.isNewAgentShortcut({...yes,ctrlKey:false}),false);
  // A sidebar row is a directory, whichever host each session is on (win:diff/session/choice).
  const here = '/QA',there = '/other';
  const rows = frozen([{...row(B),spaceKey:here},{...row(A),spaceKey:here},{...row(C),spaceKey:there}]);
  const anchor = (space,uid) => intents.resolveNewAgentAnchor(space,uid,rows)?.uid ?? null;
  assert.equal(anchor(here,A),A,'the session in use, also on the second host');
  assert.equal(anchor(here,C),B,'else the first one of the row');
  assert.equal(anchor(there,A),C);
  assert.equal(anchor('all',A),A);
  assert.equal(anchor('fav',B),B);
  assert.equal(anchor('all',A2),null);
  assert.equal(anchor('/gone',B),null);
});

test('D1 settled gate suppresses preview/cancel, unchanged, unready/unsubscribed/remote-owned or invalid grids', {skip:!geometry.settledWorkspaceResize}, () => {
  const eligible = frozen({phase:'settled',ready:true,subscribed:true,desktopOwns:true,lastSent:{rows:24,cols:80},next:{rows:24,cols:81}});
  assert.deepEqual(geometry.settledWorkspaceResize(eligible),eligible.next);
  for (const override of [{phase:'preview'},{phase:'cancel'},{ready:false},{subscribed:false},{desktopOwns:false},{next:{rows:24,cols:80}},{next:{rows:0,cols:81}},{next:{rows:24.5,cols:81}},{lastSent:null},{next:null}]) {
    assert.equal(geometry.settledWorkspaceResize({...eligible,...override}),null,JSON.stringify(override));
  }
});

test('V2R 4c/B3: last local owner removal clears the in-memory binding, not merely the saved projection', () => {
  const a = { uid:A,deviceId:'A',cwd:'/qa',name:'A' }, b = { uid:B,deviceId:'B',cwd:'/qa',name:'B' };
  const s=frozen({...state([tab('shared',leaf(A)),tab('mixed',split(leaf(A),leaf(B)),B)],'mixed'),sessionBindings:[a,b]});
  const sharedStill=w.closeWorkspaceTab(s,'shared');
  assert.deepEqual(owned(sharedStill),[[A,B]]);
  assert.deepEqual(sharedStill.sessionBindings,[a,b],'closing a non-last owner cannot forget the binding');
  const paneGone=w.closeWorkspacePane(sharedStill,A);
  const separate=frozen({...state([tab('last-A',leaf(A)),tab('keep-B',leaf(B))],'keep-B'),sessionBindings:[a,b]});
  const tabGone=w.closeWorkspaceTab(separate,'last-A');
  for (const next of [paneGone,tabGone]){
    assert.deepEqual(owned(next),[[B]]);
    assert.deepEqual(JSON.parse(w.serializeWorkspace(next)).sessionBindings,[b], 'ABI on disk still filters ownerless bindings');
  }
  assert.deepEqual({pane:paneGone.sessionBindings,tab:tabGone.sessionBindings},{pane:[b],tab:[b]},
    'both in-memory reducer paths must forget A immediately; binding cannot survive until serialization/later catalog');
  assert.deepEqual(s.sessionBindings,[a,b]);
});
