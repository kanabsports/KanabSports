import {authenticate,PRIMARY_OWNER_EMAIL} from '../_lib/admin-access.js';
const json=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store'}});

async function eventsSchema(db){
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_access_events (id TEXT PRIMARY KEY,email TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,created_at TEXT NOT NULL)`).run();
}
async function cleanup(db,email){
  const tables=(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_reviews','owner_push_devices')").all()).results||[];
  const names=new Set(tables.map(x=>x.name)),statements=[];
  if(names.has('session_reviews'))statements.push(db.prepare("DELETE FROM session_reviews WHERE role='owner' AND token_hash IN (SELECT token_hash FROM admin_sessions WHERE email=?)").bind(email));
  if(names.has('owner_push_devices'))statements.push(db.prepare('DELETE FROM owner_push_devices WHERE email=?').bind(email));
  statements.push(db.prepare('DELETE FROM admin_sessions WHERE email=?').bind(email),db.prepare('DELETE FROM admin_login_tokens WHERE email=?').bind(email),db.prepare('DELETE FROM admin_users WHERE email=?').bind(email));
  return statements;
}
export async function onRequest({request,env}){
  if(!env.SPORTS_DB)return json({error:'Admin access is unavailable.'},503);
  const db=env.SPORTS_DB;
  try{
    const actor=await authenticate(request,db);
    if(!actor)return json({error:'Sign in to the admin console.'},401);
    if(!actor.isPrimaryOwner)return json({error:'Only the original owner can manage administrators.'},403);
    if(request.method==='GET'){
      const grants=(await db.prepare('SELECT email,name,status,granted_at,revoked_at FROM admin_grants ORDER BY name COLLATE NOCASE,email').all()).results||[];
      return json({owner:{email:PRIMARY_OWNER_EMAIL,name:'Original owner',protected:true},administrators:grants});
    }
    if(request.method!=='POST')return json({error:'Method not allowed.'},405);
    if(request.headers.get('Origin')!==new URL(request.url).origin)return json({error:'Open the admin console to manage access.'},403);
    if(!request.headers.get('Content-Type')?.startsWith('application/json'))return json({error:'Use a JSON request.'},415);
    if(Number(request.headers.get('Content-Length')||0)>2000)return json({error:'Request too large.'},413);
    const raw=await request.text();if(raw.length>2000)return json({error:'Request too large.'},413);
    let body;try{body=JSON.parse(raw)}catch{return json({error:'Invalid request.'},400)}
    if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'Invalid request.'},400);
    const email=String(body.email||'').trim().toLowerCase(),name=String(body.name||'').trim();
    if(!['grant','revoke'].includes(body.action)||email.length>180||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:'Enter a valid administrator email.'},400);
    if(email===PRIMARY_OWNER_EMAIL)return json({error:'The original owner is protected and cannot be changed here.'},403);
    if(body.action==='grant'&&(!name||name.length>100||/[\u0000-\u001F\u007F]/.test(name)))return json({error:'Enter a name of up to 100 characters.'},400);
    const existing=await db.prepare('SELECT status,grant_id FROM admin_grants WHERE email=?').bind(email).first(),now=new Date().toISOString();
    await eventsSchema(db);
    if(body.action==='grant'&&existing?.status==='active'){
      const updated=await db.prepare("UPDATE admin_grants SET name=? WHERE email=? AND status='active' AND grant_id=?").bind(name,email,existing.grant_id).run();
      if(!updated.meta?.changes)return json({error:'Admin access changed. Refresh before trying again.'},409);
      return json({success:true,email,status:'active',signInUrl:new URL('/admin.html',request.url).href});
    }
    if(body.action==='revoke'&&!existing)return json({error:'That administrator was not found.'},404);
    const statements=await cleanup(db,email);
    if(body.action==='grant')statements.unshift(db.prepare(`INSERT INTO admin_grants(email,name,grant_id,status,granted_by,granted_at,revoked_at)
      VALUES(?,?,?,'active',?,?,NULL) ON CONFLICT(email) DO UPDATE SET name=excluded.name,grant_id=excluded.grant_id,status='active',granted_by=excluded.granted_by,granted_at=excluded.granted_at,revoked_at=NULL`)
      .bind(email,name,crypto.randomUUID(),actor.email,now));
    else statements.unshift(db.prepare("UPDATE admin_grants SET status='revoked',revoked_at=? WHERE email=?").bind(now,email));
    statements.push(db.prepare('INSERT INTO admin_access_events(id,email,action,actor,created_at) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),email,body.action,actor.email,now));
    await db.batch(statements);
    return json({success:true,email,status:body.action==='grant'?'active':'revoked',signInUrl:new URL('/admin.html',request.url).href});
  }catch(error){console.error('admin access error',error?.message);return json({error:'Could not update admin access. Refresh and try again.'},500)}
}
