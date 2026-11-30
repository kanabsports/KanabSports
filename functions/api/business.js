const OWNER_EMAIL='howdy@kanabsports.com';

export async function onRequestGet({request,env}){
  if(!env.SPORTS_DB)return json({error:'Database unavailable.'},503);
  const session=await authenticate(request,env.SPORTS_DB);if(!session)return json({error:'Unauthorized.'},401);
  await schema(env.SPORTS_DB);await seedStartingLedger(env.SPORTS_DB);await seedAlways(env.SPORTS_DB);await postMonthlyExpenses(env.SPORTS_DB);
  const [transactions,sponsors,mileage,categories]=await Promise.all([
    env.SPORTS_DB.prepare(`SELECT id,type,date,amount,category,vendor,description,source,created_at FROM business_transactions ORDER BY date DESC,created_at DESC`).all(),
    env.SPORTS_DB.prepare(`SELECT id,name,contact_email,amount,frequency,status,next_due,notes,created_at,updated_at FROM business_sponsors ORDER BY name`).all(),
    env.SPORTS_DB.prepare(`SELECT id,date,starting_point,destination,purpose,miles,notes,created_at FROM business_mileage ORDER BY date DESC,created_at DESC`).all(),
    env.SPORTS_DB.prepare(`SELECT name FROM business_categories ORDER BY name COLLATE NOCASE`).all()
  ]);
  return json({categories:(categories.results||[]).map(x=>x.name),transactions:transactions.results||[],sponsors:sponsors.results||[],mileage:mileage.results||[]});
}

export async function onRequestPost({request,env}){
  if(!env.SPORTS_DB)return json({error:'Database unavailable.'},503);
  const session=await authenticate(request,env.SPORTS_DB);if(!session)return json({error:'Unauthorized.'},401);
  await schema(env.SPORTS_DB);await seedStartingLedger(env.SPORTS_DB);await seedAlways(env.SPORTS_DB);await postMonthlyExpenses(env.SPORTS_DB);
  try{
    const body=await request.json(),action=clean(body.action,30),type=clean(body.type,30);
    if(!['add','update'].includes(action))return json({error:'Unsupported action.'},400);
    const editing=action==='update',entryId=clean(body.id,100);
    if(editing){
      const table=type==='mileage'?'business_mileage':type==='sponsor'?'business_sponsors':['expense','income'].includes(type)?'business_transactions':null;
      if(!table||!entryId)return json({error:'A valid entry is required.'},400);
      const existing=await env.SPORTS_DB.prepare(`SELECT * FROM ${table} WHERE id=?`).bind(entryId).first();
      if(!existing||(table==='business_transactions'&&existing.type!==type))return json({error:'Entry not found. Reload the ledger and try again.'},404);
    }
    if(type==='expense'||type==='income'){
      const magnitude=number(body.amount),amount=body.refund==='yes'?-magnitude:magnitude;if(!Number.isFinite(Number(body.amount))||magnitude<=0)return json({error:'Enter an amount greater than zero.'},400);
      const key=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.requestId||'')?body.requestId:null;
      const id=editing?entryId:key||crypto.randomUUID(),date=cleanDate(body.date),category=clean(body.category,120),vendor=clean(body.vendor,160),description=clean(body.description,300);
      if(!date)return json({error:'Date is required.'},400);
      const save=editing
        ?env.SPORTS_DB.prepare(`UPDATE business_transactions SET date=?,amount=?,category=?,vendor=?,description=? WHERE id=? AND type=?`).bind(date,amount,category,vendor,description,id,type)
        :env.SPORTS_DB.prepare(`INSERT INTO business_transactions (id,type,date,amount,category,vendor,description,source,created_at) VALUES (?,?,?,?,?,?,?,'manual',datetime('now')) ON CONFLICT(id) DO NOTHING`).bind(id,type,date,amount,category,vendor,description);
      const statements=[save];
      if(!editing&&type==='expense'&&body.monthly==='yes'){
        if(!key)return json({error:'Reopen the expense form before saving a recurring entry.'},400);
        statements.push(env.SPORTS_DB.prepare(`INSERT OR IGNORE INTO business_monthly (id,start_date,amount,category,vendor,description) VALUES (?,?,?,?,?,?)`).bind(id,date,amount,category,vendor,description));
      }if(category)statements.push(env.SPORTS_DB.prepare(`INSERT OR IGNORE INTO business_categories (name) VALUES (?)`).bind(category));
      await env.SPORTS_DB.batch(statements);
      if(key&&!editing){const row=await env.SPORTS_DB.prepare('SELECT * FROM business_transactions WHERE id=?').bind(id).first();if(!row||Object.entries({type,date,amount,category,vendor,description}).some(([k,v])=>row[k]!==v))return json({error:'An earlier version of this entry was already saved. Check the ledger before editing it.'},409)}
      return json({success:true,id});
    }
    if(type==='mileage'){
      const id=editing?entryId:crypto.randomUUID(),date=cleanDate(body.date),miles=number(body.miles),purpose=clean(body.purpose||body.description,240);
      if(!date||!Number.isFinite(Number(body.miles))||miles<=0)return json({error:'Date and miles are required.'},400);
      if(editing)await env.SPORTS_DB.prepare(`UPDATE business_mileage SET date=?,starting_point=?,destination=?,purpose=?,miles=? WHERE id=?`).bind(date,clean(body.starting_point,160),clean(body.destination,160),purpose,miles,id).run();
      else await env.SPORTS_DB.prepare(`INSERT INTO business_mileage (id,date,starting_point,destination,purpose,miles,notes,created_at) VALUES (?,?,?,?,?,?,?,datetime('now'))`).bind(id,date,clean(body.starting_point,160),clean(body.destination,160),purpose,miles,clean(body.notes,400)).run();
      return json({success:true,id});
    }
    if(type==='sponsor'){
      const id=editing?entryId:crypto.randomUUID(),name=clean(body.vendor||body.description,180),amount=number(body.amount),frequency=choice(body.frequency,['Monthly','Quarterly','Annual'],'Annual'),status=choice(body.status,['Due','Paid','Overdue'],'Due'),nextDue=cleanDate(body.next_due,true),email=cleanEmail(body.contact_email);
      if(!Number.isFinite(Number(body.amount))||Number(body.amount)<0)return json({error:'Enter a valid sponsor amount.'},400);
      if(!name)return json({error:'Sponsor name is required.'},400);
      if(editing)await env.SPORTS_DB.prepare(`UPDATE business_sponsors SET name=?,contact_email=?,amount=?,frequency=?,status=?,next_due=?,updated_at=datetime('now') WHERE id=?`).bind(name,email,amount,frequency,status,nextDue,id).run();
      else await env.SPORTS_DB.prepare(`INSERT INTO business_sponsors (id,name,contact_email,amount,frequency,status,next_due,notes,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`).bind(id,name,email,amount,frequency,status,nextDue,clean(body.notes,500)).run();
      return json({success:true,id});
    }
    return json({error:'Unknown entry type.'},400);
  }catch(error){console.error('business api error',error);return json({error:'The entry could not be saved.'},500)}
}

async function schema(db){
  await db.prepare(`CREATE TABLE IF NOT EXISTS business_categories (name TEXT PRIMARY KEY COLLATE NOCASE)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS business_transactions (id TEXT PRIMARY KEY,type TEXT NOT NULL,date TEXT NOT NULL,amount REAL NOT NULL DEFAULT 0,category TEXT,vendor TEXT,description TEXT,source TEXT NOT NULL DEFAULT 'manual',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS business_sponsors (id TEXT PRIMARY KEY,name TEXT NOT NULL,contact_email TEXT,amount REAL NOT NULL DEFAULT 0,frequency TEXT NOT NULL DEFAULT 'Annual',status TEXT NOT NULL DEFAULT 'Due',next_due TEXT,notes TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS business_mileage (id TEXT PRIMARY KEY,date TEXT NOT NULL,starting_point TEXT,destination TEXT,purpose TEXT NOT NULL,miles REAL NOT NULL DEFAULT 0,notes TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`INSERT OR IGNORE INTO business_categories (name) SELECT DISTINCT TRIM(category) FROM business_transactions WHERE TRIM(COALESCE(category,''))<>''`).run();
}

// Materialize each due month on ledger access. Fixed IDs preserve later edits and make retries safe.
async function postMonthlyExpenses(db){
  await db.prepare(`CREATE TABLE IF NOT EXISTS business_monthly (
    id TEXT PRIMARY KEY,start_date TEXT NOT NULL,amount REAL NOT NULL,category TEXT,vendor TEXT,description TEXT
  )`).run();
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Denver',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  await db.prepare(`WITH RECURSIVE months(id,month) AS (
    SELECT id,date(start_date,'start of month','+1 month') FROM business_monthly
    UNION ALL SELECT id,date(month,'+1 month') FROM months WHERE month < date(?1,'start of month')
  ), due AS (
    SELECT r.*,min(date(m.month,'+1 month','-1 day'),substr(m.month,1,8)||substr(r.start_date,9,2)) AS due_date
    FROM months m JOIN business_monthly r ON m.id=r.id
  ) INSERT OR IGNORE INTO business_transactions(id,type,date,amount,category,vendor,description,source)
    SELECT id||':'||due_date,'expense',due_date,amount,category,vendor,description,'monthly' FROM due WHERE due_date<=?1`).bind(today).run();
}

async function seedAlways(db){
  // Remember this one-time import so editing a matched manual entry cannot recreate it.
  await db.prepare(`CREATE TABLE IF NOT EXISTS business_migrations (id TEXT PRIMARY KEY)`).run();
  if(await db.prepare(`SELECT id FROM business_migrations WHERE id='invideo-starting-ledger'`).first())return;
  // Match existing manual entries as well as the stable seed ID. Atomic statement
  // prevents duplicate insertion when two owner tabs load simultaneously.
  await db.batch([db.prepare(`INSERT OR IGNORE INTO business_transactions
    (id,type,date,amount,category,vendor,description,source,created_at)
    SELECT 'seed-invideo','expense','2026-10-06',20.21,'Software','Invideo','Video creation software','starting-ledger',datetime('now')
    WHERE NOT EXISTS (SELECT 1 FROM business_transactions
      WHERE type='expense' AND date='2026-10-06' AND ROUND(amount,2)=20.21
      AND (LOWER(TRIM(vendor)) IN ('invideo','@invideo','invideo ai') OR LOWER(description) LIKE '%invideo%'))`),db.prepare(`INSERT OR IGNORE INTO business_migrations (id) VALUES ('invideo-starting-ledger')`)]);
}

async function seedStartingLedger(db){
  const row=await db.prepare(`SELECT COUNT(*) AS count FROM business_transactions`).first();if(Number(row?.count||0)>0)return;
  const seeds=[
    ['seed-godaddy','expense','2026-09-13',93.18,'Website & Domains','GoDaddy','kanabsports.com + Better Out East URL purchase','starting-ledger'],
    ['seed-m365','expense','2026-09-13',25.90,'Email & Software','Microsoft 365','Kanab Sports Email Essentials annual plan','starting-ledger'],
    ['seed-credits','expense','2026-09-13',4.00,'Software','Credits','Credits','starting-ledger'],
    ['seed-tapstitch-main','expense','2026-08-29',116.18,'Apparel Samples','TapStitch','Apparel sample order 1543236378551373824','starting-ledger'],
    ['seed-tapstitch-tee','expense','2026-09-13',13.84,'Apparel Samples','TapStitch','Tee sample order','starting-ledger'],
    ['seed-printify','expense','2026-09-13',17.71,'Apparel Samples','Printify','Tee sample','starting-ledger'],

  ];
  for(const s of seeds)await db.prepare(`INSERT OR IGNORE INTO business_transactions (id,type,date,amount,category,vendor,description,source,created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))`).bind(...s).run();
}

async function authenticate(request,db){await authSchema(db);const cookie=request.headers.get('Cookie')||'',match=cookie.match(/(?:^|;\s*)ks_admin=([^;]+)/);if(!match)return null;const hash=await sha256(decodeURIComponent(match[1]));return db.prepare(`SELECT email FROM admin_sessions WHERE token_hash=? AND email=? AND datetime(expires_at)>datetime('now') LIMIT 1`).bind(hash,OWNER_EMAIL).first()}
async function authSchema(db){await db.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (id TEXT PRIMARY KEY,email TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run()}
async function sha256(v){const h=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v));return Array.from(new Uint8Array(h),b=>b.toString(16).padStart(2,'0')).join('')}
function clean(v,max=500){return String(v||'').replace(/[\u0000-\u001F\u007F]/g,' ').trim().slice(0,max)}
function cleanDate(v,allowBlank=false){const s=clean(v,20);if(!s)return allowBlank?'':'';return /^\d{4}-\d{2}-\d{2}$/.test(s)?s:''}
function cleanEmail(v){const s=clean(v,254).toLowerCase();return !s||/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)?s:''}
function number(v){const n=Number(v);return Number.isFinite(n)?Math.round(n*100)/100:0}
function choice(v,allowed,fallback){const s=clean(v,40);return allowed.includes(s)?s:fallback}
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}})}
