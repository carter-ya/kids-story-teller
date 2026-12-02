// Device preview for unpublished text. Recorded releases use the audio element.
function narrationPhrases(text) {
  return text.match(/[^。！？；\n]{1,100}[。！？；]*[”’」』]?|[。！？；]+/gu) || [];
}

// Recording boundaries are measured in seconds. Within each recorded part,
// distribute the sentences over its duration in proportion to their length.
function narrationCues(text,duration,timing){
  const anchors=[[0,0]],cues=[];
  for(const mark of Array.isArray(timing)?timing:[]){
    if(!Array.isArray(mark))continue;
    const [offset,seconds]=mark,[prevOffset,prevSeconds]=anchors.at(-1);
    if(Number.isInteger(offset)&&offset>prevOffset&&offset<text.length&&Number.isFinite(seconds)&&seconds>prevSeconds&&seconds<duration)
      anchors.push([offset,seconds]);
  }
  anchors.push([text.length,duration]);
  for(let i=1;i<anchors.length;i++){
    const [from,start]=anchors[i-1],[to,end]=anchors[i];
    const phrases=narrationPhrases(text.slice(from,to)).filter(line=>line.trim());
    const length=phrases.reduce((sum,line)=>sum+line.length,0);
    let chars=0;
    for(const line of phrases){
      cues.push({text:line,start:(start+(end-start)*chars/length)/duration});
      chars+=line.length;
    }
  }
  return cues;
}

async function localMandarinVoice() {
  const synth=window.speechSynthesis;
  if(!synth)return null;
  if(!synth.getVoices().length)await new Promise(resolve=>{
    const done=()=>{clearTimeout(timer);synth.removeEventListener('voiceschanged',done);resolve()};
    const timer=setTimeout(done,800);
    synth.addEventListener('voiceschanged',done,{once:true});
  });
  const score=v=>(/zh[-_]CN|zh[-_]Hans|cmn/i.test(v.lang)?10:0)+(/enhanced|premium|natural|增强|优质|siri/i.test(v.name)?20:0);
  return synth.getVoices().filter(v=>v.localService && /^(zh|cmn)/i.test(v.lang) && !/yue|zh[-_]HK/i.test(v.lang))
    .sort((a,b)=>score(b)-score(a))[0]||null;
}
function makeUtterance(text,style,voice){
  const u=new SpeechSynthesisUtterance(text);
  u.voice=voice;u.lang=voice.lang;
  u.rate=style==='轻快晨读'?.98:.9;
  return u;
}
