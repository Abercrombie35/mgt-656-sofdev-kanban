// Shared board storage: stories.json on the board-data branch, read and
// written through GitHub with its file revision, plus the issue-sync queue.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { seed } from './seed.mjs';
import { applyChange } from './model.mjs';
import { syncConfigured, openIssueService, queueIssue, desiredIssueState, matchingIssue, managedBody, reconcileIssues } from './live-issues.mjs';

const repo = 'Abercrombie35/mgt-656-sofdev-kanban';
const branch = 'board-data';
const path = 'stories.json';
export const config = () => {
  const { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, BOARD_GITHUB_TOKEN, SESSION_SECRET, APP_URL } = process.env;
  if (![GITHUB_CLIENT_ID,GITHUB_CLIENT_SECRET,BOARD_GITHUB_TOKEN,SESSION_SECRET,APP_URL].every(Boolean) ||
      SESSION_SECRET.length < 32 || !APP_URL.startsWith('https://')) throw new Error('Deployment setup incomplete.');
  return {clientId:GITHUB_CLIENT_ID, clientSecret:GITHUB_CLIENT_SECRET, token:BOARD_GITHUB_TOKEN, secret:SESSION_SECRET, origin:new URL(APP_URL).origin};
};
export const signature = (value,c) => createHmac('sha256',c.secret).update(value).digest('base64url');
export async function github(endpoint,token,options={}) {
  return fetch('https://api.github.com'+endpoint,{...options,headers:{
    Accept:'application/vnd.github+json', Authorization:`Bearer ${token}`,
    'X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json',...options.headers
  }});
}
export async function permission(login,c) {
  const res = await github(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,c.token);
  if(res.status===404) return false;
  if(!res.ok) throw new Error('Unable to verify repository membership.');
  return ['admin','write','maintain'].includes((await res.json()).permission);
}
export async function board(c) {
  const res = await github(`/repos/${repo}/contents/${path}?ref=${branch}`,c.token);
  if(res.status===404) {
    // Only fall back to seed when the data branch is known to exist.
    const ref=await github(`/repos/${repo}/branches/${branch}`,c.token);
    if(!ref.ok) throw new Error('Create the board-data branch before using the board.');
    return {stories:seed, revision:null};
  }
  if(!res.ok) throw new Error('Unable to load shared board.');
  const file=await res.json();
  const stories=JSON.parse(Buffer.from(file.content,'base64').toString('utf8'));
  if(!Array.isArray(stories)) throw new Error('Invalid board storage.');
  return {stories,revision:file.sha};
}
export class BoardConflict extends Error {}
export function pendingSignature(card,c){
  const {signature:ignored,...pending}=card.issuePending||{};
  return signature(JSON.stringify({
    id:card.id,title:card.title,detail:card.detail,stage:card.stage,
    issueNumber:pending.create?null:card.issueNumber||null,
    issueManaged:!!card.issueManaged,createdByName:card.createdByName||null,pending
  }),c);
}
export function verifiedPending(card,c){
  const signed=card?.issuePending?.signature;
  if(typeof signed!=='string')return false;
  const expected=pendingSignature(card,c);
  return signed.length===expected.length&&timingSafeEqual(Buffer.from(signed),Buffer.from(expected));
}
export async function saveBoard(c,current,stories,message){
  const data={message,branch,content:Buffer.from(JSON.stringify(stories,null,2)+'\n').toString('base64')};
  if(current.revision)data.sha=current.revision;
  const saved=await github(`/repos/${repo}/contents/${path}`,c.token,{method:'PUT',body:JSON.stringify(data)});
  if(saved.status===409||saved.status===422)throw new BoardConflict();
  if(!saved.ok)throw new Error('Unable to save changes to GitHub.');
  return {stories,revision:(await saved.json()).content.sha};
}
export async function syncBoard(c){
  let current=await board(c);
  if(!syncConfigured())return {...current,syncStatus:'not-configured'};
  // A short optimistic lease prevents overlapping pollers from both creating
  // an issue for the same card. Retrying finds its unique body marker.
  if(current.stories.some(s=>s.issuePending&&s.issueLease?.expires>Date.now()))return {...current,syncStatus:'pending'};
  const service=await openIssueService(c.token);
  let issues=await service.list();
  let stories=reconcileIssues(current.stories,issues);
  const pending=stories.find(s=>s.issuePending);
  if(!pending){
    if(JSON.stringify(stories)!==JSON.stringify(current.stories))
      current=await saveBoard(c,current,stories,'Synchronize StageCraft GitHub issues');
    return {...current,syncStatus:'synced'};
  }
  if(!verifiedPending(current.stories.find(s=>s.id===pending.id),c)||
     !await service.canWrite(pending.issuePending.actor))throw new Error('The pending edit was not made by an authorized source-repository collaborator.');
  const lease={id:randomUUID(),expires:Date.now()+90000};
  stories=stories.map(s=>s.id===pending.id?{...s,issueLease:lease}:s);
  current=await saveBoard(c,current,stories,'Claim StageCraft issue sync');
  try{
    let issue=matchingIssue(pending,issues);
    if(!issue){
      if(!pending.issuePending.create)throw new Error('Linked GitHub issue no longer exists.');
      issue=await service.create(pending);
    }
    const desired=desiredIssueState(stories,{...pending,issueNumber:issue.number});
    const patch={};
    if(pending.issuePending.state&&issue.state.toLowerCase()!==desired)patch.state=desired;
    if(pending.issueManaged&&pending.issuePending.content){
      if(issue.title!==pending.title)patch.title=pending.title;
      if(issue.body!==managedBody(pending))patch.body=managedBody(pending);
    }
    if(Object.keys(patch).length)issue=await service.update(issue.number,patch);
    issues=[...issues.filter(i=>i.number!==issue.number),issue];
    stories=stories.map(s=>{
      if(s.id!==pending.id)return s;
      const {issuePending,issueLease,...rest}=s;
      return {...rest,issueNumber:issue.number,issueState:issue.state};
    });
    stories=reconcileIssues(stories,issues);
    current=await saveBoard(c,current,stories,'Sync linked GitHub issue #'+issue.number);
    return {...current,syncStatus:stories.some(s=>s.issuePending)?'pending':'synced'};
  }catch(error){
    // Do not discard a pending operation on provider failure. Release its
    // lease if this revision still exists, so the next poll can retry.
    if(!(error instanceof BoardConflict)){
      try{await saveBoard(c,current,current.stories.map(s=>{
        if(s.id!==pending.id)return s;
        const {issueLease,...rest}=s;return rest;
      }),'Release failed issue sync lease');}catch{}
    }
    throw error;
  }
}
export async function saveAndSync(c,current,stories,message){
  let saved=await saveBoard(c,current,stories,message);
  if(!syncConfigured())return {...saved,syncStatus:'not-configured'};
  // Persist the board change first, then attempt the queued issue write
  // automatically on the server even if the browser closes.
  try{return await syncBoard(c);}
  catch(e){
    console.error('Automatic issue sync deferred:',e.message);
    try{saved=await board(c);}catch{}
    return {...saved,syncStatus:'pending'};
  }
}
export async function authorFor(login,c){
  const profile=await github('/users/'+encodeURIComponent(login),c.token);
  if(!profile.ok)return null;
  const name=(await profile.json()).name;
  return {name:typeof name==='string'&&name.trim()?name.trim().slice(0,200):'GitHub display name not set',login,createdAt:new Date().toISOString()};
}
export function stageChange(c,stories,change,login,author){
  const id=randomUUID();
  const next=queueIssue(stories,applyChange(stories,change,id,author),change,id,login);
  const changedId=change.type==='add'?id:change.id;
  return {id:changedId,stories:next.map(s=>s.id===changedId&&s.issuePending?{
    ...s,issuePending:{...s.issuePending,signature:pendingSignature(s,c)}
  }:s)};
}
