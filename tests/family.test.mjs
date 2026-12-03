import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import worker from '../server/worker.mjs';
import {generation,runJob} from '../server/generation.mjs';
import {getSecret} from '../server/family.mjs';
import {collectAssets} from '../server/assets.mjs';

function setup(){
  const db=new DatabaseSync(':memory:');
  const dir=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(dir).filter(name=>name.endsWith('.sql')).sort())db.exec(readFileSync(new URL(name,dir),'utf8'));
  const DB={prepare(sql){
    const stmt=db.prepare(sql);
    const bind=(...args)=>({bind,first:()=>stmt.get(...args),run:()=>({meta:stmt.run(...args)}),all:()=>({results:stmt.all(...args)})});
    return bind();
  },batch(stmts){db.exec('BEGIN');try{const r=stmts.map(s=>{const results=s.all().results;return {results,meta:db.prepare('SELECT changes() AS changes').get()}});db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
  const files=new Map(),env={DB,TURNSTILE_SITE_KEY:'fixture-public',TURNSTILE_SECRET_KEY:'fixture-private',RESEND_API_KEY:'fixture',RESEND_FROM:'post@example.test',JOBS:{send:async()=>{}},VAULT_KEY:'ab'.repeat(32),FILES:{put:(k,v)=>files.set(k,v),get:k=>files.has(k)?{json:()=>JSON.parse(files.get(k))}:null,delete:k=>files.delete(k)}};
  let token='';
  async function call(path,method='GET',body,origin='https://example.test'){
    const res=await worker.fetch(new Request('https://example.test/api/'+path,{method,headers:{origin,cookie:token,'content-type':'application/json'},body:body&&JSON.stringify(body)}),env);
    if(res.headers.has('set-cookie'))token=res.headers.get('set-cookie').split(';')[0];
    return [res.status,await res.json()];
  }
  async function sendWithProof(email){
    const original=globalThis.fetch;
    const proof=crypto.randomUUID();
    globalThis.fetch=(url,options)=>{
      if(url!=='https://challenges.cloudflare.com/turnstile/v0/siteverify')return original(url,options);
      assert.deepEqual(JSON.parse(options.body),{secret:'fixture-private',response:proof});
      return Promise.resolve(Response.json({success:true,action:'email_send',hostname:'example.test'}));
    };
    try{return await call('session/email/send','POST',{email,turnstileToken:proof})}
    finally{globalThis.fetch=original;}
  }
  async function receive(email){
    let code;
    const original=globalThis.fetch;
    try{
      globalThis.fetch=async(url,options)=>{
        assert.equal(url,'https://api.resend.com/emails');
        const mail=JSON.parse(options.body);
        assert.deepEqual(mail.to,[email.toLowerCase()]);
        code=mail.text.match(/\d{6}/)[0];
        return Response.json({id:'fixture'});
      };
      const [status,{id}]=await sendWithProof(email);
      assert.equal(status,200);return {id,code};
    }finally{globalThis.fetch=original;}
  }
  async function login(email='owner@example.test',claim){
    db.prepare("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'cooldown:%'").run();
    const challenge=await receive(email);
    return call('session/email/verify','POST',{...challenge,claim});
  }
  return {call,env,db,receive,login,sendWithProof};
}
test('household sessions, encrypted credentials, quotas and child access',async()=>{
  const {call,env,db,login}=setup();
  assert.equal((await call('library'))[0],401);
  assert.equal((await call('session/email/send','POST',{},'https://other.test'))[0],403);
  const [status,{family}]=await login();assert.equal(status,200);
  const secret='fixture-for-tests';
  assert.equal((await call('credentials/openai','PUT',{key:secret}))[0],200);
  assert.equal(await getSecret(env,family,'openai'),secret);
  assert.ok(!db.prepare('select encrypted from credentials').get().encrypted.includes(secret));
  const state={people:[{id:'a',name:'家长',kind:'成人'},{id:'b',name:'听众',kind:'孩子'}],stories:[],configs:[],prefs:{}};
  assert.equal((await call('library','PUT',{state,revision:0}))[0],200);
  assert.equal((await call('library','PUT',{state,revision:0}))[0],409);
  assert.equal((await call('library','PUT',{state:{...state,stories:Array(101).fill({})},revision:1}))[0],400);
  assert.equal((await call('session/child','POST',{kid:'b'}))[0],200);
  assert.equal((await call('credentials/openai'))[0],403);
  assert.equal((await call('library','PUT',{state,revision:1}))[0],403);
  assert.deepEqual((await call('library'))[1].state.people.map(p=>p.id),['b']);
  assert.equal((await call('library','PATCH',{id:'fox',favorite:true,progress:3}))[0],200);
  assert.equal((await login())[0],200);
  await call('session/logout','POST');await login('other@example.test');
  assert.equal((await call('credentials/openai'))[1].configured,false);
  assert.equal((await call('library'))[1].state,null);
});
test('new titles have length limits and older long titles still allow draft edits',async()=>{
  const {call,env,db,login}=setup(),{family}=(await login())[1];
  const draft={id:'book',title:'星'.repeat(48),text:'第1章 '+'月'.repeat(24)+'\n正文',versions:[],recordings:[]};
  const state={people:[{id:'kid',kind:'孩子',name:'小兔'}],stories:[draft],configs:[]};
  const put=revision=>call('library','PUT',{revision,state});
  assert.equal((await put(0))[0],200);
  draft.title+='星';assert.equal((await put(1))[0],400);
  draft.title='小兔';draft.text='第1章 '+'月'.repeat(25)+'\n正文';assert.equal((await put(1))[0],400);
  const {shelf_key}=db.prepare('SELECT shelf_key FROM families WHERE id=?').get(family);
  draft.title='星'.repeat(49);await env.FILES.put(shelf_key,JSON.stringify(state));
  draft.text+='续写';assert.equal((await put(1))[0],200);
});
test('retrying a failed recording rejects a changed service before reserving quota',async()=>{
  const {call,db,login}=setup();await login();
  const config={type:'voice',provider:'openai',model:'',key:'fixture-value'};
  assert.equal((await call('configs/voice','PUT',config))[0],200);
  const job={id:'failed-service-change',kind:'voice',input:'晚安。',style:'温柔晚安',model:'',provider:'openai',config:'voice'};
  assert.equal((await call('generation','POST',job))[0],202);
  db.prepare("UPDATE generation SET status='failed',reserve=0 WHERE id=?").run(job.id);
  const usage=()=>db.prepare('SELECT count(*) AS n FROM service_usage').get().n;
  const before=usage();
  for(const change of [{endpoint:'https://api.openai.com/v1/alternate'},{provider:'deepseek'}]){
    assert.equal((await call('configs/voice','PUT',{...config,...change}))[0],200);
    const [status,result]=await call('generation/'+job.id+'/retry','POST',{attempt:'retry-service-change'});
    assert.equal(status,409);assert.match(result.error,/配置已改变/);assert.equal(usage(),before);
    assert.equal(db.prepare('SELECT status FROM generation WHERE id=?').get(job.id).status,'failed');
  }
});
test('queue redelivery only buys one story and reservation settles once',async t=>{
  const {call,env,db,login}=setup(),{family}=(await login())[1];
  const job={id:'request-test-0001',kind:'write',provider:'deepseek',model:'deepseek-flash',input:'月亮和小兔'};
  assert.equal((await call('generation','POST',job))[0],422);
  await call('credentials/deepseek','PUT',{key:'fixture-value'});
  assert.equal((await call('generation','POST',job))[0],202);
  assert.equal((await call('generation','POST',job))[0],202);
  assert.equal((await call('generation','POST',{...job,input:'另一个故事'}))[0],409);
  assert.equal(db.prepare('SELECT reserved FROM families').get().reserved,64000);
  const upstream=t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'月亮摇篮',text:'晚安，小兔。'})}}]}));
  await Promise.all([runJob(env,{family,id:job.id}),runJob(env,{family,id:job.id})]);
  assert.equal((await call('generation','POST',job))[1].mediaBytes,Buffer.byteLength('月亮摇篮晚安，小兔。'));
  assert.equal(upstream.mock.callCount(),1);assert.equal((await call('generation/'+job.id))[1].text,'晚安，小兔。');
  assert.deepEqual({...db.prepare('SELECT reserved,media_bytes FROM families').get()},{reserved:0,media_bytes:Buffer.byteLength('月亮摇篮晚安，小兔。')});
  await call('session/logout','POST');await login('other@example.test');assert.equal((await call('generation/'+job.id))[0],404);
});
test('cover jobs reuse a queued request, account for the image once and release space on failure',async t=>{
  const {call,env,db,login}=setup(),{family}=(await login())[1];
  const config={type:'cover',provider:'openai',model:'gpt-image-2',key:'image-fixture'};
  assert.equal((await call('configs/illustrator','PUT',{...config,provider:'deepseek'}))[0],400);
  assert.equal((await call('configs/illustrator','PUT',config))[0],200);
  const job={id:crypto.randomUUID(),kind:'cover',provider:'openai',model:config.model,config:'illustrator',input:'月亮与小兔'};
  const submit=job=>call('generation','POST',job);
  for(let i=0;i<2;i++)assert.equal((await submit(job))[0],202);
  const budget=()=>({...db.prepare('SELECT reserved,media_bytes FROM families').get()});
  assert.deepEqual(budget(),{reserved:1000000,media_bytes:0});
  const image=readFileSync(new URL('../web/assets/fox.webp',import.meta.url));
  const provider=t.mock.method(globalThis,'fetch',async(url,req)=>{
    assert.equal(url,'https://api.openai.com/v1/images/generations');
    assert.equal(req.headers.Authorization,'Bearer image-fixture');
    return Response.json({data:[{b64_json:image.toString('base64')}]});
  });
  const run=id=>runJob(env,{family,id});
  await Promise.all([run(job.id),run(job.id)]);
  const result=(await submit(job))[1];
  assert.equal(result.status,'done');assert.equal(result.cover,'cover-'+job.id);
  assert.equal(provider.mock.callCount(),1);
  assert.deepEqual(budget(),{reserved:0,media_bytes:image.length});
  const next={...job,id:crypto.randomUUID()};
  assert.equal((await submit(next))[0],202);
  provider.mock.mockImplementation(async()=>Response.json({data:[{b64_json:'AAAA'}]}));
  await run(next.id);
  const failed=(await call('generation/'+next.id))[1];
  assert.equal(failed.status,'failed');assert.match(failed.error,/WebP/);
  assert.deepEqual(budget(),{reserved:0,media_bytes:image.length});
  assert.deepEqual(db.prepare('SELECT id FROM covers').all().map(row=>row.id),[job.id]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM service_usage').get().n,2);
});
test('cover cleanup keeps edited chapter art and the last published chapter art until both are released',async()=>{
  const {call,env,db,login}=setup(),{family}=(await login())[1];
  const draft=crypto.randomUUID(),live=crypto.randomUUID(),unused=crypto.randomUUID();
  const insert=db.prepare('INSERT INTO covers(family,id,bytes,touched) VALUES(?,?,20,0)');
  for(const id of [draft,live,unused])insert.run(family,id);
  const book={id:'book',title:'星星',text:'第1章 回家',versions:[],cover:'fox',
    chapterCovers:{'第1章':{id:'cover-'+draft,source:'generated'}},recordings:[{id:'take',cover:'cover-'+live}],
    published:{rid:'take',tracks:['take'],kids:['kid'],cover:'fox'}};
  const state={people:[{id:'kid',kind:'孩子',name:'星星'}],stories:[book],configs:[]};
  assert.equal((await call('library','PUT',{state,revision:0}))[0],200);
  await collectAssets(env);
  const stored=()=>db.prepare('SELECT id FROM covers ORDER BY id').all().map(row=>row.id);
  assert.deepEqual(stored(),[draft,live].sort());
  book.published=null;delete book.chapterCovers;
  assert.equal((await call('library','PUT',{state,revision:1}))[0],200);
  db.prepare('UPDATE covers SET touched=0').run();await collectAssets(env);
  assert.deepEqual(stored(),[]);
});
test('private audio enforces publication, withdrawal and byte ranges',async()=>{
  const {call,env,db,login}=setup(),{family}=(await login())[1];
  const id='recording-12345',state={people:[{id:'kid',name:'听众',kind:'孩子'}],stories:[{id:'book',text:'正文',title:'故事',versions:[],recordings:[{id}],published:{rid:id,kids:['kid']}}],configs:[]};
  assert.equal((await call('library','PUT',{revision:0,state}))[0],200);
  db.prepare("INSERT INTO generation (family,id,fingerprint,kind,provider,model,style,input,status,reserve,bytes) VALUES(?,?,'fixture','voice','openai','','','','done',0,48)").run(family,id);
  const kid={family,kid:'kid'},request=(method,range)=>new Request('https://example.test/api/audio/'+id,{method,headers:range?{Range:range}:{}});
  const part=await generation(request('HEAD','bytes=12-19'),env,kid,id,true);
  assert.equal(part.status,206);assert.equal(part.headers.get('Content-Length'),'8');assert.equal(part.headers.get('Content-Range'),'bytes 12-19/48');
  assert.equal((await generation(request('HEAD','bytes=100-'),env,kid,id,true)).status,416);
  await assert.rejects(generation(request('HEAD'),env,{family:'another-family',kid:null},id,true),{status:404});
  state.stories[0].published=null;assert.equal((await call('library','PUT',{revision:1,state}))[0],200);
  await assert.rejects(generation(request('HEAD'),env,kid,id,true),{status:404});
});
test('one-time adult invitation, individual configuration permissions and durable budgets',async()=>{
  const {call,db,login}=setup();
  const owner=(await login())[1];
  const config={type:'write',provider:'openai',model:'writer',key:'test-only-credential',perDay:1,share:false};
  assert.equal((await call('configs/config-one','PUT',config))[0],200);
  const invitation=(await call('accounts','POST',{name:'照护者'}))[1];
  await call('session/logout','POST');
  const member=(await login('member@example.test',invitation.code))[1];
  assert.equal(member.family,owner.family);assert.notEqual(member.adult,'owner');
  assert.equal((await login('member@example.test',invitation.code))[0],409);
  assert.deepEqual((await call('configs'))[1],[]);
  const job={id:'acl-job-00000001',kind:'write',provider:'openai',model:'writer',input:'一只猫',config:'config-one'};
  assert.equal((await call('generation','POST',job))[0],403);
  assert.equal((await call('credentials/openai','PUT',{key:'test-fixture-only'}))[0],403);
  assert.equal((await call('accounts','POST',{name:'越权'}))[0],403);
  await login();
  await call('configs/config-one','PUT',{...config,share:true});
  await login('member@example.test');
  assert.equal((await call('generation','POST',job))[0],202);
  assert.equal((await call('generation','POST',job))[0],202);
  assert.equal((await call('generation','POST',{...job,id:'acl-job-00000002'}))[0],429);
  assert.equal(db.prepare('SELECT count(*) AS n FROM service_usage').get().n,1);
  await login();
  await call('accounts/'+member.adult,'DELETE');
  assert.equal((await login('member@example.test'))[0],403);
});
test('a parent can reuse a saved writing key for narration at the same provider and endpoint',async t=>{
  const {call,login,env}=setup();
  await login();
  const endpoint='https://gateway.example/v1';
  env.PROVIDER_ORIGINS='https://gateway.example';
  const writer={provider:'openai',endpoint,type:'write',model:'writer',key:'saved-fixture-key',share:true};
  assert.equal((await call('configs/writer','PUT',writer))[0],200);
  const voice={provider:'openai',endpoint:endpoint+'/',type:'voice',model:'',keyFrom:'writer'};
  assert.equal((await call('configs/voice','PUT',{...voice,provider:'deepseek'}))[0],400);
  assert.equal((await call('configs/voice','PUT',{...voice,endpoint:endpoint+'/other'}))[0],400);
  assert.equal((await call('configs/voice','PUT',voice))[0],200);
  const list=(await call('configs'))[1];
  assert.ok(list.every(c=>!('encrypted' in c)&&!('key' in c)));
  assert.equal(list.find(c=>c.id==='voice').share,0);

  const invitation=(await call('accounts','POST',{name:'照护者'}))[1];
  await login('member@example.test',invitation.code);
  assert.equal((await call('configs/member-voice','PUT',voice))[0],400);
  await call('session/logout','POST');await login('other@example.test');
  assert.equal((await call('configs/other-voice','PUT',voice))[0],400);

  await call('session/logout','POST');await login();
  assert.equal((await call('configs/writer','DELETE'))[0],200);
  t.mock.method(globalThis,'fetch',async(url,{headers})=>{
    assert.equal(url,endpoint+'/models');
    assert.equal(headers.Authorization,'Bearer '+writer.key);
    return Response.json({data:[]});
  });
  assert.equal((await call('configs/voice/check','POST',{}))[0],200);
});
test('connection checks use the replacement key and distinguish rejected credentials from listing restrictions',async t=>{
  const {call,login}=setup();
  await login();
  const writer={provider:'openai',type:'write',model:'writer'};
  await call('configs/write','PUT',{...writer,key:'fixture-old'});
  await call('configs/write','PUT',{...writer,key:'fixture-replacement'});
  const requests=[];
  let status=401,code='invalid_api_key',modelStatus=200;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer fixture-replacement');
    requests.push(new URL(url).pathname);
    if(url.endsWith('/models/writer'))return Response.json({id:'writer'},{status:modelStatus});
    return Response.json({error:{code,message:'private upstream explanation fixture-replacement'}},{status});
  });
  const check=()=>call('configs/write/check','POST',{});
  const rejected=await check();
  assert.equal(rejected[0],422);
  assert.match(rejected[1].error,/api.openai.com.*HTTP 401.*身份凭据/);
  assert.ok(!rejected[1].error.includes('fixture-replacement'));
  assert.deepEqual(requests,['/v1/models']);
  status=403;code='unsupported_country_region_territory';requests.length=0;
  assert.match((await check())[1].error,/HTTP 403.*地区/);
  assert.deepEqual(requests,['/v1/models']);
  code='insufficient_permissions';requests.length=0;
  assert.match((await check())[1].message,/writer/);
  assert.deepEqual(requests,['/v1/models','/v1/models/writer']);
  modelStatus=404;
  assert.match((await check())[1].error,/HTTP 403.*拒绝读取模型列表.*未验证写作权限/);
  await call('configs/voice','PUT',{provider:'openai',type:'voice',model:'',keyFrom:'write'});
  requests.length=0;
  assert.match((await call('configs/voice/check','POST',{}))[1].error,/HTTP 403.*试听/);
  assert.deepEqual(requests,['/v1/models']);
});
test('custom gateway configuration checks public DNS and requires a fresh key for changes',async t=>{
  const {call,env,login}=setup();env.PUBLIC_PROVIDER_GATEWAYS='1';
  await login();
  let address='93.184.216.34';
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(new URL(url).hostname,'cloudflare-dns.com');
    assert.equal(options.headers.Authorization,undefined);
    return Response.json({Status:0,Answer:new URL(url).searchParams.get('type')==='A'?[{type:1,data:address}]:[]});
  });
  const c={provider:'openai',type:'write',model:'fixture',endpoint:'https://gateway.example/v1',key:'test-only-credential'};
  assert.equal((await call('configs/gateway','PUT',c))[0],200);
  assert.equal((await call('configs/gateway','PUT',{...c,endpoint:'https://other.example/v1',key:''}))[0],400);
  address='192.168.1.1';
  assert.equal((await call('configs/gateway','PUT',c))[0],400);
});

test('verified mailbox is required, challenges expire and each code works once',async()=>{
  const {db,call,receive,sendWithProof}=setup();
  const verify=challenge=>call('session/email/verify','POST',challenge);
  const email='parent@example.test';
  const challenge=await receive(email);
  assert.equal((await sendWithProof(email))[0],429);
  const wrong=challenge.code==='000000'?'000001':'000000';
  for(let i=0;i<5;i++)assert.equal((await verify({...challenge,code:wrong}))[0],401);
  assert.equal((await verify(challenge))[0],401);
  db.prepare("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'cooldown:%'").run();
  const expired=await receive(email);
  db.prepare('UPDATE email_challenges SET sent=sent-601').run();
  assert.equal((await verify(expired))[0],401);
  assert.equal(db.prepare('SELECT count(*) n FROM families').get().n,0);
  db.prepare("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'cooldown:%'").run();
  const valid=await receive(email);
  const results=await Promise.all([verify(valid),verify(valid)]);
  assert.deepEqual(results.map(r=>r[0]).sort(),[200,401]);
  assert.equal((await sendWithProof(email))[0],429);
  assert.equal(db.prepare('SELECT count(*) n FROM families').get().n,1);
});

test('retiring legacy shelves rejects old credentials and preserves verified households',async()=>{
  const {db,login}=setup();
  const {hash,newToken}=await import('../server/common.mjs');
  const pass='story-'+newToken();
  db.prepare('INSERT INTO families(id,pass_hash) VALUES(?,?)').run('legacy',await hash(pass));
  assert.equal((await login('parent@example.test',pass))[0],400);
  const [,current]=await login('parent@example.test');
  db.exec(readFileSync(new URL('../migrations/0007_retire_legacy.sql',import.meta.url),'utf8'));
  assert.equal(db.prepare('SELECT id FROM families').get().id,current.family);
  assert.equal(db.prepare('SELECT family FROM erased_families').get().family,'legacy');
  assert.equal((await login('parent@example.test'))[1].family,current.family);
});

test('a transport error or sending budget cannot invalidate an already delivered code',async t=>{
  const {db,env,call,receive,sendWithProof}=setup();
  const email='original@example.test',first=await receive(email);
  const allowResend=()=>db.prepare("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'cooldown:%'").run();
  allowResend();
  const mail=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}));
  assert.equal((await sendWithProof(email))[0],503);
  allowResend();env.EMAIL_DAILY_LIMIT='1';
  assert.equal((await sendWithProof(email))[0],429);
  assert.equal(mail.mock.callCount(),1);
  assert.equal((await call('session/email/verify','POST',first))[0],200);
});

test('mail requires a single-use Turnstile proof for this origin and action before consuming mail quota',async t=>{
  const {call,db}=setup();
  const email='fixture@example.test';
  const send=token=>call('session/email/send','POST',{email,turnstileToken:token});
  assert.equal((await send(''))[0],400);
  let result;
  const site=t.mock.method(globalThis,'fetch',async url=>{
    if(url==='https://api.resend.com/emails')return Response.json({id:'fixture'});
    return Response.json(result);
  });
  for(const fields of [{success:false},{hostname:'other.test'},{action:'checkout'}]){
    result={success:true,hostname:'example.test',action:'email_send',...fields};
    assert.equal((await send('proof'))[0],403);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM email_send_limits WHERE bucket='outbox' OR bucket LIKE 'mail:%'").get().n,0);
  result={success:true,hostname:'example.test',action:'email_send'};
  assert.equal((await send('proof'))[0],200);
  assert.equal((await send('proof'))[0],429);
  assert.equal(site.mock.calls.filter(c=>c.arguments[0]==='https://api.resend.com/emails').length,1);
});

test('verification limits guesses across challenges and recovers after the window',async()=>{
  const {call,db}=setup();
  const guess=()=>call('session/email/verify','POST',{id:'a'.repeat(64),code:'000000'});
  for(let i=0;i<12;i++)assert.equal((await guess())[0],401);
  assert.equal((await guess())[0],429);
  db.prepare("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'verify-minute:%'").run();
  assert.equal((await guess())[0],401);
  db.prepare("UPDATE email_send_limits SET used=60 WHERE bucket LIKE 'verify-hour:%'").run();
  assert.equal((await guess())[0],429);
});

test('mailbox daily allowance survives hourly reset and IP allowance spans addresses',async()=>{
  const {receive,sendWithProof,db}=setup();
  const email='quota@example.test';
  await receive(email);
  db.exec("UPDATE email_send_limits SET expires=0 WHERE bucket LIKE 'cooldown:%' OR bucket LIKE 'mail:%'");
  db.exec("UPDATE email_send_limits SET used=12 WHERE bucket LIKE 'mail-day:%'");
  assert.equal((await sendWithProof(email))[0],429);
  db.exec("UPDATE email_send_limits SET used=20 WHERE bucket LIKE 'ip:%'");
  assert.equal((await sendWithProof('another@example.test'))[0],429);
  assert.equal(db.prepare("SELECT used FROM email_send_limits WHERE bucket='outbox'").get().used,1);
});

test('a two-hour story keeps its model title and resumes at the first unfinished chapter', async t => {
  const {call,env,db,login}=setup();
  const {family}=(await login())[1];
  await call('credentials/openai','PUT',{key:'fixture-value'});
  const input='消防车嘟嘟的故事，需要写成播放时长2小时左右的故事，有不同的场景，对于涉及到的一些内容应该有英文单词说明，目标年龄是3岁男孩';
  const job={id:'two-hour-fire-engine',kind:'write',provider:'openai',model:'fixture',input};
  const task={family,id:job.id};
  const chapters=Array.from({length:24},(_,i)=>({title:'嘟嘟的第'+(i+1)+'站',scene:'去第'+(i+1)+'站帮助朋友'}));
  const calls=[];
  let interrupt=true;
  t.mock.method(globalThis,'fetch',async(_url,request)=>{
    const {messages}=JSON.parse(request.body);
    assert.ok(messages.some(m=>m.content===input));
    let content;
    if(messages[0].content.includes('先规划全书')){
      calls.push('大纲');
      assert.match(messages[0].content,/24 章/);
      content=JSON.stringify({title:'嘟嘟的小城巡游',chapters});
    }else{
      const context=messages.at(-1).content;
      const index=Number(/现在写第 (\d+) 章/.exec(context)[1]);
      calls.push(index);
      assert.match(messages[0].content,/900 个朗读字/);
      if(index>1)assert.ok(context.includes('上一站是'+(index-1)+'。'));
      if(index===3 && interrupt)return new Response(null,{status:429});
      content='嘟嘟的车轮轻轻转动。'.repeat(110)+'这是车轮，wheel。上一站是'+index+'。';
    }
    return Response.json({choices:[{finish_reason:'stop',message:{content}}]});
  });
  assert.equal((await call('generation','POST',job))[0],202);
  const step=()=>runJob(env,task);
  const read=async()=>(await call('generation/'+job.id))[1];
  await step();await step();
  const queued=await read();
  assert.equal(queued.status,'queued');
  assert.equal(queued.currentChapter,chapters[1].title);
  assert.match(queued.savedText,/第1章/);
  assert.equal(queued.draft,'');
  await step();await step();
  const failed=await read();
  assert.equal(failed.status,'failed');
  assert.equal(failed.completed,2);
  assert.equal(failed.retryable,true);
  assert.equal(failed.text,undefined);
  interrupt=false;
  const retry={attempt:'retry-fire-engine'};
  assert.equal((await call('generation/'+job.id+'/retry','POST',retry))[0],200);
  assert.equal((await call('generation/'+job.id+'/retry','POST',retry))[0],200);
  for(let i=2;i<24;i++)await Promise.all([step(),step()]);
  await step();
  const done=await read();
  assert.equal(done.status,'done',done.error);
  assert.equal(done.title,'嘟嘟的小城巡游');
  assert.equal(done.completed,24);
  assert.equal([...done.text.matchAll(/^第(\d+)章 /gm)].length,24);
  assert.ok(done.text.endsWith('上一站是24。'));
  assert.ok(done.text.length>=120*180*0.85);
  assert.deepEqual(calls,['大纲',1,2,3,...Array.from({length:22},(_,i)=>i+3)]);
  const familyBytes=db.prepare('SELECT reserved,media_bytes FROM families').get();
  assert.equal(familyBytes.reserved,0);
  assert.equal(familyBytes.media_bytes,Buffer.byteLength(done.title+done.text));
});

test('chapter calls honor managed writing limits and an explicit retry pays for one call',async t=>{
  const {call,env,db,login}=setup();
  const {family}=(await login())[1];
  const config={type:'write',provider:'openai',model:'fixture',key:'mock-key-only',perDay:1};
  assert.equal((await call('configs/writer','PUT',config))[0],200);
  const job={id:'chapter-quota-request',kind:'write',config:'writer',provider:'openai',model:'fixture',input:'故事时长10分钟'};
  const mock=t.mock.method(globalThis,'fetch',async(_url,req)=>{
    const plan=JSON.parse(req.body).messages[0].content.includes('先规划全书');
    const content=plan?JSON.stringify({title:'河畔的朋友',chapters:[{title:'听见水声',scene:'到达小河'},{title:'找到小鸭',scene:'小鸭回家'}]}):'小鸭慢慢地游回家。'.repeat(120);
    return Response.json({choices:[{finish_reason:'stop',message:{content}}]});
  });
  assert.equal((await call('generation','POST',job))[0],202);
  const next=()=>runJob(env,{family,id:job.id});
  await next();await next();
  const failed=(await call('generation/'+job.id))[1];
  assert.equal(failed.status,'failed');assert.match(failed.error,/用量限制/);
  assert.equal(mock.mock.callCount(),1);
  const path='generation/'+job.id+'/retry',attempt={attempt:'quota-retry-request'};
  assert.equal((await call(path,'POST',attempt))[0],429);
  await call('configs/writer','PUT',{...config,perDay:3});
  assert.equal((await call(path,'POST',attempt))[0],200);
  await next();await next();
  const [status,done]=await call(path,'POST',attempt);
  assert.equal(status,200);assert.equal(done.status,'done',done.error);
  assert.equal(mock.mock.callCount(),3);
  assert.equal(db.prepare('SELECT sum(units) AS units FROM service_usage').get().units,3*job.input.length);
});

test('a stalled chapter becomes retryable on read and a late worker cannot finish its replacement',async t=>{
  const {call,db,env,login}=setup(),{family}=(await login())[1];
  const id='stalled-chapter-test',path='generation/'+id;
  await call('credentials/openai','PUT',{key:'test-key'});
  const chapters=[{title:'河畔',scene:'小河边'},{title:'归途',scene:'回家'}];
  let finishOld,finishNew;
  const oldRequest=Promise.withResolvers(),newRequest=Promise.withResolvers();
  let requests=0;
  t.mock.method(globalThis,'fetch',async()=>{
    const request=++requests;
    if(request===1)return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'回家',chapters})}}]});
    if(request===3)await new Promise(resolve=>{finishOld=resolve;oldRequest.resolve()});
    if(request===4)await new Promise(resolve=>{finishNew=resolve;newRequest.resolve()});
    return Response.json({choices:[{finish_reason:'stop',message:{content:'小兔慢慢走回家。'.repeat(130)}}]});
  });
  assert.equal((await call('generation','POST',{id,kind:'write',provider:'openai',model:'fixture',input:'故事时长10分钟'}))[0],202);
  const step=()=>runJob(env,{family,id});
  await step();await step();
  const first=(await call(path))[1];assert.equal(first.completed,1,first.error);
  const old=step();await Promise.race([old,oldRequest.promise]);
  assert.equal((await call(path))[1].status,'running');
  db.prepare("UPDATE generation SET touched=unixepoch()-301,writing_phase='revising',draft_text='小兔' WHERE id=?").run(id);
  const failed=(await call(path))[1];
  assert.equal(failed.status,'failed');assert.equal(failed.retryable,true);
  assert.equal(failed.completed,1);assert.match(failed.savedText,/第1章 河畔/);assert.equal(failed.draft,'小兔');
  assert.equal(db.prepare('SELECT reserved FROM families').get().reserved,0);
  assert.equal(requests,3);
  assert.equal((await call(path+'/retry','POST',{attempt:'retry-chapter-test'}))[0],200);
  const replacement=step();await Promise.race([replacement,newRequest.promise]);
  finishOld();await old;
  assert.equal((await call(path))[1].status,'running');
  finishNew();await replacement;
  const done=(await call(path))[1];assert.equal(done.status,'done');
  assert.ok(done.text.startsWith(failed.savedText+'\n\n第2章 归途'));assert.equal(requests,4);
});

test('plaza editions expose published tracks across families only to selected listeners and stop after withdrawal',async()=>{
  const {call,db,login}=setup();
  assert.equal((await call('plaza'))[0],401);
  const source=(await login())[1].family;
  const listener={id:'kid',kind:'孩子',name:'听众'};
  const rid='published-voice-001',privateId='private-voice-002';
  const state={people:[listener],configs:[],stories:[{id:'original',title:'秘密新书名',text:'未发布正文',versions:[],
    recordings:[{id:rid,title:'小夜灯',text:'点亮小灯。',duration:1,cloud:true},{id:privateId,text:'私人试音'}],
    published:{title:'小夜灯',cover:'rabbit',rid,kids:['kid']}}]};
  assert.equal((await call('library','PUT',{revision:0,state}))[0],200);
  db.prepare("INSERT INTO generation(family,id,fingerprint,kind,provider,model,style,input,status,reserve,bytes) VALUES(?,?,'x','voice','openai','','','点亮小灯。','done',0,48044)").run(source,rid);
  const publish=revision=>call('plaza','POST',{story:'original',revision});
  const [created,{id}]=await publish(1);
  assert.equal(created,201);assert.equal((await publish(1))[1].id,id);
  const endpoint='plaza/'+id;
  const before=(await call(endpoint))[1];
  assert.equal(before.title,'小夜灯');assert.equal(before.tracks.length,1);
  assert.equal(before.tracks[0].text,'点亮小灯。');
  for(const privateValue of ['秘密新书名','未发布正文','私人试音',source])assert.ok(!JSON.stringify(before).includes(privateValue));
  await call('session/logout','POST');await login('visitor@example.test');
  const target={people:[listener,{...listener,id:'other'}],stories:[],configs:[]};
  assert.equal((await call('library','PUT',{revision:0,state:target}))[0],200);
  assert.equal((await call('plaza'))[1].stories[0].id,id);
  assert.equal((await call(endpoint,'DELETE'))[0],404);
  assert.equal((await call(endpoint+'/audio/'+privateId))[0],404);
  assert.equal((await call(endpoint+'/shelf','PUT',{revision:1,kids:['missing']}))[0],400);
  const add=(revision,kids)=>call(endpoint+'/shelf','PUT',{revision,kids});
  assert.equal((await add(1,['kid']))[0],200);
  assert.equal((await add(1,['other']))[0],409);
  assert.equal((await add(2,['kid']))[0],200);
  assert.equal((await call('library'))[1].state.plazaShelf.length,1);
  await call('session/child','POST',{kid:'other'});
  assert.equal((await call('plaza'))[0],403);
  assert.equal((await call(endpoint+'/audio/'+rid))[0],404);
  assert.deepEqual((await call('library'))[1].state.plazaShelf,[]);
  assert.equal((await add(3,['other']))[0],403);
  await login('visitor@example.test');await call('session/child','POST',{kid:'kid'});
  assert.equal((await call('library'))[1].state.plazaShelf[0].title,'小夜灯');
  assert.equal((await call('library','PATCH',{id,recording:rid,progress:0.5,favorite:true}))[0],200);
  await call('session/logout','POST');await login();assert.equal((await call(endpoint,'DELETE'))[0],200);
  await call('session/logout','POST');await login('visitor@example.test');assert.deepEqual((await call('library'))[1].state.plazaShelf,[]);
  assert.equal((await call(endpoint+'/audio/'+rid))[0],404);
  await call('session/logout','POST');await login();
  const again=(await publish(1))[1];assert.notEqual(again.id,id);
  state.stories[0].archived=true;
  assert.equal((await call('library','PUT',{revision:1,state}))[0],200);
  assert.deepEqual((await call('plaza'))[1].stories,[]);
});

test('a slow chapter continues on the queue without buying saved audio again',async t=>{
  const {call,env,db,login}=setup(),{family}=(await login())[1];
  const id='slow-chapter-recording',task={family,id},parts=['甲','乙','丙'].map(c=>c.repeat(630)+'。');
  assert.equal((await call('configs/slow-voice','PUT',{type:'voice',provider:'deepseek',model:'',key:'fixture-value',perDay:1}))[0],200);
  const queued=[],spoken=[],objects=new Map();
  env.JOBS.send=async message=>queued.push(message);
  env.FILES={
    put:(k,blob)=>objects.set(k,blob),get:k=>objects.get(k),
    list:({prefix})=>({objects:[...objects.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key}))}),
    delete:keys=>keys.forEach(k=>objects.delete(k))
  };
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  t.mock.method(globalThis,'fetch',async()=>{
    const socket=new EventTarget();socket.accept=()=>{};socket.close=()=>{};
    socket.send=raw=>{
      const event=JSON.parse(raw);
      if(event.event==='text'){spoken.push(event.text);return;}
      clock+=220000;
      socket.dispatchEvent(new MessageEvent('message',{data:new Uint8Array(4).buffer}));
      socket.dispatchEvent(new MessageEvent('message',{data:'{"event":"finish","code":"success"}'}));
    };
    return {webSocket:socket};
  });
  assert.equal((await call('generation','POST',{id,kind:'voice',provider:'deepseek',style:'温柔晚安',input:parts.join(''),config:'slow-voice'}))[0],202);
  await runJob(env,queued.shift());
  assert.deepEqual(queued,[task]);
  const next=(await call('generation/'+id))[1];
  assert.equal(next.status,'queued');assert.equal(next.completed,2);
  await Promise.all([runJob(env,queued.shift()),runJob(env,task)]);
  const done=(await call('generation/'+id))[1];
  assert.equal(done.status,'done',done.error);assert.equal(done.bytes,56);
  assert.deepEqual(spoken,parts);assert.equal(queued.length,0);
  assert.equal(db.prepare('SELECT count(*) AS calls FROM service_usage').get().calls,1);
  assert.deepEqual(done.timing,[[631,4/48000],[1262,8/48000]]);
});
