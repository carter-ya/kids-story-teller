import test from 'node:test';
import assert from 'node:assert/strict';
import {narrate,narratorChoices,sections,writeStory} from '../server/providers.mjs';

function connection(provider,eventLog,fail){
  return async(url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer sample-value');
    assert.equal(new URL(url).hostname,'api.'+provider+'.com');
    const socket=new EventTarget();
    const message=data=>socket.dispatchEvent(new MessageEvent('message',{data}));
    socket.accept=()=>{};socket.close=()=>{};
    socket.send=str=>{
      const e=JSON.parse(str);eventLog.push(e);
      queueMicrotask(()=>{
        if(e.type==='session.update')message(JSON.stringify({type:'session.updated'}));
        if(e.type==='response.create'){
          message(JSON.stringify({type:'response.output_audio.delta',delta:'AAAAAA=='}));
          message(JSON.stringify({type:'response.done',response:{status:fail?'incomplete':'completed'}}));
        }
        if(e.event==='finish_text'){
          message(new Uint8Array(4).buffer);
          message(JSON.stringify({event:'finish',code:fail?'service_error':'success'}));
        }
      });
    };
    return {webSocket:socket};
  };
}
for(const provider of ['openai','deepseek']){
  test(provider+' requires a complete audio response and packages PCM as WAV',async()=>{
    const events=[],job={provider,style:'温柔晚安',input:'小狐狸，晚安。',reserve:10000};
    const blob=await narrate(job,'sample-value',connection(provider,events,false));
    assert.equal(blob.size,48);const wav=new DataView(await blob.arrayBuffer());
    assert.equal(wav.getUint32(24,true),24000);assert.equal(wav.getUint32(40,true),4);
    if(provider==='openai'){assert.equal(events[0].session.audio.output.voice,'marin');assert.equal(events[1].response.input[0].content[0].text,job.input);}
    else assert.deepEqual(events,[{event:'text',text:job.input},{event:'finish_text'}]);
    await assert.rejects(narrate(job,'sample-value',connection(provider,[],true)));
  });
}
test('resumed narration places the next text segment after the saved PCM frames',async()=>{
  const first='小'.repeat(338)+'。',marks=[];
  const job={provider:'openai',style:'温柔晚安',input:first+'晚安。',reserve:10000,bytes:96000,completed:1};
  await narrate(job,'sample-value',connection('openai',[],false),{
    load:async()=>new Blob([new Uint8Array(96000)]),save:async()=>{},
    onPart:(offset,seconds)=>marks.push([offset,seconds])
  });
  assert.deepEqual(marks,[[first.length,2]]);
});
test('each additional Realtime voice is sent by name and unavailable for DeepSeek',async()=>{
  for(const style of ['alloy','ash','ballad','coral','echo','sage','shimmer','verse']){
    const events=[],job={style,input:'晚安。',reserve:10000};
    await narrate({...job,provider:'openai'},'sample-value',connection('openai',events,false));
    assert.equal(events[0].session.audio.output.voice,style);
    await assert.rejects(narrate({...job,provider:'deepseek'},'sample-value',()=>assert.fail('Unexpected request')),/不支持这个声音/);
  }
});
test('child character categories select their base voice and direct the performance',async()=>{
  const options=narratorChoices('openai');
  assert.deepEqual(new Set(options.map(v=>v.category)),new Set(['男声','女声','中性声','童声·男','童声·女']));
  assert.deepEqual(narratorChoices('deepseek').map(v=>v.category),['女声','男声']);
  for(const [style,voice,role] of [['小小探险家','ash','男童'],['星星信使','shimmer','女童']]){
    const events=[],job={style,input:'晚安。',reserve:10000};
    await narrate({...job,provider:'openai'},'sample-value',connection('openai',events,false));
    assert.equal(events[0].session.audio.output.voice,voice);
    assert.ok(events[1].response.instructions.includes(role));
    await assert.rejects(narrate({...job,provider:'deepseek'},'sample-value',()=>assert.fail('Unexpected request')),/不支持这个声音/);
  }
});
test('synopsis reads the full source once without planning a new story',async()=>{
  const job={kind:'synopsis',input:'故事时长10分钟。第一章出发。最后一章回家。',model:'fixture',provider:'openai'};
  let calls=0;
  const result=await writeStory(job,'fixture',async(_url,request)=>{
    const {messages}=JSON.parse(request.body);calls++;
    assert.match(messages[0].content,/简介/);assert.equal(messages.at(-1).content,job.input);
    return Response.json({choices:[{finish_reason:'stop',message:{content:'小兔离开家看世界，最后找到归途。'}}]});
  });
  assert.equal(calls,1);assert.deepEqual(result,{text:'小兔离开家看世界，最后找到归途。'});
});
test('segmentation preserves every character and punctuation',()=>{
  const text='月亮。\n小狐狸轻轻说：“晚安！”'+ '光'.repeat(400);
  assert.equal(sections(text,20).join(''),text);assert.ok(sections(text,20).every(x=>x.length<=20));
});
test('writing rejects incomplete answers and preserves the supplied model',async()=>{
  const job={provider:'deepseek',input:'月光下的兔子',model:'deepseek-flash'};
  const mock=async(_url,req)=>{
    assert.equal(JSON.parse(req.body).model,job.model);
    return Response.json({choices:[{finish_reason:'length',message:{content:'一半'}}]});
  };
  await assert.rejects(writeStory(job,'fictional',mock),/输出长度上限/);
});

test('timed short drafts retry an undersized body and keep the model title separate',async()=>{
  const job={provider:'deepseek',kind:'write',input:'松鼠和花生，朗读时长1分钟',model:'fixture'};
  let calls=0;
  const result=await writeStory(job,'fixture',async(url,req)=>{
    const {messages}=JSON.parse(req.body);
    calls++;
    if(calls===2)assert.match(messages.at(-1).content,/实际为 2 个朗读字/);
    const text=calls===1?'松鼠。':'松鼠找花生。'.repeat(36);
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({title:'花生藏在哪',text})}}]});
  });
  assert.equal(calls,2);assert.equal(result.title,'花生藏在哪');assert.equal(result.text,'松鼠找花生。'.repeat(36));
});

test('ambiguous time expressions distinguish listening time from time within the plot',async()=>{
  const {writeStep}=await import('../server/story-writing.mjs');
  const derived=await writeStep({kind:'write',input:'消防车嘟嘟，想听一个半钟头'},async prompt=>{
    if(prompt.includes('提取'))return '{"minutes":90}';
    assert.match(prompt,/18 章/);
    return JSON.stringify({title:'灯亮了',chapters:Array.from({length:18},(_,i)=>({title:'小灯'+i,scene:'路过一盏灯'}))});
  });
  assert.equal(derived.outline.minutes,90);
  const short=await writeStep({kind:'write',input:'小狐狸等了两个小时才见到小鸟'},async prompt=>
    prompt.includes('提取')?'{"minutes":null}':'{"title":"窗前的小鸟","text":"小鸟来了。"}');
  assert.deepEqual(short,{title:'窗前的小鸟',text:'小鸟来了。'});
});

test('invalid model titles, incomplete outlines and persistently short timed chapters fail visibly',async()=>{
  const {writeStep}=await import('../server/story-writing.mjs');
  await assert.rejects(writeStep({kind:'write',input:'小兔'},async()=>JSON.stringify({title:'兔'.repeat(25),text:'晚安。'})),/格式不完整/);
  const job={kind:'write',input:'故事时长10分钟'};
  await assert.rejects(writeStep(job,async()=>'{"title":"嘟嘟","chapters":[]}'),/格式不完整/);
  let calls=0;
  await assert.rejects(writeStep({...job,completed:0,result:'',outline:JSON.stringify({minutes:10,chapters:[{title:'嘟嘟出发',scene:'出发'}]})},async()=>{calls++;return '出发了。'}),/未达到/);
  assert.equal(calls,2);
  const rewrite=await writeStep({kind:'rewrite',input:'将这段改短。'},async()=> '晚安。');
  assert.deepEqual(rewrite,{text:'晚安。'});
});

test('streamed short drafts decode JSON escapes and reject a truncated final answer',async()=>{
  const {storyPreview,readCompletionStream}=await import('../server/writing-stream.mjs');
  const prefix='{"title":"月亮","text":"';
  assert.equal(storyPreview(prefix+'小兔\\n望向\\u67'),'小兔\n望向');
  assert.equal(storyPreview(prefix+'小兔\\n望向\\u6708"}'),'小兔\n望向月');
  const event=JSON.stringify({choices:[{delta:{content:'月亮',reasoning_content:'ignored'},finish_reason:'stop'}]});
  const raw=new TextEncoder().encode('data: '+event+'\r\n\r\ndata: [DONE]\r\n\r\n');
  let offset=0;
  const response=new Response(new ReadableStream({pull(c){
    if(offset<raw.length)c.enqueue(raw.slice(offset,++offset));else c.close();
  }}));
  assert.equal(await readCompletionStream(response,async()=>{}),'月亮');
  assert.equal(await readCompletionStream(new Response('data: '+event+'\n\ndata: [DONE]'),async()=>{}),'月亮');
  await assert.rejects(readCompletionStream(new Response('data: '+event+'\n\n'),async()=>{}),/未返回完整故事/);
  const aborted=event.replace('"stop"','"insufficient_system_resource"');
  await assert.rejects(readCompletionStream(new Response('data: '+aborted+'\n\ndata: [DONE]\n\n'),async()=>{}),/计算资源不足/);
});

test('an explicitly unsupported streaming option falls back to a normal short story',async()=>{
  const requests=[];
  const result=await writeStory({kind:'write',provider:'openai',input:'小兔',model:'fixture'},'fixture',async(_url,request)=>{
    const body=JSON.parse(request.body);requests.push(body.stream);
    if(body.stream)return Response.json({error:{message:'stream is not supported'}},{status:400});
    return Response.json({choices:[{finish_reason:'stop',message:{content:'{"title":"雨天","text":"小兔听见了雨声。"}'}}]});
  },null,async()=>{});
  assert.deepEqual(requests,[true,undefined]);
  assert.equal(result.text,'小兔听见了雨声。');
});

test('slow streamed drafting and revision leave a bounded number of preview writes per chapter',async t=>{
  let clock=1000000,calls=0;
  t.mock.method(Date,'now',()=>clock);
  const counts={drafting:0,revising:0};
  const job={kind:'write',provider:'openai',input:'故事时长10分钟',model:'fixture',completed:0,result:'',
    outline:JSON.stringify({minutes:10,chapters:[{title:'回家',scene:'走过小河'},{title:'晚安',scene:'到家'}]})};
  const result=await writeStory(job,'fixture',async()=>{
    const words=++calls===1?'小兔':'小兔慢慢走回家了';
    let n=0;
    return new Response(new ReadableStream({pull(c){
      clock+=1000;
      const data=++n<=115?JSON.stringify({choices:[{delta:{content:words},finish_reason:n===115?'stop':null}]}):'[DONE]';
      c.enqueue(new TextEncoder().encode('data: '+data+'\n\n'));if(data==='[DONE]')c.close();
    }}),{headers:{'Content-Type':'text/event-stream'}});
  },null,async(phase,text)=>{if(text)counts[phase]++});
  assert.equal(calls,2);
  assert.equal(result.text,'小兔慢慢走回家了'.repeat(115));
  assert.ok(counts.drafting>=3&&counts.drafting<=15);
  assert.equal(counts.revising,1);
});

test('DeepSeek waits for active audio past the handshake and synthesis deadlines',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const socket=new EventTarget();
  const frame=data=>socket.dispatchEvent(new MessageEvent('message',{data}));
  let signal;
  socket.close=()=>{};
  socket.accept=()=>{};
  socket.send=data=>{
    if(JSON.parse(data).event!=='finish_text')return;
    for(let i=0;i<3;i++){
      t.mock.timers.tick(80000);
      frame(new Uint8Array(4).buffer);
    }
    frame(JSON.stringify({event:'finish',code:'success'}));
  };
  const job={provider:'deepseek',style:'温柔晚安',input:'晚安。',reserve:10000};
  const result=await narrate(job,'sample-value',async(_url,opts)=>{
    signal=opts.signal;return {webSocket:socket};
  });
  assert.equal(signal.aborted,false);
  assert.equal(result.size,56);
});

test('DeepSeek only retries an explicitly refused connection before submitting text',async()=>{
  const job={provider:'deepseek',style:'温柔晚安',input:'小兔。',reserve:10000};
  const events=[];let attempts=0;
  const blob=await narrate(job,'sample-value',async(url,options)=>{
    if(!attempts++)return new Response(null,{status:503,headers:{'Retry-After':'0'}});
    return connection(job.provider,events,false)(url,options);
  });
  assert.equal(attempts,2);assert.equal(blob.size,48);
  assert.equal(events.filter(e=>e.event==='text').length,1);
  const saved=[];
  await assert.rejects(narrate(job,'sample-value',connection(job.provider,[],true),{
    save:(...part)=>saved.push(part)
  }),/DeepSeek 合成当前片段失败/);
  assert.deepEqual(saved,[]);
});

test('DeepSeek retries a busy writer once with the same model and respects longer cooldowns',async()=>{
  const job={kind:'write',provider:'deepseek',input:'小兔。',model:'chosen'};
  const models=[];let charges=0;
  const result=await writeStory(job,'fixture',async(_url,opts)=>{
    models.push(JSON.parse(opts.body).model);
    if(models.length===1)return new Response(null,{status:429,headers:{'Retry-After':'0'}});
    return Response.json({choices:[{finish_reason:'stop',message:{content:'{"title":"雨天","text":"小兔回家。"}'}}]});
  },()=>charges++);
  assert.deepEqual(models,['chosen','chosen']);assert.equal(charges,2);assert.equal(result.title,'雨天');
  let attempts=0;
  await assert.rejects(writeStory(job,'fixture',async()=>{
    attempts++;return new Response(null,{status:429,headers:{'Retry-After':'60'}});
  }),/并发限制/);
  assert.equal(attempts,1);
});
