let now=null, isPlaying=false, speechPos=0, speechClock=0, speechRun=0, sleepUntil=0, lastStamp=0;
const deviceVoice=()=>window.speechSynthesis;
let spokenCue=-1;
function position(){
  if(!now)return 0;
  if(now.audio)return audio.currentTime||0;
  if(!isPlaying)return speechPos;
  const end=(spokenCue>=0?now.cues[spokenCue+1]?.start??1:1)*now.duration;
  return Math.max(0,Math.min(end-.00001,speechPos+(Date.now()-speechClock)/1000));
}
function cueAt(pos){
  return Math.max(0,now.cues.findLastIndex(cue=>cue.start<=pos/now.duration));
}
function currentCue(){return spokenCue>=0?spokenCue:cueAt(position())}
function remember(force=false){
  if(!signedIn || !now || now.preview || (!force && Date.now()-lastStamp<5000))return;
  state.progress[keyFor(now)]={pos:position(),at:Date.now()};lastStamp=Date.now();listenerChange(now.id,{recording:now.recording,progress:state.progress[keyFor(now)].pos});save();
}
function stopPlayback(keepTimer=false){
  if(now)remember(true);
  speechRun++;deviceVoice()?.cancel();audio.pause();audio.removeAttribute('src');audio.load();
  now=null;isPlaying=false;speechPos=0;spokenCue=-1;if(!keepTimer){clearTimeout(sleepTimer);sleepUntil=0;}
  updateMini();
}
function pausePlayback(){
  if(!now)return;
  const pos=position();speechRun++;deviceVoice()?.cancel();audio.pause();
  isPlaying=false;speechPos=pos;remember(true);syncPlayer();
}
function ended(){
  isPlaying=false;speechPos=0;spokenCue=-1;audio.currentTime=0;remember(true);syncPlayer();
  if(!now||now.preview)return;
  const items=listed(),index=items.findIndex(item=>item.id===now.id);
  if(index<0)return;
  let book=items[index];
  const chapter=book.tracks?.findIndex(track=>track.recording===now.recording)??-1;
  const nextChapter=chapter>=0?book.tracks[chapter+1]:null;
  if(nextChapter)loadItem({...book,...nextChapter},false,true);
  else{
    if(!state.prefs[state.kid]?.continuous||!items[index+1])return;
    book=items[index+1];
    loadItem({...book,...book.tracks?.find(track=>track.recording===book.recording)});
  }
  if(page==='player')go('player',book.id);
  else updateMini();
  play();
}
async function speak(){
  if(!deviceVoice()){notify('此浏览器没有设备朗读功能，可以读正文或播放书架上的录音。');return;}
  const token=++speechRun;deviceVoice().cancel();
  const voice=await localMandarinVoice();
  if(token!==speechRun||!now)return;
  if(!voice){notify('设备没有可用的普通话音色，可阅读正文或试听内置录音。');return;}
  if(!now.cues.length)return;
  const resumedAt=speechPos,firstCue=cueAt(resumedAt);
  let idx=firstCue;
  const start=now.cues[idx].start,end=now.cues[idx+1]?.start??1;
  let skip=Math.min(now.cues[idx].text.length-1,Math.max(0,Math.floor(now.cues[idx].text.length*(speechPos/now.duration-start)/(end-start))));
  const line=()=>{
    if(token!==speechRun||!now)return;
    if(idx>=now.cues.length){ended();return;}
    spokenCue=idx++;
    const cue=now.cues[spokenCue],next=now.cues[idx]?.start??1;
    const offset=skip;skip=0;
    const u=makeUtterance(cue.text.slice(offset),now.voice,voice);
    const align=char=>{
      if(token!==speechRun)return;
      const cueTime=(cue.start+(next-cue.start)*(offset+char)/cue.text.length)*now.duration;
      speechPos=Math.max(spokenCue===firstCue?resumedAt:0,cueTime);
      speechClock=Date.now();
    };
    align(0);syncPlayer();
    u.onboundary=event=>align(event.charIndex);
    u.onend=line;u.onerror=e=>{if(token!==speechRun||['interrupted','canceled'].includes(e.error))return;pausePlayback();notify('设备语音不可用，可以展开正文阅读。')};
    deviceVoice().speak(u);
  };
  isPlaying=true;speechClock=Date.now();line();syncPlayer();
}
async function play(){
  if(!now)return;
  if(!now.audio){speak();return;}
  try{await audio.play();isPlaying=true;}catch{isPlaying=false;notify('播放未开始，请点播放键再试。');}syncPlayer();
}
function seek(pos){if(!now)return;pos=Math.max(0,Math.min(now.duration,pos));if(now.audio){if(audio.readyState)audio.currentTime=pos;}else{const playing=isPlaying;pausePlayback();spokenCue=-1;speechPos=pos;if(playing)speak();}remember(true);syncPlayer();}
function loadItem(item,preview=false,fromStart=false){
  if(now?.id===item.id && now?.recording===item.recording && now?.preview===preview)return;
  stopPlayback(true);
  const text=!item.recording&&sample(item.id)?item.title+'\n\n'+item.text:item.text;
  now={...item,preview,cues:narrationCues(text||'',item.duration||1,item.timing)};
  const pos=preview||fromStart?0:state.progress[keyFor(item)]?.pos||0;
  if('mediaSession' in navigator && 'MediaMetadata' in window)navigator.mediaSession.metadata=new MediaMetadata({title:item.chapterTitle||item.title,artist:'晚安邮局',artwork:[{src:new URL(item.cover,location.href).href,type:'image/webp'}]});
  if(item.audio){audio.src=item.audio;const id=item.id;audio.onloadedmetadata=()=>{if(now?.id!==id)return;now.duration=audio.duration||item.duration;audio.currentTime=Math.min(pos,now.duration-.1);syncPlayer()};}
  else speechPos=pos>=item.duration?0:pos;
}
function openPlayer(id,auto,recording){
  const item=listed().find(i=>i.id===id);if(!item)return;
  loadItem({...item,...item.tracks?.find(r=>r.recording===(recording||item.recording))},!signedIn);go('player',id);if(auto)play();
}
const mini=$('#mini');
let miniPosition=null,miniDrag=null,suppressMiniClick=false;
function placeMini(x,y){
  if(mini.hidden)return;
  const bounds=mini.getBoundingClientRect();
  x=Math.max(0,Math.min(x,document.documentElement.clientWidth-bounds.width));
  y=Math.max(0,Math.min(y,innerHeight-bounds.height));
  miniPosition={x,y};
  Object.assign(mini.style,{left:x+'px',top:y+'px',right:'auto',bottom:'auto'});
}
mini.addEventListener('pointerdown',event=>{
  if(!event.isPrimary||event.button!==0)return;
  suppressMiniClick=false;
  if(event.target.closest('.mini-play,.mini-close'))return;
  const rect=mini.getBoundingClientRect();
  miniDrag={id:event.pointerId,x:event.clientX,y:event.clientY,left:rect.left,top:rect.top};
  (event.target.closest('.mini-story')||mini).setPointerCapture(event.pointerId);
});
window.addEventListener('pointermove',event=>{
  if(miniDrag?.id!==event.pointerId)return;
  const dx=event.clientX-miniDrag.x,dy=event.clientY-miniDrag.y;
  if(!miniDrag.moved&&Math.hypot(dx,dy)<5)return;
  miniDrag.moved=true;
  mini.classList.add('dragging');
  placeMini(miniDrag.left+dx,miniDrag.top+dy);
});
function finishMiniDrag(event){
  if(miniDrag?.id!==event.pointerId)return;
  suppressMiniClick=miniDrag.moved&&event.type==='pointerup';
  mini.classList.remove('dragging');miniDrag=null;
}
for(const event of ['pointerup','pointercancel','lostpointercapture'])window.addEventListener(event,finishMiniDrag);
mini.addEventListener('click',event=>{
  if(suppressMiniClick&&event.detail){event.preventDefault();event.stopPropagation();}
  suppressMiniClick=false;
},true);
mini.addEventListener('dragstart',event=>event.preventDefault());
function fitMini(){if(miniPosition)placeMini(miniPosition.x,miniPosition.y)}
window.addEventListener('resize',fitMini);
new ResizeObserver(fitMini).observe(mini);
function updateMini(){
  mini.hidden=!now||page==='player'||now.preview;
  if(mini.hidden){mini.replaceChildren();delete mini.dataset.view;return;}
  const view=JSON.stringify([now.id,now.recording,now.title,now.cover]);
  if(mini.dataset.view!==view){
    mini.dataset.view=view;
    mini.innerHTML='<button type="button" class="mini-story" title="点击打开播放器，拖动调整位置" data-act="reopen" aria-label="打开播放器：'+html(now.title)+'"><img draggable="false" src="'+html(now.cover)+'" alt=""><span><strong>'+html(now.chapterTitle||now.title)+'</strong><small class="mini-line"></small><small class="mini-clock"></small></span></button>'+
      '<button type="button" class="mini-play" data-act="toggle"><span class="show-play">'+icon('play',20)+'</span><span class="show-pause">'+icon('pause',20)+'</span></button>'+
      '<button type="button" class="mini-close" data-act="stop" aria-label="停止并关闭播放器">'+icon('close',18)+'</button>';
  }
  const toggle=mini.querySelector('.mini-play');
  toggle.dataset.playing=String(isPlaying);
  toggle.setAttribute('aria-label',isPlaying?'暂停':'播放');
  const line=mini.querySelector('.mini-line'),text=now.cues[currentCue()]?.text||'';
  if(line.textContent!==text)line.textContent=text;
  mini.querySelector('.mini-clock').textContent=time(position())+' / '+time(now.duration);
  mini.style.setProperty('--played',Math.min(100,100*position()/(now.duration||1))+'%');
}
function captionLine(cue){
  const clauses=cue.text.match(/[^，；：、]+[，；：、]*|[，；：、]+/gu)||[];
  return '<p>'+clauses.map(clause=>'<span>'+html(clause)+'</span>').join('')+'</p>';
}
function syncReadalong(){
  const panel=$('.read-along');
  if(!panel||!now.cues.length)return;
  const lines=panel.querySelector('.caption-lines');
  const index=currentCue(),active=lines.children[index];
  if(!active||active.hasAttribute('aria-current'))return;
  const previous=lines.querySelector('[aria-current]');
  panel.classList.toggle('caption-advance',isPlaying&&previous?.nextElementSibling===active);
  previous?.removeAttribute('aria-current');
  active.setAttribute('aria-current','true');
  panel.querySelector('.caption-next').textContent=now.cues[index+1]?.text||'';
}
function syncPlayer(){
  if(page==='player' && now){
    syncReadalong();
    const range=$('#seek');if(range){range.max=now.duration;range.value=position();}
    if($('#buffering'))$('#buffering').hidden=!now.audio||audio.readyState>=3||audio.error;
    if($('#clock')){$('#elapsed').textContent=time(position());$('#duration').textContent=time(now.duration);}
    const button=$('#play-button');
    if(button){button.setAttribute('aria-label',isPlaying?'暂停':'播放');button.dataset.playing=String(isPlaying);}
    const knob=$('#seek');if(knob)knob.style.setProperty('--played',(100*(position()/(now.duration||1)))+'%');
  }
  updateMini();
}
function playerPage(){
  const book=listed().find(i=>i.id===routeId);
  const item=book && {...book,...book.tracks?.find(r=>r.recording===(book.id===now?.id?now.recording:book.recording))};
  if(!item)return '<div class="wrap">'+empty('这篇故事已离开书架','回到书架挑一篇吧。',act('back-shelf','我的书架'))+'</div>';
  loadItem(item,!signedIn);
  const bedtime=sleepLabel();
  return `<div class="wrap listening-room"><div class="room-nav">${act('back-shelf',icon('chevron-left',18)+(signedIn?'我的书架':'返回首页'),'room-back')}
    <span>${icon('moon',19)} 听故事</span></div>
    <section class="storybook-player" aria-label="绘本故事播放器">
      <div class="player-stage"><span class="stage-star star-one" aria-hidden="true">${icon('sparkle',45)}</span><span class="stage-star star-two" aria-hidden="true">${icon('sparkle',24)}</span>
        <figure class="story-window"><div class="record-sleeve"><img src="${item.cover}" alt="${html(item.title)}的故事插画"></div><figcaption>${icon('music',18)} ${html(item.theme)}</figcaption></figure><span class="stage-moon" aria-hidden="true">${icon('moon',48)}</span>
      </div>
      <div class="radio-face"><p class="radio-series">${icon('headphones',19)} ${item.recording&&item.audio?'AI 合成朗读':item.audio?'普通话故事录音':'设备中文朗读'}</p>
        <h1>${html(item.title)}</h1>
        ${item.chapterTitle?pick('play-chapter','播放章节',item.tracks.map(r=>[r.recording,r.chapterTitle]),item.recording):''}
        ${now.cues.length?`<section class="read-along" aria-label="同步字幕">
          <div class="caption-label" aria-hidden="true">${icon('captions',17)}同步字幕</div>
          <div class="caption-lines">${now.cues.map(captionLine).join('')}</div>
          <p class="caption-next" aria-hidden="true"></p>
        </section>`:''}
        <div class="sound-track"><label class="sr-only" for="seek">播放进度</label><input id="seek" type="range" min="0" max="${now.duration}" step=".1" value="${position()}"><div id="clock" class="meta"><span id="elapsed"></span><span id="duration"></span></div></div>
        <div class="transport"><button data-act="rewind" aria-label="后退 10 秒">${icon('skip-back',32)}<small>后退</small></button>
        <button id="play-button" class="play-disc" data-act="toggle" aria-label="播放"><span class="show-play">${icon('play',32)}</span><span class="show-pause">${icon('pause',32)}</span></button>
        <button data-act="forward" aria-label="前进 10 秒">${icon('skip-forward',32)}<small>前进</small></button></div>
        <div class="radio-tools">${act(signedIn?'fav':'login',icon(signedIn&&liked(item.id)?'heart-fill':'heart',20)+(signedIn&&liked(item.id)?'已收藏':'收藏'),'radio-tool',item.id)}${act('timer',icon('timer',20)+'<span id="sleep-label">'+bedtime+'</span>','radio-tool')}</div>
        <p id="buffering" class="hint" role="status" hidden>${icon('paw',16)} 录音载入中…</p>
      </div></section>
      <details class="transcript"><summary><span class="paper-stamp">${icon('rabbit',29)}</span>故事原文<span class="fold-arrow">${icon('chevron-down',21)}</span></summary>
        <article class="story-letter"><h2>${html(item.chapterTitle||item.title)}</h2><div class="letter-text">${html(item.text)}</div><div class="letter-end" aria-hidden="true">${icon('envelope',24)}</div></article>
        ${item.audio?'<a class="write-link" href="'+html(item.audio)+'" download>保存这段录音</a>':''}</details>
      ${!signedIn?'<div class="listen-invite"><p>想给孩子写一篇？</p>'+act('login','写自己的故事','secondary')+'</div>':''}
  </div>`;
}
pages.set('player',playerPage);
on('listen',id=>openPlayer(id,true));on('reopen',()=>now&&go('player',now.id));
on('toggle',()=>isPlaying?pausePlayback():play());on('stop',()=>{stopPlayback();render()});
on('back-shelf',()=>{if(!signedIn)stopPlayback();go(signedIn?'shelf':'welcome')});on('rewind',()=>seek(position()-10));on('forward',()=>seek(position()+10));
function sleepLabel(){
  return sleepUntil?new Date(sleepUntil).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})+' 暂停':'睡眠定时';
}
function setSleepMinutes(minutes){
  clearTimeout(sleepTimer);
  sleepUntil=minutes?Date.now()+minutes*60000:0;
  if(minutes)sleepTimer=setTimeout(()=>{pausePlayback();setSleepMinutes(0);},minutes*60000);
  if($('#sleep-label'))$('#sleep-label').textContent=sleepLabel();
}
on('timer',()=>{
  const left=sleepUntil?Math.max(1,Math.ceil((sleepUntil-Date.now())/60000)):'';
  dialog('睡眠定时','<label class="field">多少分钟后暂停？<input type="number" name="minutes" inputmode="numeric" min="1" max="1440" step="1" required placeholder="例如 15" value="'+left+'"></label>',
    (sleepUntil?act('cancel-sleep','关闭定时','light'):'')+submitBtn('设置定时'),data=>{
      const minutes=Number(data.get('minutes'));
      if(!Number.isInteger(minutes)||minutes<1||minutes>1440)throw Error('请输入 1 到 1440 之间的整数分钟。');
      setSleepMinutes(minutes);accepted();
    });
});
on('cancel-sleep',()=>{setSleepMinutes(0);accepted()});
document.addEventListener('change',e=>{if(e.target.id==='seek')seek(Number(e.target.value));if(e.target.name==='play-chapter')openPlayer(routeId,true,e.target.value)});
audio.addEventListener('ended',ended);
for(const event of ['waiting','canplay','playing'])audio.addEventListener(event,syncPlayer);
audio.addEventListener('timeupdate',()=>{if(now?.audio){remember();syncPlayer()}});
audio.addEventListener('pause',()=>{if(now?.audio){isPlaying=false;syncPlayer()}});
audio.addEventListener('play',()=>{if(now?.audio){isPlaying=true;syncPlayer()}});
audio.addEventListener('error',()=>{if(now?.audio&&audio.getAttribute('src')){isPlaying=false;syncPlayer();notify('录音加载失败，请重新打开这篇故事。')}});
setInterval(()=>{if(now&&!now.audio&&isPlaying){syncPlayer();remember()}},1000);
window.addEventListener('pagehide',()=>remember(true));
if('mediaSession' in navigator){
  for(const [action,handler] of Object.entries({play,pause:pausePlayback,seekbackward:()=>seek(position()-10),seekforward:()=>seek(position()+10)})){
    try{navigator.mediaSession.setActionHandler(action,handler)}catch{}
  }
}
