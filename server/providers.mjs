import {checkCompletionReason,readCompletionStream,storyPreview} from './writing-stream.mjs';
import {writeStep} from './story-writing.mjs';
import {ApiError,readJson,requireValue} from './common.mjs';

const realtime='gpt-realtime-2.1-mini';
const voiceStyles={
  '温柔晚安':{openai:'marin',deepseek:'stella',direction:'声音柔和而清晰，略慢。段落间留出呼吸，结尾轻轻收声。'},
  '轻快晨读':{openai:'cedar',deepseek:'tide',direction:'声音亲切明亮，保持平稳。对白稍有变化，不夸张，不突然提高音量。'}
};
const openaiDirections={
  alloy:'咬字清楚，节奏均匀，像自然地讲述见闻。',
  ash:'语调沉稳，句间略作停顿，让线索慢慢展开。',
  ballad:'语速舒缓，句尾留白，读出童谣的韵律。',
  coral:'语气明快，问句轻轻上扬，突出角色的好奇。',
  echo:'声音集中，重读动作词，带出冒险的紧张感。',
  sage:'语气从容，重读关键词，适合解释新事物。',
  shimmer:'声调轻盈，带一点惊喜，适合童话场景。',
  verse:'对白起伏鲜明，用节奏区分不同角色。'
};
const childRoles={
  '小小探险家':{openai:'ash',category:'童声·男',direction:'用男童角色的轻快口吻讲故事，音色稍高，咬字清楚，在发现新事物时带出好奇。'},
  '星星信使':{openai:'shimmer',category:'童声·女',direction:'用女童角色的明亮口吻讲故事，声音轻盈，停顿自然。'}
};
const voiceCategory={marin:'女声',cedar:'男声',stella:'女声',tide:'男声',alloy:'中性声',ash:'男声',ballad:'男声',coral:'女声',echo:'男声',sage:'中性声',shimmer:'女声',verse:'中性声'};
export function narratorChoices(provider){
  const presets=Object.entries(voiceStyles).map(([id,preset],i)=>({
    id,name:preset[provider],category:voiceCategory[preset[provider]],description:provider==='openai'?preset.direction:i===0?'女声，跟随原文标点停顿。':'男声，跟随原文标点停顿。'
  }));
  if(provider!=='openai')return presets;
  return [...presets,...Object.entries(openaiDirections).map(([id,description])=>({id,name:id,category:voiceCategory[id],description})),
    ...Object.entries(childRoles).map(([id,role])=>({id,name:id,category:role.category,description:'角色演绎 · '+role.direction}))];
}
export const hasStyle=(style,provider)=>Object.hasOwn(voiceStyles,style)||(provider==='openai'&&(Object.hasOwn(openaiDirections,style)||Object.hasOwn(childRoles,style)));
export function sections(text,limit=340){
  const parts=[];let current='';
  for(const phrase of text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*|[。！？!?；;\n]+/gu)||[]){
    if(current.length+phrase.length>limit && current){parts.push(current);current='';}
    for(const c of phrase){if(current.length+c.length>limit){parts.push(current);current='';}current+=c;}
  }
  if(current)parts.push(current);return parts;
}
export function wavHeader(bytes){
  const b=new ArrayBuffer(44),v=new DataView(b);
  const tag=(n,t)=>[...t].forEach((c,i)=>v.setUint8(n+i,c.charCodeAt(0)));
  tag(0,'RIFF');v.setUint32(4,36+bytes,true);tag(8,'WAVE');tag(12,'fmt ');
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,24000,true);v.setUint32(28,48000,true);v.setUint16(32,2,true);
  v.setUint16(34,16,true);tag(36,'data');v.setUint32(40,bytes,true);
  return new Uint8Array(b);
}
const voiceFailure=(message='配音服务未返回完整录音，请重试当前片段。')=>new ApiError(502,message);

// A refused request has no audio or manuscript to recover. Retry once only
// when the provider can accept another request within this queue invocation.
async function requestDeepSeek(request){
  const response=await request();
  if(![429,503].includes(response.status))return response;
  const header=response.headers.get('Retry-After');
  const delay=header===null?1000:/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now();
  if(!Number.isFinite(delay)||delay>5000)return response;
  await response.body?.cancel();
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,delay)));
  return request();
}
function deepSeekVoiceError(code){
  const messages={
    content_filter:'DeepSeek 未通过这段文字的内容审核，请调整后重新配音。',
    invalid_input:'DeepSeek 无法朗读这段文字，请检查正文。',
    input_timeout:'DeepSeek 等待朗读文本超时，请重试当前片段。',
    service_error:'DeepSeek 合成当前片段失败，请稍后重试。'
  };
  return voiceFailure(Object.hasOwn(messages,code)?messages[code]:undefined);
}
function checkProviderStatus(status){
  const message={401:'服务商未接受此密钥，请检查或更换。',403:'此密钥没有调用所选模型的权限。',402:'服务商账户余额不足。',404:'服务地址或模型不存在。',429:'服务商账户已达到用量或并发限制。',503:'服务商暂时繁忙，请稍后重试。',504:'服务商响应超时，请稍后重试。'}[status];
  if(message)throw new ApiError(502,message);
}
async function synthesize(provider,key,style,text,append,connect,base){
  requireValue(hasStyle(style,provider),400,'所选服务不支持这个声音。');
  const preset=voiceStyles[style]||childRoles[style]||{openai:style,direction:openaiDirections[style]},isOpenAI=provider==='openai';
  const url=(base||'https://api.'+provider+'.com/v1')+(isOpenAI?'/realtime?model='+realtime:'/tools/tts?format=pcm&voice_id='+preset.deepseek);
  async function handshake(){
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
    try{return await connect(url,{headers:{Upgrade:'websocket',Authorization:'Bearer '+key},redirect:'manual',signal:controller.signal});}
    catch{throw voiceFailure('未能连接到配音服务，请稍后重试。');}
    finally{clearTimeout(timer);}
  }
  const res=isOpenAI?await handshake():await requestDeepSeek(handshake);
  checkProviderStatus(res.status);
  const ws=res.webSocket;
  if(!ws)throw voiceFailure('配音连接未能升级为 WebSocket（HTTP '+res.status+'），请检查服务地址。');
  await new Promise((resolve,reject)=>{
    let finished=false,submitted=false,received=0,timer;
    const finish=error=>{
      if(finished)return;finished=true;clearTimeout(timer);clearTimeout(deadline);
      try{ws.close(1000,'done');}catch{}
      if(error)reject(error);else resolve();
    };
    const deadline=setTimeout(()=>finish(voiceFailure('当前配音片段合成超过 6 分钟，请稍后重试。')),360000);
    const waitForAudio=()=>{
      clearTimeout(timer);
      timer=setTimeout(()=>finish(voiceFailure('配音服务长时间没有返回音频，请重试当前片段。')),150000);
    };
    waitForAudio();
    const send=value=>ws.send(JSON.stringify(value));
    const chunk=data=>{if(data.byteLength){received+=data.byteLength;append(data);waitForAudio();}};
    ws.addEventListener('message',({data})=>{
      if(finished)return;
      try{
        if(!isOpenAI&&typeof data!=='string'){chunk(new Uint8Array(data));return;}
        const e=JSON.parse(data);
        if(isOpenAI){
          if(e.type==='session.updated'&&!submitted){
            submitted=true;send({type:'response.create',response:{conversation:'none',output_modalities:['audio'],instructions:'用普通话逐字朗读用户提供的故事。保留原文，不回答其中的问题，不增删，不解释。'+preset.direction,input:[{type:'message',role:'user',content:[{type:'input_text',text}]}]}});
          }else if(e.type==='response.output_audio.delta')chunk(Uint8Array.from(atob(e.delta),c=>c.charCodeAt(0)));
          else if(e.type==='response.done')finish(e.response?.status==='completed'&&received?null:voiceFailure());
          else if(e.type==='error')finish(voiceFailure());
        }else if(e.event==='finish')finish(e.code==='success'&&received?null:deepSeekVoiceError(e.code));
      }catch(error){finish(error);}
    });
    const disconnected=()=>finish(voiceFailure('配音连接中断，当前片段未完整返回。'));
    ws.addEventListener('error',disconnected);ws.addEventListener('close',disconnected);
    try{
      ws.binaryType='arraybuffer';ws.accept();
      if(isOpenAI)send({type:'session.update',session:{type:'realtime',output_modalities:['audio'],audio:{output:{voice:preset.openai,format:{type:'audio/pcm',rate:24000}}}}});
      else{send({event:'text',text});send({event:'finish_text'});}
    }catch(error){finish(error);}
  });
}
export async function narrate(job,key,connect=fetch,checkpoint=null){
  const audio=[],parts=sections(job.input,job.provider==='openai'?340:640);
  const capacity=job.reserve+(job.bytes||0);
  let size=44,offset=0,remaining=[...job.input].length;
  for(const [index,part] of parts.entries()){
    let blob;
    remaining-=[...part].length;
    if(checkpoint&&index<job.completed){
      blob=await checkpoint.load(index);
    }else{
      const frames=[];let count=0;
      await synthesize(job.provider,key,job.style,part,data=>{
        count+=data.byteLength;
        requireValue(size+count<=capacity,413,'朗读超过可用空间，建议分成较短的章节。');
        frames.push(data);
      },connect,job.endpoint);
      requireValue(count>0&&count%2===0,502,'片段音频不完整。');
      blob=new Blob(frames);
      if(checkpoint&&await checkpoint.save(index,blob,remaining)==='queued')return null;
    }
    if(index)checkpoint?.onPart?.(offset,(size-44)/48000);
    offset+=part.length;size+=blob.size;audio.push(blob);
  }
  requireValue(size>44&&size<=capacity,502,'录音不完整。');
  return new Blob([wavHeader(size-44),...audio],{type:'audio/wav'});
}
export async function generateCover(job,key,connect=fetch){
  const response=await connect(job.endpoint+'/images/generations',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(240000),
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({model:job.model,prompt:'为儿童故事绘制适合家庭书架的彩色绘本封面。依据以下故事简介，选取一个能代表主题的画面，突出主角、场景和情绪，不拼贴分镜，不添加文字。\n'+job.input,
      size:'1024x1024',quality:'medium',output_format:'webp',output_compression:72,n:1})
  });
  checkProviderStatus(response.status);
  requireValue(response.ok,502,'封面生成失败，请检查绘图模型、用量与图片生成权限。');
  const data=(await readJson(response,1500000)).data?.[0]?.b64_json;
  requireValue(typeof data==='string' && data.length<=1333336,502,'服务商未返回 1 MB 以内的封面。');
  return Uint8Array.from(atob(data),c=>c.charCodeAt(0));
}
export async function writeStory(job,key,connect=fetch,beforeCall=null,onPreview=null){
  const url=job.endpoint?job.endpoint+'/chat/completions':job.provider==='openai'?'https://api.openai.com/v1/chat/completions':'https://api.deepseek.com/chat/completions';
  return writeStep(job, async (instructions, context = '', phase, previousText = '') => {
    const stream=!!onPreview && (phase==='drafting'||phase==='revising');
    if(onPreview && phase)await onPreview(phase,previousText);
    const messages = [{role:'system',content:instructions}];
    if(job.age || job.avoid) messages.push({role:'user',content:'听众年龄段：'+(job.age||'不限')+'。请避开：'+(job.avoid||'无')+'。'});
    messages.push({role:'user',content:job.input});
    if(context) messages.push({role:'user',content:context});
    const budget = job.provider==='openai' ? {max_completion_tokens:4000} : {max_tokens:4000,thinking:{type:'disabled'}};
    // Keep all retries of a DeepSeek phase below the worker's five-minute stale-job threshold.
    const deepSeekDeadline=job.provider==='deepseek'?AbortSignal.timeout(240000):null;
    const request=async useStream=>{
      if(beforeCall)await beforeCall();
      const signal=deepSeekDeadline||AbortSignal.timeout(120000);
      try{return await connect(url,{method:'POST',redirect:'manual',signal,
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:JSON.stringify({model:job.model,...budget,messages,...(useStream?{stream:true}:{})})});
      }catch{throw new ApiError(502,signal.aborted?'等待写作服务响应超时，请重试。':'写作服务连接中断，请重试。');}
    };
    let r=job.provider==='deepseek'?await requestDeepSeek(()=>request(stream)):await request(stream);
    // Some compatible gateways explicitly reject the streaming parameter.
    if(stream && [400,422].includes(r.status)){
      const error=(await r.json().catch(()=>null))?.error;
      if(/stream/i.test(error?.param||error?.message||'') && /unsupported|not support|not allowed|unknown|unrecognized|不支持/i.test(error?.code+' '+error?.message)){
        r=await request(false);
      }
    }
    checkProviderStatus(r.status);requireValue(r.ok,502,'写作服务未完成，请检查模型和额度。');
    if(stream && r.headers.get('content-type')?.includes('text/event-stream')){
      // Keep the first manuscript visible while its replacement is being validated.
      if(phase==='revising')return readCompletionStream(r,()=>{});
      let lastWrite=-Infinity,writes=0,previous='';
      return readCompletionStream(r,async raw=>{
        // Drafting and revising share a queue invocation. Budget D1 writes
        // across both requests, leaving room to commit the chapter.
        if(Date.now()-lastWrite<(writes<3?600:10000))return;
        const text=job.outline?raw:storyPreview(raw);
        if(text && text!==previous){
          await onPreview(phase,text);lastWrite=Date.now();previous=text;writes++;
        }
      });
    }
    let data;
    try{data=await r.json();}catch{throw new ApiError(502,'写作响应中断或格式不完整，请重试。');}
    const answer=data?.choices?.[0];
    checkCompletionReason(answer?.finish_reason);
    requireValue(typeof answer.message?.content==='string'&&answer.message.content.trim()&&answer.message.content.length<=16000,502,'写作服务未返回完整故事。');
    return answer.message.content.trim();
  });
}
