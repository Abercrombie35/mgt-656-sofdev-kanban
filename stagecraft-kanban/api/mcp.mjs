// Purpose: remote MCP endpoint (stateless Streamable HTTP) that lets an AI
//   agent read and manage the sprint board with the tools in lib/mcp.mjs.
// Inputs: POST JSON-RPC with "Authorization: Bearer <the caller's own GitHub
//   token>". The token is sent only to GitHub's /user to learn the login; that
//   login must have write permission on the Kanban repository. Environment:
//   the board variables only.
// Side effects: write tools commit stories.json to the board-data branch as
//   the caller and queue the same GitHub issue sync as the web UI.
// Example: claude mcp add --transport http kanban https://YOUR-APP.vercel.app/api/mcp --header "Authorization: Bearer <your-token>"
import {createHash} from 'node:crypto';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {boardServer,loginPattern} from '../lib/mcp.mjs';
import {config,github,permission} from '../lib/store.mjs';

const refuse=(status,message,headers={})=>Response.json({jsonrpc:'2.0',error:{code:-32000,message},id:null},
  {status,headers:{'Cache-Control':'no-store',...headers}});
const identities=new Map();
async function identify(token){
  const key=createHash('sha256').update(token).digest('hex'), now=Date.now();
  if(identities.get(key)?.expires>now)return identities.get(key).login;
  let response;
  // The underlying error is dropped because it can quote request headers.
  try{response=await github('/user',token);}catch{throw new Error('GitHub identity check could not connect.');}
  if(response.status===401)return null;
  if(!response.ok)throw new Error('GitHub identity check returned HTTP '+response.status);
  const {login}=await response.json();
  if(typeof login!=='string'||!loginPattern.test(login))return null;
  for(const [old,entry] of identities)if(entry.expires<=now)identities.delete(old);
  identities.set(key,{login,expires:now+300000});
  return login;
}
export default {
  async fetch(req) {
    const token=/^Bearer (\w{20,255})$/i.exec(req.headers.get('authorization')||'')?.[1];
    if(!token)return refuse(401,'A GitHub token is required.',{'WWW-Authenticate':'Bearer'});
    if(req.method!=='POST')return refuse(405,'Method not allowed.',{Allow:'POST'});
    try {
      const c=config();
      let login;
      try{
        login=await identify(token);
        if(!login)return refuse(401,'GitHub did not accept this token.',{'WWW-Authenticate':'Bearer'});
        if(!await permission(login,c))return refuse(403,'Repository write access is required.');
      }catch(e){
        console.error('MCP sign-in check failed:',e.message);
        return refuse(503,'GitHub is unavailable. Try again shortly.');
      }
      const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true,maxRequestBodySize:20000});
      await boardServer(login,c).connect(transport);
      return await transport.handleRequest(req);
    } catch(e) {
      console.error('MCP request failed:',e.message);
      return refuse(503,'Board unavailable. Check deployment configuration or try again later.');
    }
  }
};
