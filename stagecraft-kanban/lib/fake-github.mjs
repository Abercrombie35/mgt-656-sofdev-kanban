// In-memory stand-in for the GitHub API calls the board makes. Tests only;
// any request it does not recognize throws, so nothing reaches the network.
const base='/repos/Abercrombie35/mgt-656-sofdev-kanban';
const source='/repos/tkg9/656Final-daunting-horizon';
const reply=(body,status=200)=>Response.json(body,{status});
export function fakeGithub(stories,writers=['teammate'],tokens={}){
  Object.assign(process.env,{
    GITHUB_CLIENT_ID:'test-client',GITHUB_CLIENT_SECRET:'test-client-secret',BOARD_GITHUB_TOKEN:'test-board-token',
    SESSION_SECRET:'test-session-secret-with-more-than-32-characters',APP_URL:'https://board.example'
  });
  for(const name of ['SOURCE_GITHUB_TOKEN','SOURCE_GITHUB_APP_ID','SOURCE_GITHUB_APP_PRIVATE_KEY'])delete process.env[name];
  const state={
    file:stories?JSON.stringify(stories):null,sha:stories?'sha-0':null,writers,tokens,commits:[],conflicts:0,issues:[],calls:[],outage:null,
    get stories(){return JSON.parse(this.file);}
  };
  globalThis.fetch=async(url,options={})=>{
    const {origin,pathname}=new URL(url), method=options.method||'GET';
    const login=pathname.match(/^\/users\/([^/]+)$/)||pathname.match(/^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/);
    if(origin!=='https://api.github.com')throw new Error('Unexpected request: '+method+' '+url);
    const bearer=options.headers?.Authorization;
    state.calls.push({method,pathname,bearer});
    if(state.outage==='network')throw new TypeError('fetch failed for request carrying '+bearer);
    if(state.outage)return reply({},state.outage);
    if(pathname==='/user'){
      const user=state.tokens[bearer?.replace('Bearer ','')];
      return user?reply({login:user}):reply({message:'Bad credentials'},401);
    }
    if(login&&pathname.startsWith('/users/'))return reply({login:login[1],name:'Test Person'});
    if(login)return state.writers.includes(login[1])?reply({permission:'write'}):reply({},404);
    if(pathname===base+'/branches/board-data')return reply({name:'board-data'});
    if(pathname===base+'/contents/stories.json'&&method==='GET')
      return state.file===null?reply({},404):reply({content:Buffer.from(state.file).toString('base64'),sha:state.sha});
    if(pathname===base+'/contents/stories.json'&&method==='PUT'){
      const data=JSON.parse(options.body);
      if(state.conflicts-->0||(data.sha||null)!==state.sha)return reply({},409);
      state.file=Buffer.from(data.content,'base64').toString('utf8');
      state.sha='sha-'+state.commits.push(data.message);
      return reply({content:{sha:state.sha}});
    }
    if(pathname===base||pathname===source)return reply({private:false});
    if(pathname===source+'/issues'&&method==='GET')return reply(state.issues);
    if(pathname===source+'/issues'&&method==='POST'){
      state.issues.push({number:state.issues.length+100,state:'open',assignees:[],labels:[],...JSON.parse(options.body)});
      return reply(state.issues.at(-1),201);
    }
    const issue=state.issues.find(i=>pathname===source+'/issues/'+i.number);
    if(issue&&method==='PATCH')return reply(Object.assign(issue,JSON.parse(options.body)));
    throw new Error('Unexpected request: '+method+' '+url);
  };
  return state;
}
