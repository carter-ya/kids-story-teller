import {narratorChoices} from './providers.mjs';
import {sendEmailCode,verifyEmailCode} from './email.mjs';
import {owner,accountList} from './accounts.mjs';
import {admin,ApiError,hash,json,newToken,readJson,requireValue,validProvider} from './common.mjs';

const ttl=14*86400;
function cookie(req,value,age) {
  const secure=new URL(req.url).protocol==='https:'?'; Secure':'';
  return 'story_session='+value+'; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age+secure;
}
export async function sessionFor(req,env) {
  const token=req.headers.get('Cookie')?.match(/(?:^|;\s*)story_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  if(!token)return null;
  return env.DB.prepare('SELECT * FROM sessions WHERE token=? AND expires>unixepoch()').bind(await hash(token)).first();
}
async function sessionResponse(req,env,family,kid,old,extra={},adult='owner'){
  const token=newToken();
  const batch=[env.DB.prepare("INSERT INTO sessions(token,family,kid,expires,adult) SELECT ?,?,?,unixepoch()+?,? WHERE ?='owner' OR EXISTS(SELECT 1 FROM adult_accounts WHERE family=? AND id=? AND pending=0)").bind(await hash(token),family,kid,ttl,adult,adult,family,adult)];
  if(old)batch.push(env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(old.token));
  const [insert]=await env.DB.batch(batch);requireValue(insert.meta.changes,403,'成人账户已撤销。');
  return json({family,kid,adult:kid?null:adult,...extra},200,{'Set-Cookie':cookie(req,token,ttl)});
}
export async function apiSession(req,env,path,session){
  if(path==='/api/session'&&req.method==='GET'){
    return json({cloud:true,voices:{openai:narratorChoices('openai'),deepseek:narratorChoices('deepseek')},turnstileSiteKey:env.TURNSTILE_SITE_KEY||'',family:session?.family||null,kid:session?.kid||null,adult:session?.kid?null:session?.adult});
  }
  if(req.method!=='POST')return;
  if(path==='/api/session/email/send')return sendEmailCode(req,env);
  if(path==='/api/session/email/verify'){
    const {family,adult}=await verifyEmailCode(req,env,session);
    return sessionResponse(req,env,family,null,session,{},adult);
  }
  if(path==='/api/session/logout'){
    if(session)await env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(session.token).run();
    return json({},200,{'Set-Cookie':cookie(req,'',0)});
  }
  if(path==='/api/session/child'){
    admin(session);const {kid}=await readJson(req);
    const {state}=await shelf(env,session.family);
    requireValue(state?.people.some(p=>p.kind==='孩子'&&p.id===kid),404,'找不到听众。');
    return sessionResponse(req,env,session.family,kid,session,{},session.adult);
  }
}
export async function shelf(env,family){
  const row=await env.DB.prepare('SELECT revision,shelf_key,media_bytes,reserved FROM families WHERE id=?').bind(family).first();
  requireValue(row,404,'家庭不存在。');
  const object=row.shelf_key?await env.FILES.get(row.shelf_key):null;
  requireValue(!row.shelf_key||object,503,'暂时无法读取书架。');
  return {...row,state:object?await object.json():null};
}
export function publishedIds(story){
  return story.published?.tracks??(story.published?[story.published.rid]:[]);
}
function childView(s,kid){
  if(!s)return null;
  requireValue(s.people.some(p=>p.id===kid&&p.kind==='孩子'),403,'听众已移除。');
  const records=s.stories.filter(x=>!x.archived&&x.published?.kids.includes(kid)).map(x=>{
    const recordings=x.recordings.filter(r=>publishedIds(x).includes(r.id));
    if(!recordings.length)return null;
    return {id:x.id,title:x.published.title||recordings[0].title,series:x.series,archived:false,
      published:{...x.published,kids:[kid]},recordings};
  }).filter(Boolean);
  return {version:1,kid,people:s.people.filter(p=>p.id===kid),stories:records,configs:[],jobs:{},usage:[],
    plazaShelf:(s.plazaShelf||[]).filter(b=>b.kids.includes(kid)).map(b=>({...b,kids:[kid]})),
    prefs:{[kid]:s.prefs?.[kid]||{}},favorites:{[kid]:s.favorites?.[kid]||[]},progress:Object.fromEntries(Object.entries(s.progress||{}).filter(([key])=>key.startsWith(kid+':')))};
}
function validateShelf(s){
  requireValue(s && Array.isArray(s.people)&&s.people.length>0&&s.people.length<=20,400,'每个家庭最多 20 人。');
  requireValue(Array.isArray(s.stories)&&s.stories.length<=100,400,'每个家庭最多 100 篇故事。');
  const ids=values=>values.every(x=>typeof x?.id==='string' && /^[\w-]{1,96}$/.test(x.id))&&new Set(values.map(x=>x.id)).size===values.length;
  const imports=s.plazaShelf??[];
  requireValue(Array.isArray(imports)&&imports.length+s.stories.length<=100&&ids(imports),400,'每个家庭最多可收藏和创作 100 部故事。');
  for(const book of imports){
    requireValue(/^plaza-[a-f0-9-]{36}$/.test(book.id)&&typeof book.title==='string'&&Array.isArray(book.kids)&&
      book.kids.every(k=>s.people.some(p=>p.kind==='孩子'&&p.id===k))&&Array.isArray(book.tracks)&&book.tracks.length&&ids(book.tracks)&&
      book.tracks.every(t=>typeof t.text==='string'&&typeof t.title==='string'&&Number.isFinite(t.duration)),400,'无效的广场书架记录。');
  }
  requireValue(ids(s.people)&&ids(s.stories)&&s.people.every(p=>['成人','孩子'].includes(p.kind)&&typeof p.name==='string'),400,'无效的成员或故事。');
  requireValue(Array.isArray(s.configs)&&s.configs.every(c=>c && !['key','apiKey','secret','pass'].some(k=>k in c)),400,'凭据必须使用密钥接口。');
  for(const s1 of s.stories){
    requireValue(Array.isArray(s1.recordings)&&ids(s1.recordings)&&Array.isArray(s1.versions)&&typeof s1.text==='string'&&typeof s1.title==='string',400,'无效的故事版本。');
    if(s1.published?.tracks!==undefined){
      const tracks=s1.published.tracks;
      requireValue(Array.isArray(tracks)&&tracks.length>0&&tracks[0]===s1.published.rid&&
        tracks.every(id=>s1.recordings.some(r=>r.id===id))&&new Set(tracks).size===tracks.length,400,'无效的发布章节。');
    }
  }
}
function longChapterNames(text){
  const names=[];
  for(const match of (text||'').matchAll(/^第[ \t]*[0-9零〇一二两三四五六七八九十百千]+[ \t]*章[ \t　：:、·—-]([^\n]*)$/gm)){
    const name=match[1].trim();
    if([...name].length>24)names.push(name);
  }
  return names;
}
async function validateChangedTitles(env,previous,stories){
  let oldStories;
  for(const story of stories){
    const title=story.title.trim(),invalidBook=!title||/[\r\n]/.test(title)||[...title].length>48;
    const invalidChapters=longChapterNames(story.text);
    if(!invalidBook&&!invalidChapters.length)continue;
    // Older shelves accepted longer titles. Allow editing those drafts and restoring their saved versions.
    if(!oldStories){
      const object=previous.shelf_key&&await env.FILES.get(previous.shelf_key);
      requireValue(!previous.shelf_key||object,503,'暂时无法读取原书架。');
      oldStories=(object?(await object.json()).stories:[]);
    }
    const old=oldStories.find(s=>s.id===story.id);
    const versions=old?[old,...old.versions]:[];
    requireValue(!invalidBook||versions.some(v=>v?.title===story.title),400,'书名须为 1 到 48 个字符。');
    if(invalidChapters.length){
      const existing=new Set(versions.flatMap(v=>typeof v?.text==='string'?longChapterNames(v.text):[]));
      requireValue(invalidChapters.every(name=>existing.has(name)),400,'章名最多 24 个字符。');
    }
  }
}
export async function saveShelf(env,family,revision,state,requiredShare=null){
  validateShelf(state);
  const payload=JSON.stringify(state),size=new TextEncoder().encode(payload).length;
  const previous=await env.DB.prepare('SELECT revision,shelf_key,media_bytes,reserved FROM families WHERE id=?').bind(family).first();
  requireValue(previous.revision===revision,409,'另一台设备已修改书架，请重新载入后再编辑。');
  requireValue(size+previous.media_bytes+previous.reserved<=100000000,413,'家庭空间不足。');
  await validateChangedTitles(env,previous,state.stories);
  const key=family+'/shelves/'+crypto.randomUUID();
  // A delayed garbage-collection record also covers interrupted writes.
  await env.DB.prepare('INSERT INTO chores VALUES(?,?,unixepoch()+86400)').bind(key,family).run();
  await env.FILES.put(key,payload);
  const update=env.DB.prepare('UPDATE families SET revision=revision+1,shelf_key=?,content_bytes=?,profile_count=? WHERE ?+(SELECT count(*) FROM adult_accounts WHERE family=? AND pending=0)<=20 AND id=? AND revision=? AND ?+reserved+media_bytes<=100000000 AND (? IS NULL OR EXISTS(SELECT 1 FROM plaza_stories WHERE id=?))').bind(key,size,state.people.length,state.people.length,family,family,revision,size,requiredShare,requiredShare);
  // Revoke publications together with deletion, archiving or withdrawal of the source story.
  const visible=state.stories.filter(s=>!s.archived&&s.published?.kids?.length).map(s=>s.id);
  const [changed]=await env.DB.batch([update,env.DB.prepare(`DELETE FROM plaza_stories WHERE family=?
    AND story NOT IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM families WHERE id=? AND shelf_key=?)`)
    .bind(family,JSON.stringify(visible),family,key)]);
  if(!changed.meta.changes){
    const accepted=await env.DB.prepare('SELECT count(*) AS count FROM adult_accounts WHERE family=? AND pending=0').bind(family).first();
    requireValue(state.people.length+accepted.count<=20,422,'家庭已满 20 人，请先整理成员。');
  }
  requireValue(changed.meta.changes===1,409,'书架版本或剩余空间已变化，请重新载入。');
  return revision+1;
}
export async function pruneWithdrawnBooks(env,state){
  if(!state?.plazaShelf?.length)return;
  const ids=state.plazaShelf.map(b=>b.id);
  const rows=await env.DB.prepare('SELECT id FROM plaza_stories WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all();
  const available=new Set(rows.results.map(r=>r.id));
  state.plazaShelf=state.plazaShelf.filter(b=>available.has(b.id));
}
export async function apiShelf(req,env,session){
  if(req.method==='GET'){
    const row=await shelf(env,session.family);
    await pruneWithdrawnBooks(env,row.state);
    return json({accounts:session.kid?[]:await accountList(env,session.family),revision:row.revision,state:session.kid?childView(row.state,session.kid):row.state,mediaBytes:row.media_bytes});
  }
  if(req.method==='PUT'){
    admin(session);const {revision,state}=await readJson(req,8000000);
    if(session.adult!=='owner'){
      const existing=await shelf(env,session.family);
      requireValue(JSON.stringify(state.people)===JSON.stringify(existing.state?.people),403,'成员管理需要管理员身份。');
    }
    return json({revision:await saveShelf(env,session.family,revision,state)});
  }
  if(req.method==='PATCH'){
    const {id,favorite,progress,recording}=await readJson(req);const kid=session.kid;
    requireValue(kid&&typeof id==='string'&&id.length<=96,400,'无效的听众操作。');
    const {revision,state}=await shelf(env,session.family);
    requireValue(state?.people.some(p=>p.id===kid&&p.kind==='孩子'),403,'听众已移除。');
    const item=state.stories.find(s=>s.id===id&&!s.archived&&s.published?.kids.includes(kid));
    await pruneWithdrawnBooks(env,state);
    const shared=state.plazaShelf?.find(b=>b.id===id&&b.kids.includes(kid));
    requireValue(item||shared||['fox','rabbit','bear'].includes(id),404,'找不到这篇故事。');
    state.favorites??={};state.progress??={};
    if(typeof favorite==='boolean'){
      const set=new Set(state.favorites[kid]||[]);if(favorite)set.add(id);else set.delete(id);state.favorites[kid]=[...set];
    }
    if(Number.isFinite(progress)&&progress>=0){
      const rid=recording??item?.published.rid??shared?.tracks[0]?.id??'sample';
      requireValue(item?publishedIds(item).includes(rid):shared?shared.tracks.some(t=>t.id===rid):rid==='sample',404,'找不到这段朗读。');
      state.progress[[kid,id,rid].join(':')]={pos:progress,at:Date.now()};
    }
    return json({revision:await saveShelf(env,session.family,revision,state)});
  }
  throw new ApiError(405,'不支持此方法。');
}
async function vaultKey(env){
  requireValue(typeof env.VAULT_KEY==='string'&&/^[a-f0-9]{64}$/i.test(env.VAULT_KEY),503,'服务器尚未配置凭据加密。');
  return crypto.subtle.importKey('raw',Uint8Array.from(env.VAULT_KEY.match(/../g),x=>parseInt(x,16)),{name:'AES-GCM'},false,['encrypt','decrypt']);
}
const aad=(family,provider)=>new TextEncoder().encode(family+'/'+provider);
export async function getSecret(env,family,provider){
  const row=await env.DB.prepare('SELECT encrypted FROM credentials WHERE family=? AND provider=?').bind(family,provider).first();
  requireValue(row,422,'请先为这个服务商保存 API Key。');
  const b=Uint8Array.from(atob(row.encrypted),c=>c.charCodeAt(0));
  return decrypt(env,family,provider,b);
}
export async function decrypt(env,family,provider,b){
  const value=await crypto.subtle.decrypt({name:'AES-GCM',iv:b.slice(0,12),additionalData:aad(family,provider)},await vaultKey(env),b.slice(12));
  return new TextDecoder().decode(value);
}
export async function credentials(req,env,session,provider){
  owner(session);validProvider(provider);
  if(req.method==='GET'){
    const row=await env.DB.prepare('SELECT 1 AS ok FROM credentials WHERE family=? AND provider=?').bind(session.family,provider).first();
    return json({configured:!!row});
  }
  if(req.method==='DELETE'){
    await env.DB.prepare('DELETE FROM credentials WHERE family=? AND provider=?').bind(session.family,provider).run();return json({});
  }
  requireValue(req.method==='PUT',405,'不支持此方法。');
  const {key}=await readJson(req,4096);
  requireValue(typeof key==='string'&&/^[!-~]{8,512}$/.test(key),400,'请输入完整的 API Key。');
  const encoded=await encrypt(env,session.family,provider,key);
  await env.DB.prepare('INSERT INTO credentials VALUES(?,?,?) ON CONFLICT(family,provider) DO UPDATE SET encrypted=excluded.encrypted').bind(session.family,provider,encoded).run();
  return json({configured:true});
}
export async function collectShelves(env){
  const rows=await env.DB.prepare('SELECT * FROM chores WHERE after<=unixepoch() LIMIT 50').all();
  for(const r of rows.results){
    const current=await env.DB.prepare('SELECT shelf_key FROM families WHERE id=?').bind(r.family).first();
    if(current?.shelf_key===r.object_key){
      await env.DB.prepare('UPDATE chores SET after=unixepoch()+86400 WHERE object_key=?').bind(r.object_key).run();
    }else{
      await env.FILES.delete(r.object_key);
      await env.DB.prepare('DELETE FROM chores WHERE object_key=?').bind(r.object_key).run();
    }
  }
  await env.DB.prepare('DELETE FROM sessions WHERE expires<unixepoch()').run();
}

export async function encrypt(env,family,provider,key){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(family,provider)},await vaultKey(env),new TextEncoder().encode(key)));
  return btoa(String.fromCharCode(...iv,...encrypted));
}
