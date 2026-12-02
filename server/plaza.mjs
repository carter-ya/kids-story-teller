import {admin,json,readJson,requireValue} from './common.mjs';
import {pruneWithdrawnBooks,publishedIds,saveShelf,shelf} from './family.mjs';
import {serveAudio} from './generation.mjs';
import {coverKey} from './assets.mjs';

const safeCover=id=>typeof id==='string'&&(['fox','bear','rabbit'].includes(id)||/^cover-[a-f0-9-]{36}$/.test(id))?id:'fox';

function publishedEdition(story){
  requireValue(story && !story.archived && story.published?.kids?.length,409,'请先将故事和朗读放进家庭书架。');
  const cover=safeCover(story.published.cover);
  const tracks=publishedIds(story).map(id=>{
    const r=story.recordings.find(t=>t.id===id);
    requireValue(r?.cloud && /^[\w-]{12,64}$/.test(id) && typeof r.text==='string',409,'请先为每个上架章节生成云端朗读。');
    const timing=Array.isArray(r.timing)?r.timing.filter(mark=>Array.isArray(mark)&&mark.length===2&&mark.every(Number.isFinite)):undefined;
    return {id,text:r.text,title:r.chapter===undefined?'':String(r.title||''),duration:Number(r.duration)||0,cover:safeCover(r.cover||cover),timing};
  });
  requireValue(tracks.length,409,'这部故事还没有上架朗读。');
  return {title:String(story.published.title||story.recordings.find(r=>r.id===tracks[0].id)?.title||'故事'),cover,tracks};
}

export async function plaza(req,env,session,id,media,asset){
  const db=env.DB,url=new URL(req.url);
  if(!media||media==='shelf')admin(session);
  if(!id && req.method==='GET'){
    if(url.searchParams.has('story')){
      const row=await db.prepare('SELECT id FROM plaza_stories WHERE family=? AND story=?').bind(session.family,url.searchParams.get('story')).first();
      return json({id:row?.id||null});
    }
    const before=Number(url.searchParams.get('before')||Number.MAX_SAFE_INTEGER);
    requireValue(Number.isSafeInteger(before)&&before>0,400,'无效的广场分页。');
    const rows=(await db.prepare(`SELECT seq,id,family=? AS mine,json_extract(edition,'$.title') AS title,
      json_extract(edition,'$.cover') AS cover,json_array_length(edition,'$.tracks') AS chapters
      FROM plaza_stories WHERE seq<? ORDER BY seq DESC LIMIT 25`).bind(session.family,before).all()).results;
    return json({stories:rows.slice(0,24),next:rows.length>24?rows[23].seq:null});
  }
  if(!id && req.method==='POST'){
    const {story,revision}=await readJson(req);
    requireValue(typeof story==='string'&&Number.isSafeInteger(revision),400,'缺少作品或书架版本。');
    const row=await shelf(env,session.family);
    requireValue(row.revision===revision,409,'书架已更新，请刷新后重新分享。');
    const book=publishedEdition(row.state?.stories.find(s=>s.id===story));
    const edition=JSON.stringify(book);
    requireValue(new TextEncoder().encode(edition).length<=1000000,413,'这个版本过大，无法分享到广场。');
    const trackIds=book.tracks.map(t=>t.id);
    const available=await db.prepare("SELECT count(*) AS n FROM generation WHERE family=? AND kind='voice' AND status='done' AND id IN (SELECT value FROM json_each(?))").bind(session.family,JSON.stringify(trackIds)).first();
    requireValue(available.n===trackIds.length,409,'有朗读尚未完成，请重新检查上架章节。');
    const inserted=await db.prepare(`INSERT INTO plaza_stories(id,family,story,edition) SELECT ?,?,?,?
      WHERE EXISTS(SELECT 1 FROM families WHERE id=? AND revision=?)
      ON CONFLICT(family,story) DO NOTHING`).bind('plaza-'+crypto.randomUUID(),session.family,story,edition,session.family,revision).run();
    const shared=await db.prepare('SELECT id FROM plaza_stories WHERE family=? AND story=?').bind(session.family,story).first();
    requireValue(shared,409,'书架已更新，请刷新后重新分享。');
    return json(shared,inserted.meta.changes?201:200);
  }
  if(id&&!media&&req.method==='DELETE'){
    const result=await db.prepare('DELETE FROM plaza_stories WHERE family=? AND id=?').bind(session.family,id).run();
    requireValue(result.meta.changes,404,'此分享已不存在。');return json({withdrawn:true});
  }
  if(id&&media==='shelf'&&req.method==='PUT'){
    const {kids,revision}=await readJson(req);
    const {state,revision:current}=await shelf(env,session.family);
    requireValue(state&&revision===current,409,'书架已更新，请刷新后重试。');
    requireValue(Array.isArray(kids)&&kids.length<=20&&kids.every(k=>state.people.some(p=>p.kind==='孩子'&&p.id===k)),400,'请选择家庭中的听众。');
    const row=await db.prepare('SELECT family,edition FROM plaza_stories WHERE id=?').bind(id).first();
    requireValue(row,404,'故事已从广场撤回。');
    requireValue(row.family!==session.family,400,'这是本家庭的作品。');
    const book={...JSON.parse(row.edition),id,kids:[...new Set(kids)]};
    await pruneWithdrawnBooks(env,state);
    state.plazaShelf=(state.plazaShelf||[]).filter(b=>b.id!==id);
    if(kids.length)state.plazaShelf.push(book);
    requireValue(new TextEncoder().encode(JSON.stringify(state)).length<=8000000,413,'家庭书架数据已满。');
    return json({book:kids.length?book:null,revision:await saveShelf(env,session.family,revision,state,kids.length?id:null)});
  }
  requireValue(id && (req.method==='GET'||(media==='audio'&&req.method==='HEAD')),405,'不支持此操作。');
  const row=await db.prepare('SELECT family,edition FROM plaza_stories WHERE id=?').bind(id).first();
  requireValue(row,404,'故事已从广场撤回。');
  const edition=JSON.parse(row.edition);
  if(!media)return json({id,...edition,mine:row.family===session.family});
  if(session.kid){
    const {state}=await shelf(env,session.family);
    requireValue(state?.people.some(p=>p.kind==='孩子'&&p.id===session.kid)&&state.plazaShelf?.some(s=>s.id===id&&s.kids.includes(session.kid)),404,'此故事不在你的书架上。');
  }
  if(media==='audio'){
    requireValue(edition.tracks.some(t=>t.id===asset),404,'找不到这段广场朗读。');
    const audio=await db.prepare("SELECT bytes FROM generation WHERE family=? AND id=? AND kind='voice' AND status='done'").bind(row.family,asset).first();
    requireValue(audio,404,'找不到这段朗读。');
    return serveAudio(req,env,row.family,asset,audio.bytes);
  }
  requireValue(media==='cover' && [edition.cover,...edition.tracks.map(t=>t.cover)].includes('cover-'+asset),404,'找不到这张广场封面。');
  const file=await env.FILES.get(coverKey(row.family,asset));requireValue(file,404,'找不到封面。');
  return new Response(file.body,{headers:{'Content-Type':'image/webp','Cache-Control':'private,no-store','X-Content-Type-Options':'nosniff'}});
}
