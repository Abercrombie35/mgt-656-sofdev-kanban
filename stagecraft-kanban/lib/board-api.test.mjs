import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {seed} from './seed.mjs';
import {fakeGithub} from './fake-github.mjs';
import handler from '../api/board.mjs';

function call(method,body,{login='teammate',origin='https://board.example'}={}){
  const session=Buffer.from(JSON.stringify({login,exp:Date.now()+60000})).toString('base64url');
  const mac=createHmac('sha256',process.env.SESSION_SECRET).update(session).digest('base64url');
  return handler.fetch(new Request('https://board.example/api/board',{method,
    headers:{...(login?{cookie:'board_session='+session+'.'+mac}:{}),origin,'content-type':'application/json'},
    body:body&&JSON.stringify(body)}));
}
test('signed-in collaborator reads, adds and moves through the shared store',async()=>{
  const github=fakeGithub(seed);
  const loaded=await (await call('GET')).json();
  assert.equal(loaded.stories.length,seed.length);
  assert.equal(loaded.revision,'sha-0');
  const added=await (await call('POST',{type:'add',revision:'sha-0',card:{title:'New',detail:'Story',points:3,stage:'ready'}})).json();
  const card=added.stories.at(-1);
  assert.equal(card.createdByName,'Test Person');
  assert.equal(card.createdByLogin,'teammate');
  assert.equal(card.issuePending.actor,'teammate');
  assert.match(card.issuePending.signature,/^[\w-]{43}$/);
  assert.equal(added.syncStatus,'not-configured');
  const moved=await call('POST',{type:'move',revision:added.revision,id:card.id,stage:'done'});
  assert.equal((await moved.json()).stories.at(-1).stage,'done');
  assert.deepEqual(github.commits,['Update board by @teammate','Update board by @teammate']);
  assert.equal(github.stories.at(-1).stage,'done');
});
test('rejects missing sessions, non-collaborators, other origins, stale revisions and invalid cards',async()=>{
  const github=fakeGithub(seed);
  assert.equal((await call('GET',null,{login:null})).status,401);
  assert.equal((await call('GET',null,{login:'stranger'})).status,403);
  const move={type:'move',revision:'sha-0',id:'google',stage:'done'};
  assert.equal((await call('POST',move,{origin:'https://elsewhere.example'})).status,403);
  assert.equal((await call('POST',{...move,revision:'old'})).status,409);
  assert.equal((await call('POST',{...move,stage:'bad'})).status,400);
  assert.equal((await call('POST',{type:'edit',revision:'sha-0',id:'google',card:{title:'',detail:'',points:1,stage:'done'}})).status,400);
  assert.deepEqual(github.commits,[]);
});
