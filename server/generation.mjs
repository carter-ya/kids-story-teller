import {writingReserve} from './story-writing.mjs';
import {serviceFor,keyForConfig} from './configs.mjs';
import {admin,ApiError,hash,json,readJson,requireValue,validProvider} from './common.mjs';
import {getSecret,publishedIds,shelf} from './family.mjs';
import {coverKey,validateCover} from './assets.mjs';
import {generateCover,hasStyle,narrate,writeStory} from './providers.mjs';

const objectKey=(family,id)=>family+'/audio/'+id+'.wav';
const select=(env,family,id)=>env.DB.prepare('SELECT g.*, f.media_bytes AS family_media FROM generation g JOIN families f ON f.id=g.family WHERE g.family=? AND g.id=?').bind(family,id).first();
const textBytes = text => new TextEncoder().encode(text).length;
// Leave room for a four-minute DeepSeek phase or two 120 s gateway requests.
const writingIdleSeconds=300;
const expireWritingSQL=`UPDATE generation SET status='failed',reserve=0,
  write_error='写作超过 5 分钟没有更新。已保存的章节会保留，请确认后重试。',touched=unixepoch()
  WHERE kind='write' AND status='running' AND touched<unixepoch()-?`;
function publicJob(j) {
  const done = j.status === 'done';
  const writing=j.kind==='write';
  const outline=writing && j.outline ? JSON.parse(j.outline) : null;
  return {id:j.id,status:j.status,completed:j.completed||0,chapters:j.chapter_count||0,
    retryable:!!j.input && (j.kind==='voice' || writing),kind:j.kind,bytes:j.bytes,mediaBytes:j.family_media,
    duration:j.kind==='voice'?Math.max(0,(j.bytes-44)/48000):0,
    timing:j.kind==='voice'&&done&&j.result?.startsWith('[')?JSON.parse(j.result):undefined,
    phase:writing && !done ? j.writing_phase : undefined,
    currentChapter:outline?.chapters[j.completed]?.title,
    savedText:outline ? j.result : undefined,
    draft:writing && !done ? j.draft_text : undefined,
    title:(done || outline) && j.story_title || undefined,text:['write','rewrite','synopsis'].includes(j.kind)&&done?j.result:undefined,
    cover:j.kind==='cover'&&done?j.result:undefined,
    error:j.status==='failed'?(j.write_error || j.result):undefined};
}
export async function submit(req,env,session){
  admin(session);requireValue(req.method==='POST',405,'请选择生成操作。');
  const {id,kind,provider,model='',style='',input,config='',listener=''}=await readJson(req,160000);
  requireValue(typeof id==='string'&&/^[a-zA-Z0-9-]{12,64}$/.test(id),400,'无效的请求编号。');
  validProvider(provider);
  requireValue(['write','rewrite','voice','cover','synopsis'].includes(kind)&&typeof input==='string'&&input.trim()&&input.length<=(kind==='synopsis'?38000:kind==='voice'?4000:2000),400,'简介的单次输入最多 38000 字，写作想法和封面描述最多 2000 字，单篇配音最多 4000 字。');
  requireValue(typeof model==='string'&&typeof style==='string'&&(kind==='voice'?hasStyle(style,provider)&&model==='':/^[\w.:-]{1,100}$/.test(model)&&style===''),400,'请选择有效的模型或声音。');
  if(kind==='cover')requireValue(provider==='openai'&&config&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id),400,'请使用 OpenAI 绘图配置。');
  const actor=session.adult;
  const fingerprint=await hash(JSON.stringify(config||listener?[kind,provider,model,style,input,config,listener]:[kind,provider,model,style,input]));
  let job=await select(env,session.family,id);
  if(!job){
    let endpoint='';
    if(config){
      const c=await serviceFor(env,session.family,config,actor);
      requireValue(c.provider===provider&&c.model===model&&c.type===(['rewrite','synopsis'].includes(kind)?'write':kind),409,'模型配置已改变。');
      endpoint=c.endpoint;
    }else{
      requireValue(actor==='owner',403,'请选择自己拥有或获授权的配置。');
      await getSecret(env,session.family,provider);
    }
    const prefs=listener&&['write','rewrite'].includes(kind)?(await shelf(env,session.family)).state?.prefs?.[listener]:null;
    const settings=JSON.stringify({endpoint,age:String(prefs?.age||'').slice(0,24),avoid:String(prefs?.avoid||'').slice(0,160)});
    const budget=await env.DB.prepare('SELECT 100000000-content_bytes-media_bytes-reserved AS free FROM families WHERE id=?').bind(session.family).first();
    // Limit one recording to 32 MB to bound memory on a Workers isolate.
    const reserve=kind==='write'?writingReserve(input):['rewrite','synopsis'].includes(kind)?64000:kind==='cover'?1000000:Math.min(budget.free,32000000);
    requireValue(reserve>=64000&&reserve<=budget.free,413,'家庭空间不足。');
    try{await env.DB.prepare('INSERT INTO generation(family,id,fingerprint,kind,provider,model,style,input,reserve,actor,config,settings) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM families WHERE id=? AND 100000000-content_bytes-media_bytes-reserved>=?) ON CONFLICT(family,id) DO NOTHING').bind(session.family,id,fingerprint,kind,provider,model,style,input,reserve,actor,config,settings,session.family,reserve).run();}catch(e){
      if(String(e.message).includes('service_budget')||String(e.cause?.message).includes('service_budget'))throw new ApiError(429,'本服务已达到用量限制，请查看每日次数、单篇及每月字数。');
      throw e;
    }
    job=await select(env,session.family,id);requireValue(job,409,'家庭剩余空间已变化。');
  }
  requireValue(job.actor===actor,403,'任务属于另一位家长。');
  requireValue(job.fingerprint===fingerprint,409,'这个任务编号已被使用。');
  if(job.status==='queued')await env.JOBS.send({family:session.family,id});
  return json(publicJob(job),202);
}
const partKey=(f,id,i)=>f+'/parts/'+id+'/'+i+'.pcm';
async function discardParts(env,family,id){
  const list=await env.FILES.list({prefix:family+'/parts/'+id+'/'});
  if(list.objects.length)await env.FILES.delete(list.objects.map(p=>p.key));
}
export async function retryGeneration(req,env,session,id){
  admin(session);requireValue(req.method==='POST',405,'不支持此方法。');
  const {attempt}=await readJson(req);
  requireValue(typeof attempt==='string'&&/^[a-zA-Z0-9-]{12,64}$/.test(attempt),400,'无效的重试编号。');
  let job=await select(env,session.family,id);
  requireValue(job?.actor===session.adult&&['voice','write'].includes(job.kind),403,'不能重试这个任务。');
  if(job.retry_token!==attempt){
    requireValue(job.status==='failed'&&job.input,409,'此任务暂不可重试。');
    if(job.config){
      const c=await serviceFor(env,session.family,job.config,session.adult);
      requireValue(c.provider===job.provider&&c.model===job.model&&c.endpoint===JSON.parse(job.settings).endpoint&&c.type===job.kind,409,'原任务的服务配置已改变，请重新生成。');
    }
    const budget=await env.DB.prepare('SELECT 100000000-content_bytes-media_bytes-reserved AS free FROM families WHERE id=?').bind(session.family).first();
    const reserve=job.kind==='write'?writingReserve(job.input,job.chapter_count)-job.bytes:Math.min(32000000-job.bytes,budget.free);requireValue(reserve>=44&&reserve<=budget.free,413,'空间不足。');
    try{
      const r=await env.DB.prepare("UPDATE generation SET retry_token=?,status='queued',write_error='',writing_phase='',draft_text='',reserve=?,remaining_chars=CASE WHEN kind='write' OR completed=0 THEN length(input) ELSE remaining_chars END,touched=unixepoch() WHERE family=? AND id=? AND status='failed' AND EXISTS(SELECT 1 FROM families WHERE id=? AND content_bytes+media_bytes+reserved+?<=100000000)").bind(attempt,reserve,session.family,id,session.family,reserve).run();
      requireValue(r.meta.changes,409,'任务或空间已变化。');
    }catch(e){if(String(e.message).includes('service_budget'))throw new ApiError(429,'已达到服务用量上限。');throw e;}
    job=await select(env,session.family,id);
  }
  if(job.status==='queued')await env.JOBS.send({family:session.family,id});
  return json(publicJob(job));
}
export async function runJob(env,{family,id}){
  const started=Date.now();
  const claimed=await env.DB.prepare("UPDATE generation SET status='running',touched=unixepoch() WHERE family=? AND id=? AND status='queued'").bind(family,id).run();
  if(!claimed.meta.changes)return;
  const job=await select(env,family,id);
  try{
    Object.assign(job,JSON.parse(job.settings));
    let key;
    if(job.config){
      const c=await serviceFor(env,family,job.config,job.actor);
      requireValue(c.endpoint===job.endpoint&&c.provider===job.provider&&c.model===job.model&&c.type===(['rewrite','synopsis'].includes(job.kind)?'write':job.kind),409,'排队期间配置已更改，请重新确认。');
      key=await keyForConfig(env,family,c);
    }else key=await getSecret(env,family,job.provider);
    let bytes=0,result='',title='';
    if(job.kind==='cover'){
      const data=await generateCover(job,key);
      validateCover(data);
      const path=coverKey(family,id);
      await env.FILES.put(path,data);
      // Transfer the reservation to cover storage exactly once in one D1 transaction.
      const insert=env.DB.prepare("INSERT INTO covers(family,id,bytes) SELECT family,id,? FROM generation WHERE family=? AND id=? AND status='running'").bind(data.length,family,id);
      const finish=env.DB.prepare("UPDATE generation SET status='done',input='',result=?,reserve=0,touched=unixepoch() WHERE family=? AND id=? AND status='running'").bind('cover-'+id,family,id);
      await env.DB.batch([insert,finish]);
      return;
    }
    if(job.kind==='voice'){
      const timing=[];
      const checkpoints={
        onPart(offset,seconds){timing.push([offset,seconds])},
        async load(i){
          const object=await env.FILES.get(partKey(family,id,i));
          requireValue(object,503,'已保存的片段暂时不可读。');
          return new Blob([await object.arrayBuffer()]);
        },
        async save(i,chunk,remaining){
          await env.FILES.put(partKey(family,id,i),chunk);
          // Leave space in the 15-minute queue invocation for a full next segment.
          const status=remaining && Date.now()-started>=420000?'queued':'running';
          const r=await env.DB.prepare("UPDATE generation SET status=?,completed=?,remaining_chars=?,bytes=bytes+?,reserve=reserve-?,touched=unixepoch() WHERE family=? AND id=? AND status='running' AND completed=? AND retry_token=?").bind(status,i+1,remaining,chunk.size,chunk.size,family,id,i,job.retry_token).run();
          requireValue(r.meta.changes,409,'任务已结束。');
          return status;
        }
      };
      const blob=await narrate(job,key,fetch,checkpoints);
      if(!blob){
        await env.JOBS.send({family,id}).catch(()=>{});
        return;
      }
      bytes=blob.size;
      if(timing.length)result=JSON.stringify(timing);
      await env.FILES.put(objectKey(family,id),blob,{httpMetadata:{contentType:'audio/wav'}});
    }else{
      // Submission and explicit retry already reserve one provider call.
      let prepaid=!job.outline || job.remaining_chars>0;
      const beforeCall=job.config ? async()=>{
        if(prepaid){prepaid=false;return;}
        const charged=await env.DB.prepare(`INSERT INTO service_usage(family,config,units,created)
          SELECT family,id,length(?),unixepoch() FROM service_configs c WHERE family=? AND id=?
          AND (owner=? OR shared=1) AND (per_story=0 OR length(?)<=per_story)
          AND (daily=0 OR daily>(SELECT count(*) FROM service_usage WHERE family=c.family AND config=c.id AND created>=unixepoch('now','start of day')))
          AND (monthly=0 OR monthly>=length(?)+(SELECT coalesce(sum(units),0) FROM service_usage WHERE family=c.family AND config=c.id AND created>=unixepoch('now','start of month')))`)
          .bind(job.input,family,job.config,job.actor,job.input,job.input).run();
        requireValue(charged.meta.changes,429,'已达到写作服务的用量限制。');
      } : null;
      const preview=job.kind==='write' ? async(phase,text)=>{
        const updated=await env.DB.prepare("UPDATE generation SET writing_phase=?,draft_text=?,touched=unixepoch() WHERE family=? AND id=? AND status='running' AND completed=? AND retry_token=?")
          .bind(phase,text,family,id,job.completed,job.retry_token).run();
        requireValue(updated.meta.changes,409,'写作任务已变化。');
      } : null;
      const step=await writeStory(job,key,fetch,beforeCall,preview);
      title=step.title || job.story_title;
      const outline=step.outline ? JSON.stringify(step.outline) : job.outline;
      const count=step.outline?.chapters.length || job.chapter_count;
      const completed=job.completed + (job.outline ? 1 : 0);
      result=step.text || '';
      if(job.outline){
        const chapterTitle=JSON.parse(outline).chapters[job.completed].title;
        result=(job.result ? job.result+'\n\n' : '')+'第'+completed+'章 '+chapterTitle+'\n\n'+result;
      }
      bytes=textBytes(result)+textBytes(title);
      if(outline && completed<count){
        const stored=bytes+textBytes(outline);
        const capacity=step.outline ? writingReserve(job.input,count) : job.reserve+job.bytes;
        const reserve=capacity-stored;
        requireValue(reserve>=0,413,'家庭空间不足。');
        const saved=await env.DB.prepare("UPDATE generation SET status='queued',writing_phase='',draft_text='',remaining_chars=0,story_title=?,outline=?,chapter_count=?,completed=?,result=?,bytes=?,reserve=?,touched=unixepoch() WHERE family=? AND id=? AND status='running' AND completed=? AND retry_token=? AND EXISTS(SELECT 1 FROM families WHERE id=? AND content_bytes+media_bytes+reserved+?<=100000000)").bind(title,outline,count,completed,result,stored,reserve,family,id,job.completed,job.retry_token,family,capacity-job.reserve-job.bytes).run();
        requireValue(saved.meta.changes,413,'保存分章稿件的空间不足。');
        // Maintenance resubmits queued work if the queue is temporarily unavailable.
        await env.JOBS.send({family,id}).catch(()=>{});
        return;
      }
    }
    await env.DB.prepare("UPDATE generation SET status='done',writing_phase='',draft_text='',input='',reserve=0,bytes=?,result=?,story_title=?,outline='',completed=CASE WHEN chapter_count>0 THEN chapter_count ELSE completed END,touched=unixepoch() WHERE family=? AND id=? AND status='running' AND retry_token=? AND (kind='voice' OR completed=?)").bind(bytes,result,title,family,id,job.retry_token,job.completed).run();
    if(job.kind==='voice')await discardParts(env,family,id);
  }catch(e){
    const message=e instanceof ApiError?e.message:'生成中断。服务商可能已计费，确认后可重新生成。';
    await env.DB.prepare("UPDATE generation SET status='failed',writing_phase='',draft_text='',reserve=0,write_error=?,result=CASE WHEN outline='' THEN ? ELSE result END,touched=unixepoch() WHERE family=? AND id=? AND status='running' AND (kind='voice' OR (completed=? AND retry_token=?))").bind(message,message,family,id,job.completed,job.retry_token).run();
  }
}
// Each subscription starts with a full snapshot. Later events carry saved prose
// only when another chapter commits. Reconnecting never starts a generation.
function writingEvents(env,session,initial){
  const encoder=new TextEncoder();
  let row=initial,last='',completed=-1,cancelled=false,reads=0;
  const body=new ReadableStream({
    async pull(controller){
      while(!cancelled){
        if(!row){
          await new Promise(resolve=>setTimeout(resolve,900));
          if(cancelled)return;
          row=await env.DB.prepare(`SELECT g.*, f.media_bytes AS family_media FROM generation g
            JOIN families f ON f.id=g.family JOIN sessions s ON s.family=g.family
            WHERE s.token=? AND s.kid IS NULL AND s.expires>unixepoch() AND g.family=? AND g.id=?`)
            .bind(session.token,session.family,initial.id).first();
        }
        if(cancelled)return;
        if(!row || ++reads>16){controller.close();return;}
        const snapshot=publicJob(row);
        const changed=[row.status,row.completed,row.writing_phase,row.draft_text,row.retry_token].join('\n');
        row=null;
        if(changed===last)continue;
        last=changed;
        if(snapshot.completed===completed && ['queued','running'].includes(snapshot.status))delete snapshot.savedText;
        completed=snapshot.completed;
        controller.enqueue(encoder.encode('data: '+JSON.stringify(snapshot)+'\n\n'));
        if(!['queued','running'].includes(snapshot.status))controller.close();
        return;
      }
    },
    cancel(){cancelled=true;}
  });
  return new Response(body,{headers:{'Content-Type':'text/event-stream','Cache-Control':'private, no-store'}});
}
export async function generation(req,env,session,id,audio){
  const family=session.family;
  if(!audio)admin(session);
  requireValue(['GET','HEAD'].includes(req.method),405,'不支持此方法。');
  let j=await select(env,family,id);requireValue(j,404,'找不到任务。');
  if(!audio){
    if(j.kind==='write' && j.status==='running' && Date.now()/1000-j.touched>writingIdleSeconds){
      await env.DB.prepare(expireWritingSQL+' AND family=? AND id=?').bind(writingIdleSeconds,family,id).run();
      j=await select(env,family,id);requireValue(j,404,'找不到任务。');
    }
    if(req.method==='GET' && j.kind==='write' && req.headers.get('Accept')==='text/event-stream'){
      return writingEvents(env,session,j);
    }
    return json(publicJob(j));
  }
  requireValue(j.kind==='voice'&&j.status==='done',404,'找不到录音。');
  if(session.kid){
    const {state}=await shelf(env,family);
    requireValue(state?.people.some(p=>p.id===session.kid&&p.kind==='孩子')&&state.stories.some(s=>!s.archived&&publishedIds(s).includes(id)&&s.published.kids.includes(session.kid)),404,'找不到录音。');
  }
  return serveAudio(req,env,family,id,j.bytes);
}
export async function serveAudio(req,env,family,id,bytes){
  const headers={'Content-Type':'audio/wav','Cache-Control':'private, no-store','Accept-Ranges':'bytes'};
  let start=0,end=bytes-1,status=200;
  const range=req.headers.get('Range');
  if(range){
    const m=/^bytes=(\d*)-(\d*)$/.exec(range);
    if(!m||(!m[1]&&!m[2]))return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+bytes}});
    start=m[1]?Number(m[1]):Math.max(0,bytes-Number(m[2]));end=m[1]&&m[2]?Math.min(end,Number(m[2])):end;
    if(start>end||start>=bytes)return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+bytes}});
    status=206;headers['Content-Range']='bytes '+start+'-'+end+'/'+bytes;
  }
  const length=end-start+1;headers['Content-Length']=String(length);
  if(req.method==='HEAD')return new Response(null,{status,headers});
  const file=await env.FILES.get(objectKey(family,id),{range:{offset:start,length}});
  requireValue(file,503,'录音暂时不可用。');return new Response(file.body,{status,headers});
}
export async function maintainJobs(env){
  const pending=await env.DB.prepare("SELECT family,id FROM generation WHERE status='queued' AND touched<unixepoch()-60 LIMIT 40").all();
  for(const job of pending.results)await env.JOBS.send(job);
  await env.DB.prepare(expireWritingSQL).bind(writingIdleSeconds).run();
  await env.DB.prepare("UPDATE generation SET status='failed',writing_phase='',draft_text='',reserve=0,write_error='生成超时，服务商可能已计费，请确认后重试。',touched=unixepoch() WHERE kind!='write' AND status='running' AND touched<unixepoch()-1200").run();
  const old=await env.DB.prepare("SELECT family,id,kind FROM generation WHERE status IN ('done','failed','deleting') AND touched<unixepoch()-86400 ORDER BY touched LIMIT 30").all();
  for(const j of old.results){
    const row=await shelf(env,j.family),s=row.state;
    const linked=s&&(Object.values(s.jobs||{}).some(job=>job.request===j.id)||s.stories.some(st=>st.failedVoice?.request===j.id||Object.values(st.failedChapters||{}).some(job=>job.request===j.id)||st.failedWrite?.request===j.id||st.recordings.some(r=>r.id===j.id)));
    const shared=j.kind==='voice'&&await env.DB.prepare("SELECT 1 FROM plaza_stories p,json_each(p.edition,'$.tracks') t WHERE p.family=? AND json_extract(t.value,'$.id')=? LIMIT 1").bind(j.family,j.id).first();
    if(linked||shared){await env.DB.prepare('UPDATE generation SET touched=unixepoch() WHERE family=? AND id=?').bind(j.family,j.id).run();continue;}
    const claimed=await env.DB.prepare("UPDATE generation SET status='deleting' WHERE family=? AND id=? AND EXISTS(SELECT 1 FROM families WHERE id=? AND revision=?)").bind(j.family,j.id,j.family,row.revision).run();
    if(!claimed.meta.changes)continue;
    if(j.kind==='cover' && !await env.DB.prepare('SELECT 1 FROM covers WHERE family=? AND id=?').bind(j.family,j.id).first()){
      await env.FILES.delete(coverKey(j.family,j.id));
    }
    await discardParts(env,j.family,j.id);
    await env.FILES.delete(objectKey(j.family,j.id));
    await env.DB.prepare("DELETE FROM generation WHERE family=? AND id=? AND status='deleting'").bind(j.family,j.id).run();
  }
}
