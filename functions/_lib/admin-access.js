// One authorization boundary for the owner console and every admin API.
// Additional administrators are runtime grants, never email addresses in source.
export const PRIMARY_OWNER_EMAIL='howdy@kanabsports.com';

export async function adminSchema(db){
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (id TEXT PRIMARY KEY,email TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_users (email TEXT PRIMARY KEY,password_hash TEXT NOT NULL,password_salt TEXT NOT NULL,password_iterations INTEGER NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_login_tokens (id TEXT PRIMARY KEY,email TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,used_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_grants (email TEXT PRIMARY KEY,name TEXT NOT NULL,grant_id TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('active','revoked')),granted_by TEXT NOT NULL,granted_at TEXT NOT NULL,revoked_at TEXT)`).run();
}

export function adminCookieToken(request){
  const match=(request.headers.get('Cookie')||'').match(/(?:^|;\s*)ks_admin=([^;]+)/);
  if(!match)return null;
  try{const token=decodeURIComponent(match[1]);return token.length<=200?token:null}catch{return null}
}
export function credentialGrant(token){
  return /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.[a-f0-9]{64}$/.exec(token||'')?.[1]||'';
}
export async function digest(value){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
export function adminToken(identity){
  const random=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
  // Bind non-owner credentials to this particular grant. Revoking and re-granting
  // can never reactivate an earlier token, including an in-flight login request.
  return identity.isPrimaryOwner?random:identity.grantId+'.'+random;
}
export async function adminIdentity(db,email){
  email=String(email||'').trim().toLowerCase();
  if(email===PRIMARY_OWNER_EMAIL)return {email,name:'Owner',isPrimaryOwner:true,grantId:''};
  const row=await db.prepare("SELECT email,name,grant_id FROM admin_grants WHERE email=? AND status='active'").bind(email).first();
  return row?{email:row.email,name:row.name,isPrimaryOwner:false,grantId:row.grant_id}:null;
}
export async function authenticate(request,db){
  if(!db)return null;
  await adminSchema(db);
  const token=adminCookieToken(request);if(!token)return null;
  const hash=await digest(token);
  const row=await db.prepare(`SELECT s.email,s.expires_at,g.name,g.grant_id FROM admin_sessions s
    LEFT JOIN admin_grants g ON g.email=s.email
    WHERE s.token_hash=? AND datetime(s.expires_at)>datetime('now')
    AND (s.email=? OR (g.status='active' AND g.grant_id=?)) LIMIT 1`)
    .bind(hash,PRIMARY_OWNER_EMAIL,credentialGrant(token)).first();
  return row?{email:row.email,name:row.name||'Owner',isPrimaryOwner:row.email===PRIMARY_OWNER_EMAIL,
    grantId:row.email===PRIMARY_OWNER_EMAIL?'':row.grant_id,expires_at:row.expires_at,sessionHash:hash}:null;
}
export async function createAdminSession(db,identity,seconds){
  const token=adminToken(identity),hash=await digest(token),expires=new Date(Date.now()+seconds*1000).toISOString();
  const result=await db.prepare(`INSERT INTO admin_sessions(id,email,token_hash,expires_at,created_at)
    SELECT ?1,?2,?3,?4,datetime('now') WHERE ?2=?5 OR EXISTS
    (SELECT 1 FROM admin_grants WHERE email=?2 AND grant_id=?6 AND status='active')`)
    .bind(crypto.randomUUID(),identity.email,hash,expires,PRIMARY_OWNER_EMAIL,identity.grantId).run();
  return result.meta?.changes?{token,hash,expires}:null;
}
