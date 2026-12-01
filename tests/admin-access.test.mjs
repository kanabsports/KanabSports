import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {adminSchema,adminIdentity,authenticate,adminToken,createAdminSession,digest,PRIMARY_OWNER_EMAIL} from '../functions/_lib/admin-access.js';
import {onRequest as manage} from '../functions/api/admin-access.js';
import * as auth from '../functions/api/admin-auth.js';
import * as dashboard from '../functions/api/admin-dashboard.js';
import * as business from '../functions/api/business.js';
import {onRequest as review} from '../functions/api/session-review.js';
import {onRequestPost as demo} from '../functions/api/owner-demo.js';
import {onRequest as push} from '../functions/api/owner-push.js';

const sql=new DatabaseSync(':memory:');
const db={
  prepare(query){let args=[];return {bind(...values){args=values;return this},
    async run(){return {meta:{changes:sql.prepare(query).run(...args).changes}}},
    async first(){return sql.prepare(query).get(...args)||null},
    async all(){return {results:sql.prepare(query).all(...args)}}};},
  async batch(statements){sql.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());sql.exec('COMMIT');return results}catch(error){sql.exec('ROLLBACK');throw error}}
};
const origin='https://kanabsports.com',env={SPORTS_DB:db,TURNSTILE_SECRET_KEY:'fixture',RESEND_API_KEY:'fixture'};
const developer='developer@example.invalid',ownerToken='legacy-owner-session';
const request=(path,token=ownerToken,body,from=origin)=>new Request(origin+path,{method:body?'POST':'GET',headers:{...(token?{Cookie:'ks_admin='+token}:{}),Origin:from,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
const manageAs=(token,body,from)=>manage({request:request('/api/admin-access',token,body,from),env});
await adminSchema(db);
sql.prepare('INSERT INTO admin_sessions(id,email,token_hash,expires_at) VALUES(?,?,?,?)').run('owner',PRIMARY_OWNER_EMAIL,await digest(ownerToken),'2099-01-01');
sql.prepare('INSERT INTO admin_users(email,password_hash,password_salt,password_iterations) VALUES(?,?,?,?)').run(PRIMARY_OWNER_EMAIL,'preserve-owner-password','00'.repeat(16),50000);

assert.equal((await manageAs(null,{action:'grant',email:developer,name:'Developer'})).status,401);
assert.equal((await manageAs(ownerToken,{action:'grant',email:developer,name:'Developer'},'https://untrusted.invalid')).status,403);
assert.equal((await manage({env,request:new Request(origin+'/api/admin-access',{method:'POST',headers:{Cookie:'ks_admin='+ownerToken,Origin:origin,'Content-Type':'application/json'},body:'null'})})).status,400);
for(const action of ['grant','revoke'])assert.equal((await manageAs(ownerToken,{action,email:PRIMARY_OWNER_EMAIL,name:'Replacement'})).status,403);
let result=await manageAs(ownerToken,{action:'grant',email:' DEVELOPER@EXAMPLE.INVALID ',name:'Developer'});
assert.equal(result.status,200);assert.equal((await result.json()).status,'active');
const firstIdentity=await adminIdentity(db,developer),firstGrant=firstIdentity.grantId;
await manageAs(ownerToken,{action:'grant',email:developer,name:'Developer updated'});
assert.equal((await adminIdentity(db,developer)).grantId,firstGrant,'retrying active grant does not log out that person');

const realFetch=globalThis.fetch,mails=[];
globalThis.fetch=async(url,init)=>{
  if(String(url)==='https://challenges.cloudflare.com/turnstile/v0/siteverify')return Response.json({success:true});
  assert.equal(String(url),'https://api.resend.com/emails');mails.push(JSON.parse(init.body));return Response.json({id:'simulated'});
};
const signIn=(email,action='request',password='')=>auth.onRequestPost({env,request:new Request(origin+'/api/admin-auth',{method:'POST',headers:{Origin:origin},body:new URLSearchParams({email,action,password,'cf-turnstile-response':'fixture'})})});
const nextLink=()=>new URL(mails.at(-1).text.match(/https:\/\/\S+/)[0]);
try{
  await signIn('outsider@example.invalid');assert.equal(mails.length,0);
  assert.equal((await signIn(developer)).status,200);assert.equal(mails.length,1);assert.deepEqual(mails[0].to,[developer]);
  const link=nextLink(),redeemed=await auth.onRequestGet({request:new Request(link),env});
  assert.equal(redeemed.status,302);
  const developerToken=redeemed.headers.get('Set-Cookie').match(/^ks_admin=([^;]+)/)[1];
  assert.ok(developerToken.startsWith(firstGrant+'.'));
  assert.equal((await auth.onRequestGet({request:new Request(link),env})).status,410,'one-use link cannot be replayed');
  assert.equal((await authenticate(request('/admin',developerToken),db)).email,developer);
  assert.equal((await manageAs(developerToken)).status,403);
  assert.equal((await manageAs(developerToken,{action:'grant',name:'Other',email:'other@example.invalid'})).status,403);
  assert.equal((await manageAs(developerToken,{action:'revoke',email:PRIMARY_OWNER_EMAIL})).status,403);

  const view=await dashboard.onRequestGet({request:request('/api/admin-dashboard',developerToken),env});
  assert.equal(view.status,200);const data=await view.json();assert.equal(data.user.role,'Administrator');assert.equal(data.user.canManageAdmins,false);assert.equal(data.user.hasPassword,false);
  // Supplying a different email must not let an admin overwrite the owner password.
  result=await dashboard.onRequestPost({request:request('/api/admin-dashboard',developerToken,{action:'set_password',email:PRIMARY_OWNER_EMAIL,password:'Developer test password 123!'}),env});
  assert.equal(result.status,200);assert.equal(sql.prepare('SELECT password_hash FROM admin_users WHERE email=?').get(PRIMARY_OWNER_EMAIL).password_hash,'preserve-owner-password');
  assert.ok(sql.prepare('SELECT password_hash FROM admin_users WHERE email=?').get(developer).password_hash);
  assert.equal((await dashboard.onRequestPost({request:request('/api/admin-dashboard',developerToken,{action:'set_password',password:'A password from another origin'},'https://untrusted.invalid'),env})).status,403);
  assert.equal((await signIn(developer,'login','incorrect')).status,403);
  const passwordLogin=await signIn(developer,'login','Developer test password 123!');assert.equal(passwordLogin.status,200);
  const secondToken=passwordLogin.headers.get('Set-Cookie').match(/^ks_admin=([^;]+)/)[1];
  assert.equal((await business.onRequestGet({request:request('/api/business',developerToken),env})).status,200);
  assert.equal((await demo({request:request('/api/owner-demo',developerToken,{role:'head'}),env})).status,200);
  assert.equal((await review({request:request('/api/session-review',developerToken,{role:'owner',action:'continue',period:'week'}),env})).status,200);
  const subscription={action:'subscribe',endpoint:'https://web.push.apple.com/named-admin-fixture',token:'a'.repeat(64)};
  assert.equal((await push({request:request('/api/owner-push',developerToken,subscription),env})).status,200);

  await signIn(developer);const unusedLink=nextLink();
  const oldSession=sql.prepare('SELECT * FROM admin_sessions WHERE token_hash=?').get(await digest(developerToken));
  const oldLogin=sql.prepare('SELECT * FROM admin_login_tokens WHERE token_hash=?').get(await digest(unusedLink.searchParams.get('token')));
  // An inactive grant alone blocks access, even if credential cleanup has not run.
  sql.prepare("UPDATE admin_grants SET status='revoked' WHERE email=?").run(developer);
  assert.equal(await authenticate(request('/admin',developerToken),db),null);
  assert.equal((await auth.onRequestGet({request:new Request(unusedLink),env})).status,410);
  assert.equal((await review({request:request('/api/session-review',developerToken,{role:'owner',action:'continue',period:'week'}),env})).status,401);
  // Complete actual offboarding through the owner-only endpoint.
  result=await manageAs(ownerToken,{action:'revoke',email:developer});assert.equal(result.status,200);
  for(const table of ['admin_sessions','admin_login_tokens','admin_users','owner_push_devices'])assert.equal(sql.prepare('SELECT count(*) AS n FROM '+table+' WHERE email=?').get(developer).n,0,table+' is cleared');
  assert.equal(sql.prepare("SELECT count(*) AS n FROM session_reviews WHERE role='owner'").get().n,0);
  assert.equal((await business.onRequestGet({request:request('/api/business',secondToken),env})).status,401);
  assert.equal((await dashboard.onRequestGet({request:request('/api/admin-dashboard',developerToken),env})).status,401);
  assert.equal((await dashboard.onRequestPost({request:request('/api/admin-dashboard',developerToken,{action:'set_password',password:'Revoked password 123!'}),env})).status,401);
  assert.equal((await demo({request:request('/api/owner-demo',developerToken,{role:'head'}),env})).status,401);
  assert.equal((await push({request:request('/api/owner-push',developerToken,subscription),env})).status,401);
  const mailCount=mails.length;await signIn(developer);assert.equal(mails.length,mailCount);
  assert.equal((await authenticate(request('/admin',ownerToken),db)).isPrimaryOwner,true);

  // Re-granting creates a new generation. Even old rows restored by a delayed
  // request or backup cannot become valid credentials for the new grant.
  await manageAs(ownerToken,{action:'grant',email:developer,name:'Developer'});
  const newIdentity=await adminIdentity(db,developer);assert.notEqual(newIdentity.grantId,firstGrant);
  sql.prepare('INSERT INTO admin_sessions(id,email,token_hash,expires_at,created_at) VALUES(?,?,?,?,?)').run(oldSession.id,oldSession.email,oldSession.token_hash,oldSession.expires_at,oldSession.created_at);
  sql.prepare('INSERT INTO admin_login_tokens(id,email,token_hash,expires_at,used_at,created_at) VALUES(?,?,?,?,?,?)').run(oldLogin.id,oldLogin.email,oldLogin.token_hash,oldLogin.expires_at,oldLogin.used_at,oldLogin.created_at);
  assert.equal(await authenticate(request('/admin',developerToken),db),null);
  assert.equal((await auth.onRequestGet({request:new Request(unusedLink),env})).status,410);
  assert.equal(await createAdminSession(db,firstIdentity,3600),null,'in-flight old-generation issuance fails');
  const fresh=await createAdminSession(db,newIdentity,3600);assert.ok(fresh);
  assert.equal((await authenticate(request('/admin',fresh.token),db)).email,developer);
  const forged='f'.repeat(64);sql.prepare('INSERT INTO admin_sessions(id,email,token_hash,expires_at) VALUES(?,?,?,?)').run('unversioned',developer,await digest(forged),'2099-01-01');
  assert.equal(await authenticate(request('/admin',forged),db),null,'non-owner legacy-format tokens are not accepted');
  assert.equal(await authenticate(request('/admin','%invalid'),db),null,'malformed cookie is rejected');
  assert.equal((await manageAs(ownerToken)).status,200);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM admin_access_events WHERE email=?').get(developer).n,3);
  assert.ok(adminToken(newIdentity).startsWith(newIdentity.grantId+'.'));
  console.log('PASS: named admin grant, email/password sign-in, all admin surfaces, owner protection, unauthorized provisioning, CSRF, own-password-only updates, immediate revocation, session/link/device cleanup, re-grant generation isolation, and in-flight issuance. No real emails sent.');
}finally{globalThis.fetch=realFetch;sql.close()}
