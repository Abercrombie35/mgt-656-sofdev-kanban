import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {seed} from './seed.mjs';
import {fakeGithub} from './fake-github.mjs';
import handler from '../api/mcp.mjs';

const token='test-mcp-token-with-more-than-32-characters';
const url='https://board.example/api/mcp';
function configure(stories=seed){
  Object.assign(process.env,{MCP_TOKEN:token,MCP_GITHUB_LOGIN:'teammate'});
  return fakeGithub(stories);
}
const post=(body,headers={authorization:'Bearer '+token})=>handler.fetch(new Request(url,{method:'POST',
  headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...headers},body:JSON.stringify(body)}));
const rpc=async(method,params={})=>(await post({jsonrpc:'2.0',id:1,method,params})).json();
async function connect(){
  const client=new Client({name:'board-test',version:'1.0.0'});
  await client.connect(new StreamableHTTPClientTransport(new URL(url),{
    fetch:(target,init)=>handler.fetch(new Request(target,init)),
    requestInit:{headers:{authorization:'Bearer '+token}}
  }));
  return client;
}
const data=result=>JSON.parse(result.content[0].text);
const initialize={protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'board-test',version:'1.0.0'}};

test('refuses every request until both MCP variables are set, then requires the exact bearer token',async()=>{
  const github=configure();
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'delete_card',arguments:{id:'google'}}};
  for(const [name,value] of [['MCP_TOKEN',undefined],['MCP_TOKEN',''],['MCP_TOKEN','short-token'],['MCP_GITHUB_LOGIN',undefined],['MCP_GITHUB_LOGIN','not a login']]){
    configure();
    if(value===undefined)delete process.env[name];else process.env[name]=value;
    const bearer='Bearer '+(process.env.MCP_TOKEN||'undefined');
    for(const headers of [{},{authorization:bearer},{authorization:'Bearer '+token}])
      assert.equal((await post(request,headers)).status,503,name+'='+value);
  }
  configure();
  for(const authorization of [undefined,'','Bearer','Bearer ','Bearer '+token+'x','Bearer '+token.slice(0,-1),'Basic '+token,token]){
    const response=await post(request,authorization===undefined?{}:{authorization});
    assert.equal(response.status,401,String(authorization));
    assert.equal(response.headers.get('www-authenticate'),'Bearer');
  }
  const get=await handler.fetch(new Request(url,{headers:{authorization:'Bearer '+token}}));
  assert.equal(get.status,405);
  assert.equal((await post(request)).status,200);
  assert.deepEqual(github.commits,[]);
});

test('initialize and tools/list describe six tools with schemas and read-only annotations',async()=>{
  configure();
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
  const github=configure();
  const client=await connect();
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

test('filters by assignee and shows the linked issue without internal sync fields',async()=>{
  configure([...seed,{id:'linked',title:'Linked',detail:'Story',points:3,stage:'ready',issueNumber:41,issueState:'OPEN',
    issueAssignees:['Octo-Cat'],issueBody:'Acceptance criteria',issuePending:{state:true,actor:'teammate',signature:'x'},issueLease:{id:'l',expires:1}}]);
  const client=await connect();
  const listed=data(await client.callTool({name:'list_cards',arguments:{assignee:'octo-cat'}}));
  assert.deepEqual(listed.cards.map(c=>c.id),['linked']);
  assert.deepEqual(Object.keys(listed.cards[0]).filter(k=>['issuePending','issueLease','issueBody'].includes(k)),[]);
  const card=data(await client.callTool({name:'get_card',arguments:{id:'linked'}}));
  assert.equal(card.issueUrl,'https://github.com/tkg9/656Final-daunting-horizon/issues/41');
  assert.equal(card.issueBody,'Acceptance criteria');
  await client.close();
});

test('rejects invalid input and unsafe deletes without writing',async()=>{
  const github=configure([...seed,{id:'linked',title:'Linked',detail:'',points:3,stage:'ready',issueNumber:41},
    {id:'forged',title:'Forged',detail:'',points:3,stage:'ready',issuePending:{state:true,actor:'stranger',signature:'forged'}}]);
  const client=await connect();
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

test('retries once when the board changes mid-save and stops when write access is withdrawn',async()=>{
  const github=configure();
  const client=await connect();
  const move=()=>client.callTool({name:'move_card',arguments:{id:'google',stage:'building'}});
  github.conflicts=1;
  assert.equal(data(await move()).stage,'building');
  assert.equal(github.commits.length,1);
  github.conflicts=2;
  assert.equal((await move()).content[0].text,'The board changed while saving. Try again.');
  github.writers=[];
  for(const result of [await move(),await client.callTool({name:'list_cards',arguments:{}})]){
    assert.equal(result.isError,true);
    assert.equal(result.content[0].text,'Repository write access is required.');
  }
  assert.equal(github.commits.length,1);
  await client.close();
});

test('with issue sync configured, a created card opens one GitHub issue and done closes it',async()=>{
  const github=configure();
  process.env.SOURCE_GITHUB_TOKEN='test-source-token';
  github.issues=[7,8,9,10,11,12,13,14,15,16].map(number=>({number,title:'Issue '+number,body:'Requirements',state:'open',assignees:[],labels:[]}));
  const client=await connect();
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

test('a failing issue sync leaves the board change saved and still queued',async()=>{
  const github=configure();
  process.env.SOURCE_GITHUB_TOKEN='test-source-token';
  const client=await connect();
  const created=data(await client.callTool({name:'create_card',arguments:{title:'Agent story'}}));
  assert.equal(created.issueSyncPending,true);
  assert.equal(github.stories.at(-1).id,created.id);
  assert.deepEqual(github.issues,[]);
  await client.close();
});

test('oversized and malformed bodies are rejected before any tool runs',async()=>{
  const github=configure();
  const big=await post({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'create_card',arguments:{title:'Story',detail:'x'.repeat(30000)}}});
  assert.equal(big.status,413);
  const broken=await handler.fetch(new Request(url,{method:'POST',body:'{not json',
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token}}));
  assert.equal(broken.status,400);
  assert.deepEqual(github.commits,[]);
});
