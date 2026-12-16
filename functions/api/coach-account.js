import {PRIMARY_OWNER_EMAIL} from '../_lib/admin-access.js';
import {registerReview,DEVICE_SECONDS} from '../_lib/session-review.js';
import {syncAssistantAccess} from '../_lib/assistant-coaches.js';
import {passId,eligibleSetup,beforeExpiry,classifyTravel} from '../_lib/travel-pass.js';
import {ensureCoachCore} from '../_lib/coach-auth.js';
const COOKIE='ks_coach';
export async function onRequestGet({request,env}){
  if(!env.SPORTS_DB)return json({authenticated:false,error:'Coach accounts are not configured yet.'},503);
  try{
    await schema(env.SPORTS_DB);await syncAssistantAccess(env.SPORTS_DB);
    const token=cookie(request,COOKIE);
    if(!token)return json({authenticated:false});
    const hash=await sha256(token);
    const coach=await env.SPORTS_DB.prepare(`SELECT a.id,a.name,a.email,a.phone,a.sport,a.organization,a.team_name,a.team_code,a.role
      FROM coach_sessions s JOIN coach_access_requests a ON a.id=s.coach_id
      WHERE s.token_hash=? AND datetime(s.expires_at)>datetime('now') AND a.status='approved' LIMIT 1`).bind(hash).first();
    return coach?json({authenticated:true,coach}):json({authenticated:false});
  }catch{return json({authenticated:false,error:'Could not check coach sign-in.'},500)}
}
export async function onRequestPost({request,env}){
  if(!env.SPORTS_DB)return json({success:false,error:'Coach accounts are not configured yet.'},503);
  try{
    if(request.headers.get('Origin')!==new URL(request.url).origin || new URL(request.url).origin!=='https://kanabsports.com')return json({success:false,error:'Open Kanab Sports to sign in.'},403);
    if(!request.headers.get('Content-Type')?.startsWith('application/json'))return json({success:false,error:'Invalid request.'},415);
    const raw=await request.text();if(raw.length>4000)return json({success:false,error:'Request too large.'},413);
    await schema(env.SPORTS_DB);await syncAssistantAccess(env.SPORTS_DB);const body=JSON.parse(raw),action=clean(body.action,40),email=clean(body.email,180).toLowerCase(),coachId=clean(body.coachId,80);
    if(action!=='logout'){
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({success:false,error:'Enter a valid email.'},400);
      const ip=await sha256(request.headers.get('CF-Connecting-IP')||'unknown'),period=Math.floor(Date.now()/900000),max=action==='request_otp'?5:10;
      for(const [key,limit] of [[action+':email:'+await sha256(email)+':'+period,max],[action+':ip:'+ip+':'+period,50]]){
        const row=await env.SPORTS_DB.prepare('INSERT INTO coach_auth_limits(key,count) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count').bind(key).first();
        if(row.count>limit)return json({success:false,error:'Too many attempts. Please wait 15 minutes before trying again.'},429);
      }
    }
    if(action==='request_otp'){
      if(!env.RESEND_API_KEY)return json({success:false,error:'Verification email is temporarily unavailable.'},503);
      const coach=await env.SPORTS_DB.prepare(`SELECT id,name,email FROM coach_access_requests WHERE ${eligibleSetup} AND ${beforeExpiry} AND lower(email)=? AND (?='' OR id=?) ORDER BY reviewed_at DESC LIMIT 1`).bind(email,coachId,coachId).first();
      if(!coach)return ownerSignIn(email)||json({success:true,message:'If that approved coach email exists, a code was sent.'});
      const code=String(crypto.getRandomValues(new Uint32Array(1))[0]%1000000).padStart(6,'0'),hash=await sha256(code),expires=new Date(Date.now()+10*60000).toISOString(),id=crypto.randomUUID();
      await env.SPORTS_DB.prepare(`DELETE FROM coach_login_otps WHERE coach_id=?`).bind(coach.id).run();
      await env.SPORTS_DB.prepare(`INSERT INTO coach_login_otps (id,coach_id,code_hash,expires_at,created_at) VALUES (?,?,?,?,datetime('now'))`).bind(id,coach.id,hash,expires).run();
      const text=`Hi ${coach.name},\n\nYour Kanab Sports verification code is ${code}.\n\nIt expires in 10 minutes.`;
      const html=`<div style="font-family:Arial,sans-serif;line-height:1.6;max-width:600px"><div style="font-size:12px;font-weight:800;color:#a51420;text-transform:uppercase">Kanab Sports</div><h2>Coach verification code</h2><p>Hi ${esc(coach.name)},</p><div style="font-size:30px;font-weight:800;letter-spacing:5px;padding:16px;background:#f3f3f3;border-radius:10px;text-align:center">${code}</div><p>This code expires in 10 minutes.</p></div>`;
      const delivered=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':`coach-otp-${id}`},body:JSON.stringify({from:'Kanab Sports <website@kanabsports.com>',to:[coach.email],reply_to:'howdy@kanabsports.com',subject:'Your Kanab Sports verification code',text,html})});
      if(!delivered.ok){await env.SPORTS_DB.prepare('DELETE FROM coach_login_otps WHERE id=?').bind(id).run();return json({success:false,error:'The verification email could not be sent. Please try again.'},502);}
      return json({success:true,message:'Check your email for the 6-digit code.'});
    }
    if(action==='set_password'){
      const otp=clean(body.otp,12),password=String(body.password||'');if(password.length<10||password.length>200)return json({success:false,error:'Use at least 10 characters.'},400);
      const coach=await env.SPORTS_DB.prepare(`SELECT id,name,email,password_hash FROM coach_access_requests WHERE ${eligibleSetup} AND ${beforeExpiry} AND lower(email)=? AND (?='' OR id=?) ORDER BY reviewed_at DESC LIMIT 1`).bind(email,coachId,coachId).first();if(!coach)return ownerSignIn(email)||json({success:false,error:'Approved coach account not found.'},404);
      if(!/^\d{6}$/.test(otp))return json({success:false,error:'Enter the 6-digit verification code.'},400);
      const codeHash=await sha256(otp),row=await env.SPORTS_DB.prepare(`DELETE FROM coach_login_otps WHERE coach_id=? AND code_hash=? AND datetime(expires_at)>datetime('now') RETURNING id`).bind(coach.id,codeHash).first();if(!row)return json({success:false,error:'That verification code is invalid or expired.'},403);
      const salt=randomHex(16),iterations=60000,hash=await passwordHash(password,salt,iterations);if(coach.id===passId){
        const results=await env.SPORTS_DB.batch([
          env.SPORTS_DB.prepare(`UPDATE coach_access_requests SET password_hash=?,password_salt=?,password_iterations=?,
            reviewed_at=CASE WHEN status='pending' THEN datetime('now') ELSE reviewed_at END,status='approved'
            WHERE id=? AND ${eligibleSetup} AND ${beforeExpiry} AND team_code IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM school_teams t WHERE t.team_code=coach_access_requests.team_code AND (t.kind<>'travel' OR t.school_id IS NOT NULL))`).bind(hash,salt,iterations,coach.id),
          classifyTravel(env.SPORTS_DB)
        ]);
        if(!(results[0].meta?.changes??results[0].changes))return json({success:false,error:'This invitation is unavailable. Contact the team owner.'},403);
      }else await env.SPORTS_DB.prepare(`UPDATE coach_access_requests SET password_hash=?,password_salt=?,password_iterations=? WHERE id=?`).bind(hash,salt,iterations,coach.id).run();await env.SPORTS_DB.prepare(`DELETE FROM coach_login_otps WHERE coach_id=?`).bind(coach.id).run();
      await env.SPORTS_DB.prepare('DELETE FROM coach_sessions WHERE coach_id=?').bind(coach.id).run();
      return makeSession(env.SPORTS_DB,coach.id,coach.email,{success:true,message:'Password saved. You are signed in.',firstSetup:!coach.password_hash});
    }
    if(action==='login'){
      const password=String(body.password||'');if(password.length>200)return json({success:false,error:'Invalid password.'},400);const coach=await env.SPORTS_DB.prepare(`SELECT id,name,email,password_hash,password_salt,password_iterations FROM coach_access_requests WHERE status='approved' AND ${beforeExpiry} AND lower(email)=? AND (?='' OR id=?) ORDER BY reviewed_at DESC LIMIT 1`).bind(email,coachId,coachId).first();if(!coach)return ownerSignIn(email)||json({success:false,error:'No coach password is set for that email.'},403);if(!coach.password_hash)return json({success:false,error:'No coach password is set for that email.'},403);
      const hash=await passwordHash(password,coach.password_salt,Number(coach.password_iterations||60000));if(!constant(hash,coach.password_hash))return json({success:false,error:'Email or password is incorrect.'},403);
      return makeSession(env.SPORTS_DB,coach.id,coach.email,{success:true,message:'Signed in.'});
    }
    if(action==='logout'){const token=cookie(request,COOKIE);if(token)await env.SPORTS_DB.prepare(`DELETE FROM coach_sessions WHERE token_hash=?`).bind(await sha256(token)).run();const r=json({success:true});r.headers.append('Set-Cookie',`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);return r}
    return json({success:false,error:'Invalid action.'},400);
  }catch(error){console.error('coach account error',error);return json({success:false,error:'Something went wrong.'},500)}
}
export async function makeSession(db,coachId,email,data){const token=randomHex(32),hash=await sha256(token),id=crypto.randomUUID(),expires=new Date(Date.now()+DEVICE_SECONDS*1000).toISOString();const session=await db.prepare(`INSERT INTO coach_sessions(id,coach_id,email,token_hash,expires_at,created_at)
 SELECT ?,id,email,?,CASE WHEN id=? AND review_token_hash IS NOT NULL THEN datetime(reviewed_at,'+72 hours') ELSE ? END,datetime('now')
 FROM coach_access_requests WHERE id=? AND status='approved' AND ${beforeExpiry} RETURNING id`).bind(id,hash,passId,expires,coachId).first();
 if(!session)return json({success:false,error:'Coach access has expired or changed.'},403);await registerReview(db,'coach',hash);const r=json(data);r.headers.append('Set-Cookie',`${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${DEVICE_SECONDS}`);return r}
async function schema(db){await ensureCoachCore(db);await db.prepare('CREATE TABLE IF NOT EXISTS coach_auth_limits(key TEXT PRIMARY KEY,count INTEGER NOT NULL)').run();await db.prepare(`CREATE TABLE IF NOT EXISTS coach_login_otps (id TEXT PRIMARY KEY,coach_id TEXT NOT NULL,code_hash TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();await db.prepare(`CREATE TABLE IF NOT EXISTS coach_sessions (id TEXT PRIMARY KEY,coach_id TEXT NOT NULL,email TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();for(const q of [`ALTER TABLE coach_access_requests ADD COLUMN password_hash TEXT`,`ALTER TABLE coach_access_requests ADD COLUMN password_salt TEXT`,`ALTER TABLE coach_access_requests ADD COLUMN password_iterations INTEGER`,`ALTER TABLE coach_access_requests ADD COLUMN team_name TEXT`,`ALTER TABLE coach_access_requests ADD COLUMN team_code TEXT`])try{await db.prepare(q).run()}catch{}}
export async function passwordHash(password,saltHex,iterations){const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']),salt=new Uint8Array(saltHex.match(/.{2}/g).map(x=>parseInt(x,16))),bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt,iterations},key,256);return hex(new Uint8Array(bits))}
async function sha256(v){return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(String(v))))) }
function randomHex(n){return hex(crypto.getRandomValues(new Uint8Array(n)))}function hex(b){return Array.from(b,x=>x.toString(16).padStart(2,'0')).join('')}function constant(a,b){if(a.length!==b.length)return false;let x=0;for(let i=0;i<a.length;i++)x|=a.charCodeAt(i)^b.charCodeAt(i);return x===0}function cookie(r,n){const m=(r.headers.get('Cookie')||'').match(new RegExp('(?:^|;\\s*)'+n+'=([^;]+)'));return m?decodeURIComponent(m[1]):''}function clean(v,m=500){return String(v||'').trim().slice(0,m)}function esc(v){return String(v||'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#039;')}function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}})}
function ownerSignIn(email){return email===PRIMARY_OWNER_EMAIL?json({success:false,error:'Howdy uses the Owner Console. Sign in there with your saved owner password.',redirect:'/admin.html'},409):null}
