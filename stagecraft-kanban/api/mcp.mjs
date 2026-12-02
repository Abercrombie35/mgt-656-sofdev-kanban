// Purpose: remote MCP endpoint (stateless Streamable HTTP) that lets an AI
//   agent read and manage the sprint board with the tools in lib/mcp.mjs.
// Inputs: POST JSON-RPC with "Authorization: Bearer <MCP_TOKEN>". Environment:
//   MCP_TOKEN (32+ characters), MCP_GITHUB_LOGIN, plus the board variables.
//   Refuses every request while either MCP variable is unset.
// Side effects: write tools commit stories.json to the board-data branch as
//   MCP_GITHUB_LOGIN and queue the same GitHub issue sync as the web UI.
// Example: claude mcp add --transport http kanban https://YOUR-APP.vercel.app/api/mcp --header "Authorization: Bearer $MCP_TOKEN"
import {createHash,timingSafeEqual} from 'node:crypto';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {boardServer,loginPattern} from '../lib/mcp.mjs';

const refuse=(status,message,headers={})=>Response.json({jsonrpc:'2.0',error:{code:-32000,message},id:null},
  {status,headers:{'Cache-Control':'no-store',...headers}});
const digest=value=>createHash('sha256').update(value).digest();
export default {
  async fetch(req) {
    const {MCP_TOKEN,MCP_GITHUB_LOGIN}=process.env;
    if(typeof MCP_TOKEN!=='string'||MCP_TOKEN.length<32||!loginPattern.test(MCP_GITHUB_LOGIN||''))return refuse(503,'MCP endpoint not configured.');
    const given=/^Bearer (.+)$/i.exec(req.headers.get('authorization')||'')?.[1];
    if(!given||!timingSafeEqual(digest(given),digest(MCP_TOKEN)))return refuse(401,'A valid bearer token is required.',{'WWW-Authenticate':'Bearer'});
    if(req.method!=='POST')return refuse(405,'Method not allowed.',{Allow:'POST'});
    try {
      const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true,maxRequestBodySize:20000});
      await boardServer(MCP_GITHUB_LOGIN).connect(transport);
      return await transport.handleRequest(req);
    } catch(e) {
      console.error('MCP request failed:',e.message);
      return refuse(503,'Board unavailable. Check deployment configuration or try again later.');
    }
  }
};
