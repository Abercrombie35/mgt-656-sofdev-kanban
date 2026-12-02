import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {seed} from './seed.mjs';
import {fakeGithub} from './fake-github.mjs';
import handler from '../api/mcp.mjs';

const url='https://board.example/api/mcp';
let issued=0;
function configure(stories=seed,login='teammate'){
  const token='github_pat_TEST'+String(++issued).padStart(2,'0')+'x'.repeat(40);
  return {token,github:fakeGithub(stories,['teammate','second-writer'],{[token]:login})};
}
const send=(body,headers)=>handler.fetch(new Request(url,{method:'POST',
  headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...headers},body:JSON.stringify(body)}));
const post=(token,body)=>send(body,{authorization:'Bearer '+token});
const list={jsonrpc:'2.0',id:1,method:'tools/list',params:{}};
const tool=(name,args={})=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
async function connect(token){
  const client=new Client({name:'board-test',version:'1.0.0'});
  await client.connect(new StreamableHTTPClientTransport(new URL(url),{
    fetch:(target,init)=>handler.fetch(new Request(target,init)),
    requestInit:{headers:{authorization:'Bearer '+token}}
  }));
  return client;
}
const identityChecks=github=>github.calls.filter(c=>c.pathname==='/user').length;
const data=result=>JSON.parse(result.content[0].text);
const initialize={protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'board-test',version:'1.0.0'}};

test('requires a well-formed token that GitHub accepts',async()=>{
  const {token,github}=configure();
  for(const authorization of [undefined,'','Bearer','Bearer ','Basic '+token,token,'Bearer short','Bearer '+token+' extra','Bearer '+token+'!','Bearer '+'x'.repeat(256)]){
    const response=await send(tool('delete_card',{id:'google'}),authorization===undefined?{}:{authorization});
    assert.equal(response.status,401,String(authorization));
    assert.equal(response.headers.get('www-authenticate'),'Bearer');
  }
  assert.deepEqual(github.calls,[]);
  for(const unknown of [token+'x',token.slice(0,-1)]){
    const response=await post(unknown,list);
    assert.equal(response.status,401);
    assert.equal((await response.json()).error.message,'GitHub did not accept this token.');
  }
  assert.deepEqual(github.calls.map(c=>c.method+' '+c.pathname),['GET /user','GET /user']);
  github.tokens[token]='some-app[bot]';
  assert.equal((await post(token,list)).status,401);
  github.tokens[token]='teammate';
  const get=await handler.fetch(new Request(url,{headers:{authorization:'Bearer '+token}}));
  assert.equal(get.status,405);
  assert.equal((await post(token,list)).status,200);
  assert.deepEqual(github.commits,[]);
});

test('a valid token grants nothing without current write access to the Kanban repository',async()=>{
  const {token,github}=configure(seed,'stranger');
  for(const body of [list,tool('list_cards'),tool('move_card',{id:'google',stage:'done'})]){
    const response=await post(token,body);
    assert.equal(response.status,403);
    assert.equal((await response.json()).error.message,'Repository write access is required.');
  }
  const member=configure();
  assert.equal((await post(member.token,tool('list_cards'))).status,200);
  member.github.writers=[];
  assert.equal((await post(member.token,tool('move_card',{id:'google',stage:'done'}))).status,403);
  assert.deepEqual([...github.commits,...member.github.commits],[]);
});

test('answers 503 while GitHub cannot be reached',async t=>{
  t.mock.method(console,'error',()=>{});
  const {token,github}=configure();
  for(const outage of ['network',500,503]){
    github.outage=outage;
    const response=await post(token,tool('list_cards'));
    assert.equal(response.status,503,String(outage));
    assert.equal((await response.json()).error.message,'GitHub is unavailable. Try again shortly.');
  }
  github.outage=null;
  assert.equal((await post(token,tool('list_cards'))).status,200);
  github.outage='network';
  assert.equal((await post(token,tool('list_cards'))).status,503);
  assert.deepEqual(github.commits,[]);
});

test('remembers a token for five minutes so tool calls skip the identity check',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {token,github}=configure();
  for(let i=0;i<3;i++)assert.equal((await post(token,tool('list_cards'))).status,200);
  assert.equal(identityChecks(github),1);
  assert.equal(github.calls.filter(c=>c.pathname.endsWith('/permission')).length,3);
  t.mock.timers.tick(299000);
  await post(token,list);
  assert.equal(identityChecks(github),1);
  t.mock.timers.tick(2000);
  await post(token,list);
  assert.equal(identityChecks(github),2);
  const other=configure();
  await post(other.token,list);
  assert.equal(identityChecks(other.github),1);
});

test('the caller token goes only to the GitHub identity check and is never logged, echoed or stored',async t=>{
  const logged=['error','warn','log','info','debug'].map(level=>t.mock.method(console,level,()=>{}));
  const {token,github}=configure();
  const bodies=[];
  const record=async response=>bodies.push(response.status+' '+await response.text());
  github.outage='network';
  await record(await post(token,list));
  github.outage=502;
  await record(await post(token,list));
  github.outage=null;
  github.tokens={};
  await record(await post(token,list));
  github.tokens={[token]:'teammate'};
  github.writers=[];
  await record(await post(token,list));
  github.writers=['teammate'];
  process.env.SOURCE_GITHUB_TOKEN='test-source-token';
  await record(await post(token,tool('create_card',{title:'Agent story'})));
  await record(await post(token,tool('get_card',{id:'missing'})));
  await record(await post(token,tool('create_card',{title:token})));
  github.outage='network';
  await record(await post(token,tool('list_cards')));
  assert.deepEqual(bodies.map(b=>b.slice(0,3)),['503','503','401','403','200','200','200','503']);
  const output=JSON.stringify(logged.flatMap(level=>level.mock.calls.map(call=>call.arguments.map(String))));
  assert.match(output,/MCP sign-in check failed/);
  assert.match(output,/Automatic issue sync deferred/);
  assert.equal(output.includes(token),false);
  assert.equal(bodies.filter(body=>body.includes(token)).length,1);
  assert.match(bodies.find(body=>body.includes(token)),/\\"title\\": \\"github_pat_/);
  assert.deepEqual([...new Set(github.calls.filter(c=>c.bearer?.includes(token)).map(c=>c.method+' '+c.pathname))],['GET /user']);
  assert.equal(github.commits.join().includes(token),false);
  assert.equal(JSON.stringify(github.stories.map(({title,...rest})=>rest)).includes(token),false);
});

test('initialize and tools/list describe six tools with schemas and read-only annotations',async()=>{
  const {token}=configure();
  const rpc=async(method,params={})=>(await post(token,{jsonrpc:'2.0',id:1,method,params})).json();
  const started=await rpc('initialize',initialize);
  assert.equal(started.result.serverInfo.name,'stagecraft-sprint-board');
  assert.ok(started.result.capabilities.tools);
  const {tools}=(await rpc('tools/list')).result;
  assert.deepEqual(tools.map(t=>t.name),['list_cards','get_card','create_card','update_card','move_card','delete_card']);
  assert.deepEqual(tools.filter(t=>t.annotations.readOnlyHint).map(t=>t.name),['list_cards','get_card']);
  for(const tool of tools){
    assert.ok(tool.description.length>40,tool.name);
    assert.equal(tool.inputSchema.type,'object');
  }
  const create=tools.find(t=>t.name==='create_card').inputSchema;
  assert.deepEqual(create.required,['title']);
  assert.deepEqual(create.properties.points.enum,[1,2,3,5,8,13]);
  assert.deepEqual(create.properties.stage.enum,['backlog','wip','ready','building','done']);
  assert.equal(create.properties.title.maxLength,120);
  assert.deepEqual(tools.find(t=>t.name==='move_card').inputSchema.required,['id','stage']);
});

test('official client lists, creates, updates, moves and deletes a card through the shared store',async()=>{
  const {token,github}=configure();
  const client=await connect(token);
  const call=(name,args={})=>client.callTool({name,arguments:args});
  assert.equal(data(await call('list_cards')).count,seed.length);
  assert.deepEqual(data(await call('list_cards',{stage:'ready'})).cards.map(c=>c.id),seed.filter(s=>s.stage==='ready').map(s=>s.id));

  const created=data(await call('create_card',{title:'Agent story',detail:'Written by a test',points:5}));
  assert.equal(created.stage,'backlog');
  assert.equal(created.createdByName,'Test Person (via MCP)');
  assert.equal(created.createdByLogin,'teammate');
  assert.equal(created.issueSyncPending,true);
  assert.equal('issuePending' in created,false);
  const stored=github.stories.find(s=>s.id===created.id);
  assert.equal(stored.issuePending.actor,'teammate');
  assert.match(stored.issuePending.signature,/^[\w-]{43}$/);

  assert.equal(data(await call('get_card',{id:created.id})).title,'Agent story');
  const updated=data(await call('update_card',{id:created.id,title:'Agent story v2'}));
  assert.deepEqual([updated.title,updated.detail,updated.points,updated.stage],['Agent story v2','Written by a test',5,'backlog']);
  assert.equal(data(await call('move_card',{id:created.id,stage:'building'})).stage,'building');
  assert.deepEqual(data(await call('list_cards',{stage:'building'})).cards.map(c=>c.id),[created.id]);
  assert.deepEqual(data(await call('delete_card',{id:created.id})),{deleted:created.id});
  const gone=await call('get_card',{id:created.id});
  assert.equal(gone.isError,true);
  assert.equal(gone.content[0].text,'Sticky note not found.');
  assert.deepEqual(github.stories,seed);
  assert.deepEqual(github.commits,Array(4).fill('Update board by @teammate via MCP'));
  await client.close();
});

test('each caller is attributed by the login GitHub returns for their own token',async()=>{
  const first=configure();
  const second='github_pat_SECOND'+'y'.repeat(40);
  first.github.tokens[second]='second-writer';
  const mine=data((await (await post(first.token,tool('create_card',{title:'First story'}))).json()).result);
  const theirs=data((await (await post(second,tool('create_card',{title:'Second story'}))).json()).result);
  assert.deepEqual([mine.createdByLogin,mine.createdByName],['teammate','Test Person (via MCP)']);
  assert.deepEqual([theirs.createdByLogin,theirs.createdByName],['second-writer','Test Person (via MCP)']);
  assert.deepEqual(first.github.stories.slice(-2).map(s=>s.issuePending.actor),['teammate','second-writer']);
  await post(second,tool('move_card',{id:mine.id,stage:'ready'}));
  assert.deepEqual(first.github.commits,['Update board by @teammate via MCP','Update board by @second-writer via MCP','Update board by @second-writer via MCP']);
  assert.equal(first.github.stories.find(s=>s.id===mine.id).issuePending.actor,'teammate');
});

test('filters by assignee and shows the linked issue without internal sync fields',async()=>{
  const {token}=configure([...seed,{id:'linked',title:'Linked',detail:'Story',points:3,stage:'ready',issueNumber:41,issueState:'OPEN',
    issueAssignees:['Octo-Cat'],issueBody:'Acceptance criteria',issuePending:{state:true,actor:'teammate',signature:'x'},issueLease:{id:'l',expires:1}}]);
  const client=await connect(token);
  const listed=data(await client.callTool({name:'list_cards',arguments:{assignee:'octo-cat'}}));
  assert.deepEqual(listed.cards.map(c=>c.id),['linked']);
  assert.deepEqual(Object.keys(listed.cards[0]).filter(k=>['issuePending','issueLease','issueBody'].includes(k)),[]);
  const card=data(await client.callTool({name:'get_card',arguments:{id:'linked'}}));
  assert.equal(card.issueUrl,'https://github.com/tkg9/656Final-daunting-horizon/issues/41');
  assert.equal(card.issueBody,'Acceptance criteria');
  await client.close();
});

test('rejects invalid input and unsafe deletes without writing',async()=>{
  const {token,github}=configure([...seed,{id:'linked',title:'Linked',detail:'',points:3,stage:'ready',issueNumber:41},
    {id:'forged',title:'Forged',detail:'',points:3,stage:'ready',issuePending:{state:true,actor:'stranger',signature:'forged'}}]);
  const client=await connect(token);
  const refused=async(name,args,pattern)=>{
    const result=await client.callTool({name,arguments:args});
    assert.equal(result.isError,true,name+' '+JSON.stringify(args));
    assert.match(result.content[0].text,pattern);
  };
  await refused('create_card',{title:''},/Invalid arguments/);
  await refused('create_card',{title:'   '},/Invalid sticky note/);
  await refused('create_card',{title:'x'.repeat(121)},/Invalid arguments/);
  await refused('create_card',{title:'Story',detail:'x'.repeat(2001)},/Invalid arguments/);
  await refused('create_card',{title:'Story',points:4},/Invalid arguments/);
  await refused('create_card',{title:'Story',stage:'archive'},/Invalid arguments/);
  await refused('create_card',{title:['Story']},/Invalid arguments/);
  await refused('list_cards',{stage:'archive'},/Invalid arguments/);
  await refused('list_cards',{assignee:'not a login'},/Invalid arguments/);
  await refused('get_card',{id:'../stories'},/Invalid arguments/);
  await refused('get_card',{},/Invalid arguments/);
  await refused('move_card',{id:'google',stage:'archive'},/Invalid arguments/);
  await refused('move_card',{id:'missing',stage:'done'},/not found/);
  await refused('update_card',{id:'google'},/at least one field/);
  await refused('update_card',{id:'google',points:21},/Invalid arguments/);
  await refused('update_card',{id:'missing',title:'Story'},/not found/);
  await refused('update_card',{id:'forged',title:'Story'},/invalid pending issue update/);
  await refused('move_card',{id:'forged',stage:'done'},/invalid pending issue update/);
  await refused('delete_card',{id:'missing'},/not found/);
  await refused('delete_card',{id:'linked'},/Move it to done instead/);
  await refused('delete_card',{id:'google'},/Move it to done instead/);
  await refused('no_such_tool',{},/not found/);
  assert.deepEqual(github.commits,[]);
  await client.close();
});

test('retries once when the board changes mid-save',async()=>{
  const {token,github}=configure();
  const client=await connect(token);
  const move=()=>client.callTool({name:'move_card',arguments:{id:'google',stage:'building'}});
  github.conflicts=1;
  assert.equal(data(await move()).stage,'building');
  assert.equal(github.commits.length,1);
  github.conflicts=2;
  assert.equal((await move()).content[0].text,'The board changed while saving. Try again.');
  assert.equal(github.commits.length,1);
  await client.close();
});

test('with issue sync configured, a created card opens one GitHub issue and done closes it',async()=>{
  const {token,github}=configure();
  process.env.SOURCE_GITHUB_TOKEN='test-source-token';
  github.issues=[7,8,9,10,11,12,13,14,15,16].map(number=>({number,title:'Issue '+number,body:'Requirements',state:'open',assignees:[],labels:[]}));
  const client=await connect(token);
  const call=async(name,args)=>client.callTool({name,arguments:args});
  const created=data(await call('create_card',{title:'Agent story',detail:'Details'}));
  assert.equal(github.issues.length,11);
  const issue=github.issues.at(-1);
  assert.equal(issue.title,'Agent story');
  assert.match(issue.body,/^Details\n\n---\nAdded via StageCraft Kanban by Test Person \(via MCP\)\.\n<!-- stagecraft-card:/);
  assert.deepEqual([created.issueNumber,created.issueState,created.issueSyncPending],[issue.number,'OPEN',false]);
  assert.equal(data(await call('move_card',{id:created.id,stage:'done'})).issueState,'CLOSED');
  assert.equal(issue.state,'closed');
  assert.equal(github.issues.length,11);
  const refused=await call('delete_card',{id:created.id});
  assert.match(refused.content[0].text,/Move it to done instead/);
  assert.equal(github.stories.some(s=>s.id===created.id),true);
  await client.close();
});

test('a failing issue sync leaves the board change saved and still queued',async t=>{
  t.mock.method(console,'error',()=>{});
  const {token,github}=configure();
  process.env.SOURCE_GITHUB_TOKEN='test-source-token';
  const client=await connect(token);
  const created=data(await client.callTool({name:'create_card',arguments:{title:'Agent story'}}));
  assert.equal(created.issueSyncPending,true);
  assert.equal(github.stories.at(-1).id,created.id);
  assert.deepEqual(github.issues,[]);
  await client.close();
});

test('oversized and malformed bodies are rejected before any tool runs',async()=>{
  const {token,github}=configure();
  const big=await post(token,tool('create_card',{title:'Story',detail:'x'.repeat(30000)}));
  assert.equal(big.status,413);
  const broken=await handler.fetch(new Request(url,{method:'POST',body:'{not json',
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token}}));
  assert.equal(broken.status,400);
  assert.deepEqual(github.commits,[]);
});
