// Exercise the actual workerd Fetch, WebSocket, D1, queue and R2 implementations.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const upstream=`let once=true;let code;const read=new Set();export default {async fetch(req) {
  const url=new URL(req.url);
  if(url.hostname==='challenges.cloudflare.com')return Response.json({success:true,action:'email_send',hostname:'family.example'});
  if(url.hostname==='api.resend.com' && url.pathname==='/emails'){
    code=(await req.json()).text.match(/[0-9]{6}/)[0];return Response.json({id:'fixture'});
  }
  if(url.hostname==='mailbox.test')return new Response(code);
  if(!['api.openai.com','api.deepseek.com'].includes(url.hostname)||req.headers.get('Authorization')!=='Bearer test-fixture-only')return new Response(null,{status:401});
  if(url.pathname.includes('chat/completions'))return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'小兔归家',text:'小兔回到家。'})}}]});
  const [client,server]=Object.values(new WebSocketPair());server.accept();
  server.addEventListener('message',event=>{
    const m=JSON.parse(event.data);
    if(m.type==='session.update')server.send(JSON.stringify({type:'session.updated'}));
    if(m.type==='response.create'){
      const text=m.response.input[0].content[0].text;
      if(text.startsWith('首段')&&read.has(text))throw Error('resubmitted completed audio');
      read.add(text);
      if(text.includes('模拟中断')&&once){once=false;server.send(JSON.stringify({type:'error'}));return;}
      server.send(JSON.stringify({type:'response.output_audio.delta',delta:'AAAAAAAAAAA='}));server.send(JSON.stringify({type:'response.done',response:{status:'completed'}}));}
    if(m.event==='finish_text'){server.send(new Uint8Array(8));server.send(JSON.stringify({event:'finish',code:'success'}));}
  });
  return new Response(null,{status:101,webSocket:client});
}}`;

const mf=new Miniflare(convertV4MiniflareOptions({workers:[
  { name:'app',modules:['worker','plaza','email','maintenance','assets','common','accounts','configs','family','generation','providers','story-writing','writing-stream'].map(name=>({type:'ESModule',path:'server/'+name+'.mjs'})),compatibilityDate:'2026-08-01',
    outboundService:'provider-fixture',d1Databases:['DB'],r2Buckets:['FILES'],
    queueProducers:{JOBS:'audio'},queueConsumers:{audio:{maxBatchSize:1,maxBatchTimeout:0}},
    bindings:{TURNSTILE_SITE_KEY:'fixture-public',TURNSTILE_SECRET_KEY:'fixture-private',RESEND_API_KEY:'fixture',RESEND_FROM:'post@example.test',VAULT_KEY:randomBytes(32).toString('hex')} },
  { name:'provider-fixture',modules:true,script:upstream,compatibilityDate:'2026-08-01' }
]}));
try{
  const db=await mf.getD1Database('DB','app');
  for(const fn of ['0001_family.sql','0002_generation.sql','0003_accounts.sql','0004_media.sql','0005_maintenance.sql','0006_email_login.sql','0007_retire_legacy.sql','0008_story_chapters.sql','0009_writing_preview.sql','0010_story_plaza.sql']){
    let sql='';
    for(const line of readFileSync('migrations/'+fn,'utf8').trim().split('\n')){
      sql+=line+'\n';
      if(line.trim().endsWith(';')&&(!sql.trim().startsWith('CREATE TRIGGER')||line.trim()==='END;')){await db.prepare(sql.trim()).run();sql='';}
    }
  }
  let cookie='';
  async function api(p,method='GET',data,headers={}){
    const r=await mf.dispatchFetch('https://family.example/api/'+p,{method,headers:{Origin:'https://family.example',Cookie:cookie,'Content-Type':'application/json',...headers},body:data instanceof Uint8Array?data:data?JSON.stringify(data):undefined});
    if(r.headers.has('Set-Cookie'))cookie=r.headers.get('Set-Cookie').split(';')[0];return r;
  }
  async function signIn(){
    const response=await api('session/email/send','POST',{email:'parent@example.test',turnstileToken:crypto.randomUUID()});
    assert.equal(response.status,200);
    const {id}=await response.json();
    const fixture=await mf.getWorker('provider-fixture');
    const code=await (await fixture.fetch('https://mailbox.test')).text();
    return api('session/email/verify','POST',{id,code});
  }
  assert.equal((await signIn()).status,200);
  assert.equal((await api('credentials/openai','PUT',{key:'test-fixture-only'})).status,200);
  const write={id:'workerd-write-test',kind:'write',provider:'openai',model:'fixture',input:'小兔'};
  await api('generation','POST',write);
  async function waitForJob(id){
    for(let i=0;i<80;i++){
      const job=await (await api('generation/'+id)).json();
      if(job.status==='done'||job.status==='failed')return job;
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    assert.fail('Generation timed out');
  }
  const draft=await waitForJob(write.id);assert.equal(draft.text,'小兔回到家。');assert.equal(draft.title,'小兔归家');
  const takes=[];
  for(const provider of ['deepseek','openai']){
    assert.equal((await api('credentials/'+provider,'PUT',{key:'test-fixture-only'})).status,200);
    const id='workerd-fixture-'+provider;
    let r=await api('generation','POST',{id,kind:'voice',provider,style:'温柔晚安',input:'晚安。'});
    assert.equal(r.status,202);const result=await waitForJob(id);
    assert.equal(result.status,'done',JSON.stringify(result));
    assert.equal(result.bytes,52);
    const head=await api('audio/'+id,'HEAD');assert.equal(head.headers.get('Content-Length'),'52');
    const raw=await api('audio/'+id,'GET',null,{Range:'bytes=0-3'});assert.equal(raw.status,206);assert.equal(await raw.text(),'RIFF');
    takes.push({id,cloud:true,title:'作品',text:'晚安。',duration:result.duration});
  }
  const retryId='workerd-retry-test';
  const request={id:retryId,kind:'voice',provider:'openai',style:'温柔晚安',input:'首段'+'光'.repeat(335)+'。模拟中断。'};
  await api('generation','POST',request);
  const failed=await waitForJob(retryId);assert.equal(failed.status,'failed');assert.equal(failed.completed,1);
  assert.equal((await api('generation/'+retryId+'/retry','POST',{attempt:'workerd-attempt-001'})).status,200);
  const recovered=await waitForJob(retryId);assert.equal(recovered.status,'done');assert.equal(recovered.bytes,60);
  const image=readFileSync('web/assets/fox.webp');
  const uploaded=await api('covers','POST',image,{'Content-Type':'image/webp'});assert.equal(uploaded.status,201);
  const {cover}=await uploaded.json(),coverPath='covers/'+cover.slice(6);
  async function uploadChapterCover(){
    const response=await api('covers','POST',image,{'Content-Type':'image/webp'});
    assert.equal(response.status,201);return (await response.json()).cover;
  }
  const chapterCover=await uploadChapterCover(),unpublishedCover=await uploadChapterCover();
  const uidCover=cover=> 'covers/'+cover.slice(6);
  const heartbeat=await db.prepare('SELECT tick,last_success FROM maintenance WHERE id=1').first();
  assert.ok(heartbeat.tick>1&&heartbeat.last_success>0,'first queue maintenance cycle finished');
  const state={people:[{id:'kid',name:'小兔',kind:'孩子'}],stories:[{id:'story',text:'正文',title:'故事',versions:[],chapterCovers:{'第1章':{id:unpublishedCover,source:'uploaded'}},recordings:[{...takes[0],cover:chapterCover},takes[1],{id:retryId}],published:{cover,rid:takes[0].id,tracks:takes.map(r=>r.id),kids:['kid']}}],configs:[]};
  assert.equal((await api('library','PUT',{revision:0,state})).status,200);
  const shared=await api('plaza','POST',{story:'story',revision:1});assert.equal(shared.status,201);
  const plazaPath='plaza/'+(await shared.json()).id;
  assert.deepEqual((await (await api(plazaPath)).json()).tracks.map(t=>t.id),takes.map(r=>r.id));
  const sharedAudio=plazaPath+'/audio/'+takes[1].id;
  const portion=await api(sharedAudio,'GET',null,{Range:'bytes=0-3'});
  assert.equal(portion.status,206);assert.equal(await portion.text(),'RIFF');
  assert.equal((await api(sharedAudio,'HEAD')).headers.get('Content-Length'),'52');
  assert.equal((await api(plazaPath+'/audio/'+retryId)).status,404);
  assert.equal((await api(plazaPath+'/cover/'+chapterCover.slice(6))).status,200);
  assert.equal((await api(plazaPath+'/cover/'+unpublishedCover.slice(6))).status,404);
  const archive=await api('family/archive');assert.equal(archive.status,200);
  const tar=Buffer.from(await archive.arrayBuffer());assert.ok(tar.includes(Buffer.from('family.json')));assert.ok(tar.includes(image));assert.ok(!tar.includes(Buffer.from('test-fixture-only')));
  assert.equal((await api('session/child','POST',{kid:'kid'})).status,200);
  assert.equal((await api('audio/'+takes[0].id)).status,200);
  assert.equal((await api('audio/'+takes[1].id)).status,200);
  assert.equal((await api('audio/'+retryId)).status,404);
  for(const [i,r] of takes.entries()){
    assert.equal((await api('library','PATCH',{id:'story',recording:r.id,progress:i+1})).status,200);
  }
  const childShelf=(await (await api('library')).json()).state;
  assert.deepEqual(childShelf.stories[0].recordings.map(r=>r.id),takes.map(r=>r.id));
  assert.equal(childShelf.progress['kid:story:'+takes[0].id].pos,1);
  assert.equal(childShelf.progress['kid:story:'+takes[1].id].pos,2);
  assert.equal((await api(uidCover(chapterCover))).status,200);assert.equal((await api(uidCover(unpublishedCover))).status,404);
  assert.equal((await api(coverPath)).status,200);assert.equal((await api('family/archive')).status,403);
  await db.prepare("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'cooldown:%'").run();
  assert.equal((await signIn()).status,200);
  assert.equal((await api('family','DELETE',{confirm:'删除整个家庭'})).status,200);
  assert.equal((await api('library')).status,401);
  console.log('PASS isolated workerd gateways → real local queue / D1 / R2 → authenticated WAV ranges and child publication for both providers');
}finally{await mf.dispose();}
