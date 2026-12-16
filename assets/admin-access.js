const byId=id=>document.getElementById(id);
let mounted=false;
async function call(body){
  const response=await fetch('/api/admin-access',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'Admin access could not be loaded.');
  return data;
}
async function refresh(){
  const data=await call(),list=byId('adminAccessList');list.replaceChildren();
  for(const person of [{...data.owner,status:'active'},...data.administrators]){
    const row=document.createElement('div');row.className='row';
    const detail=document.createElement('div'),title=document.createElement('strong'),email=document.createElement('div');
    title.textContent=person.name;email.className='muted';email.textContent=person.email;detail.append(title,email);row.append(detail);
    const status=document.createElement('span');status.className='muted';
    status.textContent=person.protected?'Original owner · protected':person.status==='active'?'Administrator':'Access removed';row.append(status);
    if(!person.protected&&person.status==='active'){
      const button=document.createElement('button');button.className='button danger';button.type='button';button.dataset.revokeAdmin=person.email;button.textContent='Remove access';row.append(button);
    }
    list.append(row);
  }
}
export async function mount(){
  byId('adminAccessPanel').classList.remove('hidden');
  if(!mounted){
    mounted=true;
    byId('adminAccessForm').addEventListener('submit',async event=>{
      event.preventDefault();const button=event.target.querySelector('button'),status=byId('adminAccessStatus');button.disabled=true;status.textContent='Adding access…';
      try{
        const data=await call({action:'grant',name:byId('adminAccessName').value,email:byId('adminAccessEmail').value});
        event.target.reset();await refresh();status.textContent='Access added for '+data.email+'. Share '+data.signInUrl+' and ask them to use their own email with “Email Me a Setup / Recovery Link.”';
      }catch(error){status.textContent=error.message}finally{button.disabled=false}
    });
    byId('adminAccessList').addEventListener('click',async event=>{
      const button=event.target.closest('[data-revoke-admin]');if(!button)return;
      const email=button.dataset.revokeAdmin;
      if(!confirm('Remove '+email+' from the admin console and end their admin sessions?'))return;
      const status=byId('adminAccessStatus');button.disabled=true;status.textContent='Removing access…';
      try{await call({action:'revoke',email});await refresh();status.textContent='Admin console access removed for '+email+'. GitHub and hosting access are managed separately.'}
      catch(error){status.textContent=error.message;button.disabled=false}
    });
  }
  try{await refresh()}catch(error){byId('adminAccessStatus').textContent=error.message}
}
