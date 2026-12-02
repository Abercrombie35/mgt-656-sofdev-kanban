import { randomBytes, timingSafeEqual } from 'node:crypto';
import { syncConfigured } from '../lib/live-issues.mjs';
import {verifyWebhook,isSourceIssueEvent} from '../lib/webhook.mjs';
import { config, signature, github, permission, board, BoardConflict, verifiedPending, syncBoard, saveAndSync, authorFor, stageChange } from '../lib/store.mjs';

const cookie = (name,value,age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const cookies = req => Object.fromEntries((req.headers.get('cookie') || '').split(';').map(s=>s.trim().split(/=(.*)/s).slice(0,2)).filter(x=>x.length===2));
function sign(login,c) {
  const body = Buffer.from(JSON.stringify({login,exp:Date.now()+8*3600000})).toString('base64url');
  return body+'.'+signature(body,c);
}
function session(req,c) {
  try {
    const [body,mac] = (cookies(req).board_session || '').split('.');
    const expected = signature(body,c);
    if (!mac || mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac),Buffer.from(expected))) return null;
    const data = JSON.parse(Buffer.from(body,'base64url'));
    return data.exp > Date.now() && /^[a-z\d-]{1,39}$/i.test(data.login) ? data.login : null;
  } catch { return null; }
}
const json = (data,status=200,headers={}) => Response.json(data,{status,headers:{'Cache-Control':'no-store',...headers}});
const redirect = (url,values=[]) => {
  const headers = new Headers({Location:url,'Cache-Control':'no-store'});
  for(const value of values) headers.append('Set-Cookie',value);
  return new Response(null,{status:302,headers});
};
export default {
  async fetch(req) {
    try {
      const c=config(), action=new URL(req.url).searchParams.get('action');
      if(req.method==='POST'&&action==='webhook'){
        const secret=process.env.SOURCE_GITHUB_WEBHOOK_SECRET;
        if(!secret)return json({error:'Webhook not configured.'},503);
        if(Number(req.headers.get('content-length'))>1000000)return json({error:'Payload too large.'},413);
        const body=Buffer.from(await req.arrayBuffer());
        if(body.length>1000000)return json({error:'Payload too large.'},413);
        if(!verifyWebhook(body,req.headers.get('x-hub-signature-256'),secret))return json({error:'Invalid webhook signature.'},401);
        let payload;
        try{payload=JSON.parse(body.toString('utf8'));}catch{return json({error:'Invalid JSON.'},400);}
        const event=req.headers.get('x-github-event');
        if(event==='ping')return json({ok:true});
        if(!isSourceIssueEvent(event,payload))return json({ok:true,ignored:true});
        if(!syncConfigured())return json({error:'Source issue authorization is not configured.'},503);
        try{
          let result;
          try{result=await syncBoard(c);}catch(e){if(!(e instanceof BoardConflict))throw e;result=await syncBoard(c);}
          return json({ok:true,syncStatus:result.syncStatus});
        }catch(e){
          console.error('Automatic issue webhook sync failed:',e.message);
          return json({error:'Issue synchronization failed. Retry delivery.'},503);
        }
      }
      if(req.method==='GET' && action==='login') {
        const state=randomBytes(32).toString('hex');
        const target=new URL('https://github.com/login/oauth/authorize');
        target.searchParams.set('client_id',c.clientId);
        target.searchParams.set('redirect_uri',c.origin+'/api/board?action=callback');
        target.searchParams.set('state',state);
        return redirect(target.toString(),[cookie('board_state',state,600)]);
      }
      if(req.method==='GET' && action==='callback') {
        const params=new URL(req.url).searchParams;
        const code=params.get('code'), state=params.get('state');
        if(!code || !state || state!==cookies(req).board_state) return json({error:'Sign-in expired. Return to the board and try again.'},400);
        const exchange=await fetch('https://github.com/login/oauth/access_token',{
          method:'POST',headers:{Accept:'application/json','Content-Type':'application/json'},
          body:JSON.stringify({client_id:c.clientId,client_secret:c.clientSecret,code,redirect_uri:c.origin+'/api/board?action=callback'})
        });
        const token=(await exchange.json()).access_token;
        if(!token) return json({error:'Unable to sign in.'},401);
        const userResponse=await github('/user',token);
        if(!userResponse.ok) return json({error:'Unable to verify GitHub identity.'},401);
        const login=(await userResponse.json()).login;
        if(!await permission(login,c)) return json({error:'Only accepted collaborators with write access to the Kanban repository can use this board.'},403);
        return redirect(c.origin+'/',[cookie('board_state','',0),cookie('board_session',sign(login,c),28800)]);
      }
      if(req.method==='POST' && req.headers.get('origin')!==c.origin) return json({error:'Invalid request origin.'},403);
      if(req.method==='POST' && action==='logout') return json({ok:true},200,{'Set-Cookie':cookie('board_session','',0)});
      const login=session(req,c);
      if(!login) return json({error:'Sign in with GitHub to continue.'},401);
      if(!await permission(login,c)) return json({error:'Repository write access is required.'},403);
      if(req.method==='GET') return json({...await board(c),login,syncStatus:syncConfigured()?'available':'not-configured'});
      if(req.method==='POST'&&action==='sync'){
        try{return json({...await syncBoard(c),login});}
        catch(e){
          if(e instanceof BoardConflict)return json({error:'Another teammate is syncing. Refresh and retry.'},409);
          console.error('Issue sync failed:',e.message);
          return json({error:'GitHub issue sync unavailable. Board changes remain saved; retry after checking the integration.'},503);
        }
      }
      if(req.method!=='POST') return json({error:'Method not allowed.'},405);
      if(!req.headers.get('content-type')?.includes('application/json')) return json({error:'JSON required.'},415);
      const raw=await req.text();
      if(raw.length>20000) return json({error:'Request too large.'},413);
      let change;
      try { change=JSON.parse(raw); } catch { return json({error:'Invalid request.'},400); }
      const current=await board(c);
      if(change.revision!==current.revision) return json({error:'The board changed. Refresh and try again.'},409);
      const existing=current.stories.find(s=>s.id===change.id);
      if(existing?.issuePending&&!verifiedPending(existing,c))return json({error:'This card has an invalid pending issue update. Ask the board administrator to review it.'},409);
      let stories;
      let author;
      if(change?.type==='add'){
        author=await authorFor(login,c);
        if(!author) return json({error:'Unable to verify your GitHub display name. Try again.'},502);
      }
      try { ({stories}=stageChange(c,current.stories,change,login,author)); }
      catch(e) { return json({error:e.message},400); }
      try{return json({...await saveAndSync(c,current,stories,`Update board by @${login}`),login});}
      catch(e){if(e instanceof BoardConflict)return json({error:'Unable to save this revision. Refresh and try again.'},409);throw e;}
    } catch(e) {
      console.error('Board operation failed:',e.message);
      return json({error:'Board unavailable. Check deployment configuration or try again later.'},503);
    }
  }
};
