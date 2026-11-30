function voiceChoices(){
  const presets=[['温柔晚安','温柔晚安','moon'],['轻快晨读','轻快晨读','sun']];
  if(!cloud)return presets;
  const configs=configsFor('voice');
  const provider=(configs.find(c=>c.preferred)||configs[0])?.provider||'openai';
  const names=provider==='openai'?['Marin','Cedar']:['Stella','Tide'];
  const choices=presets.map(([id,label,icon],i)=>[id,names[i]+' · '+label,icon]);
  if(provider==='openai'){
    for(const name of ['Alloy','Ash','Ballad','Coral','Echo','Sage','Shimmer','Verse'])choices.push([name.toLowerCase(),name,'music']);
  }
  return choices;
}
const bookTitleLimit=48,chapterTitleLimit=24;
function checkTitle(value,limit){
  const name=value.trim();
  if(!name||/[\r\n]/.test(name)||[...name].length>limit)throw Error('标题须为 1 到 '+limit+' 个字符。');
  return name;
}
function manuscriptWords(text){return (text.match(/[\p{Script=Latin}\p{N}]+|\p{L}/gu)||[]).length}

const covers=SAMPLES.map(s=>[s.id,s.theme,'flower']);
let importMode=false,libraryQuery='',libraryChild='all';
const jobTimers=new Map();
function makeStory(idea, text='',series='',title='待拟书名'){
  return {id:uid(),idea,title,text,series,cover:'fox',versions:[],recordings:[],published:null,archived:false,updated:Date.now()};
}
function buildText(s){
  const who=child()?.name||'小朋友';
  return `“${s.idea}。”${who}把这个念头写进信封，放在窗台上。\n\n天刚擦黑，小狐狸邮差就来了。它举起小灯，沿着蒲公英小路走，一步，两步。风吹响树叶，小狐狸停下脚步，听见一只迷路的小鸟在轻轻哼歌。\n\n“我们一起走吧。”它把灯提得高了一点。月光下，小鸟看见熟悉的屋顶，扇扇翅膀飞回了家。\n\n等小狐狸回到窗前，信封里多了一根小羽毛。它轻轻说：“晚安。明天，这里还有新的故事。”`;
}
function jobLabel(j){if(j.type==='cover')return '正在绘制故事封面';return j.type==='write'?'小狐狸正在写故事':'小狐狸正在准备朗读'}
// Keep transient previews out of the synced family shelf.
const readingProgress=new WeakMap();
function progressLabel(job,view){
  if(!cloud)return jobLabel(job);
  if(view?.reconnecting)return '正在重新连接，稍后更新进度';
  if(!view)return '正在同步稿件和任务状态…';
  if(job.type==='cover')return view.status==='queued'?'封面正在排队':'正在绘制故事封面';
  if(view.status==='done')return '全文已保存';
  const count=view.chapters?'已保存 '+view.completed+' / '+view.chapters+' 章 · ':'';
  if(view.status==='queued')return count+(view.chapters?'下一章正在排队':'稿件已保存，正在排队');
  if(job.type==='voice')return '正在配音'+(view.completed?' · 已完成 '+view.completed+' 段':'');
  const labels={intent:'正在确认朗读时长',outline:'正在构思书名和章节',revising:'正在调整本段篇幅'};
  return count+(labels[view.phase]||(view.chapters?'正在写第 '+(view.completed+1)+' 章':'正在写正文'));
}
function jobReader(job){
  return `<div class="wrap section-page live-reader" id="job-reader" data-follow="${job.type==='write'}">
    <div class="actions">${act('create','回稿架','light')}</div>
    <article class="card reader-paper"><h1 data-reader-title></h1>
    <div class="reader-tools"><p role="status" data-reader-status></p>
    <small data-reader-leave hidden>可以回稿架，任务会在后台继续。</small>
    <div class="actions"><button type="button" class="light" data-act="jump-draft" hidden>继续跟随最新内容</button><button type="button" class="primary" data-act="finish-reading" hidden>打开稿件</button></div></div>
    <div data-reader-pages></div><div data-reader-end></div></article></div>`;
}
function updateReader(s,job,view){
  const reader=$('#job-reader');
  const pages=reader.querySelector('[data-reader-pages]');
  const writing=job.type==='write';
  const saved=writing?(view?.savedText??s.text):(job.input??s.text);
  const sections=writing && (view?.chapters || !view)?manuscriptChapters(saved):[];
  if(saved && !sections.length)sections.push({title:'',text:saved});
  if(writing && (view?.currentChapter||view?.draft)){
    const title=view.currentChapter?'第'+(view.completed+1)+'章 '+view.currentChapter:'';
    sections.push({title,text:view.draft||'',draft:true});
  }
  // Chapter order is fixed by the outline. Promote each draft in the same
  // section so selection and scroll anchoring survive its final snapshot.
  sections.forEach((chapter,index)=>{
    let section=pages.children[index];
    if(!section){
      section=document.createElement('section');
      section.innerHTML='<h2></h2><div class="reader-prose"></div>';
      pages.append(section);
    }
    const heading=section.firstElementChild,body=section.lastElementChild;
    if(heading.textContent!==chapter.title)heading.textContent=chapter.title;
    heading.hidden=!chapter.title;
    section.toggleAttribute('data-reader-current',!!chapter.draft);
    body.toggleAttribute('data-reader-draft',!!chapter.draft);
    body.toggleAttribute('data-reader-saved',!chapter.draft);
    const previous=body.textContent;
    if(previous!==chapter.text){
      if(chapter.text.startsWith(previous))body.append(chapter.text.slice(previous.length));
      else body.textContent=chapter.text;
    }
  });
  while(pages.children.length>sections.length)pages.lastElementChild.remove();
  reader.querySelector('[data-reader-title]').textContent=view?.title||job.title||s.title;
  reader.querySelector('[data-reader-status]').textContent=progressLabel(job,view);
  reader.querySelector('[data-reader-leave]').hidden=!(cloud&&view&&!view.reconnecting);
  if(writing)followOutput(reader);
}
function followOutput(reader){
  if(reader?.dataset.follow!=='true')return;
  const end=reader.querySelector('[data-reader-end]');
  if(end.getBoundingClientRect().bottom>innerHeight-24)end.scrollIntoView({block:'end'});
  reader.dataset.scrollY=String(scrollY);
}
window.addEventListener('scroll',()=>{
  const reader=$('#job-reader[data-follow=true]');
  if(!reader)return;
  if(scrollY+2<Number(reader.dataset.scrollY) && reader.querySelector('[data-reader-end]').getBoundingClientRect().bottom>innerHeight){
    reader.dataset.follow='false';
    reader.querySelector('[data-act=jump-draft]').hidden=false;
  }
  reader.dataset.scrollY=String(scrollY);
},{passive:true});
on('jump-draft',()=>{
  const reader=$('#job-reader');
  reader.dataset.follow='true';reader.querySelector('[data-act=jump-draft]').hidden=true;
  followOutput(reader);
});
on('finish-reading',()=>{render();scrollTo(0,0)});
function showJobProgress(id,job,view){
  readingProgress.set(job,view);
  if(page==='create'){
    const row=document.getElementById('job-label-'+id);
    if(row)row.textContent=progressLabel(job,view);
    const title=row?.closest('.list-row')?.querySelector('h3');
    if(title && view.title)title.textContent=view.title;
  }
  if(page!=='edit'||routeId!==id||!$('#job-reader'))return;
  updateReader(story(id),job,view);
}
function schedule(id){
  if(cloud)return cloudPoll(id);
  if(jobTimers.has(id))return;
  const job=state.jobs[id];if(!job)return;
  jobTimers.set(id,setTimeout(()=>{
    jobTimers.delete(id);const s=story(id),j=state.jobs[id];if(!s||!j)return;
    if(j.type==='write'){
      const text=buildText(s);
      if(used()+bytes(text)<=limitBytes){s.title='小狐狸的羽毛来信';s.text=text;}else notify('家庭空间已满，想法已保留。');
    }else if(used()+j.reserve+bytes(j.input??s.text)+1024<=limitBytes){
      advanceTour(3,4,id);
      s.recordings.unshift({id:uid(),chapter:j.chapter,title:j.title??s.title,text:j.input??s.text,voice:j.voice,duration:Math.max(5,Math.ceil([...(j.input??s.text)].length/(j.voice==='轻快晨读'?5:4))),bytes:j.reserve});
    }else notify('家庭空间不足，稿件已保留。');
    s.updated=Date.now();state.usage.push({at:Date.now(),type:j.type,config:j.config,chars:j.chars??s.text.length});delete state.jobs[id];save();
    if(page==='edit'&&routeId===id||page==='create')render();
  },Math.max(0,job.due-Date.now())));
}
function resumeJobs(){Object.keys(state.jobs).forEach(schedule)}
function beginJob(s,type,voice,take){
  if(state.jobs[s.id])return;
  if(cloud)return cloudBegin(s,type,voice,take);
  const config=configsFor(type).find(c=>c.preferred)||configsFor(type)[0];
  const queued=Object.values(state.jobs).filter(j=>j.config===config?.id);
  const today=new Date();today.setHours(0,0,0,0);const month=new Date(today);month.setDate(1);
  const recent=state.usage.filter(x=>x.config===config?.id);
  const chars=type==='voice'?take.input.length:buildText(s).length;
  if(config?.perDay && recent.filter(x=>x.at>=today).length+queued.length>=config.perDay ||
     config?.perStory && chars>config.perStory ||
     config?.perMonth && recent.filter(x=>x.at>=month).reduce((n,x)=>n+x.chars,0)+queued.reduce((n,j)=>n+j.chars,0)+chars>config.perMonth){
    go('edit',s.id);notify('已达到这项服务的用量限制。稿件已保留，可在家庭设置中调整。');return;
  }
  const reserve=type==='voice'?Math.ceil([...take.input].length/4)*8000:0;
  const pending=Object.values(state.jobs).reduce((n,j)=>n+(j.reserve||0),0);
  if(used()+pending+reserve+bytes(take?.input??s.text)+1024>limitBytes){quotaMessage('空间不足，稿件已保留。');return;}
  state.jobs[s.id]={...take,type,voice,reserve,config:config?.id,chars,due:Date.now()+1400};save();schedule(s.id);go('edit',s.id);
}
function quotaMessage(msg){
  dialog('家庭额度',`<p>${html(msg)}</p><p class="hint">故事 ${state.stories.length}/100 · 家人 ${state.people.length}/20 · 空间 ${(used()/1e6).toFixed(1)}/100 MB</p>`,act('dismiss','稍后整理')+submitBtn('整理作品'),()=>{accepted();studioTab='all';go('create')});
}
on('dismiss',closeDialog);
function library(){
  const stories=state.stories.filter(s=>(studioTab==='all'||(studioTab==='published'?s.published&&!s.archived:studioTab==='archive'?s.archived:!s.published&&!s.archived))&&(!libraryQuery||[s.title,s.series,s.idea].join(' ').includes(libraryQuery))&&(libraryChild==='all'||s.published?.kids.includes(libraryChild))).sort((a,b)=>b.updated-a.updated);
  return stories.length?stories.map(s=>`<div class="list-row"><img class="thumb" src="${cover(s.cover)}" alt=""><div class="grow"><h3>${html(readingProgress.get(state.jobs[s.id])?.title||s.title)}</h3><small id="job-label-${html(s.id)}">${state.jobs[s.id]?html(progressLabel(state.jobs[s.id],readingProgress.get(state.jobs[s.id]))):s.writeError?'写作中断':s.archived?'已归档':s.published?'已发布':'草稿'}${s.series?' · '+html(s.series):''}</small></div>${act('edit','打开','secondary',s.id)}</div>`).join(''):empty('这里还没有故事','写下一句话，或者导入已有的故事。');
}
function studio(){
  return `<div class="wrap section-page writing-desk">${coach(2)}${title('写故事','记下一个点子，或把写好的稿子带来。')}<div class="desk-spread"><section class="card manuscript"><div class="row between"><h2>${importMode?'导入故事':'今晚想讲什么？'}</h2>${act('mode',importMode?'从一个想法开始':'导入已有故事','light')}</div>
  <form id="new-story">${importMode?input('title','故事标题（最多 '+bookTitleLimit+' 字）',!cloud&&sessionStorage.getItem('import-title')||'',bookTitleLimit*2)+area('body','粘贴正文',!cloud&&sessionStorage.getItem('import-body')||''):area('idea','故事想法',!cloud&&sessionStorage.getItem('story-idea')||'',3)}
  ${!importMode?'<div class="row">'+['小狐狸第一次露营','一只在雨天送信的蜗牛'].map(t=>act('prompt',t,'light',t)).join('')+'</div>':''}
  ${importMode?'':'<p class="hint">'+(cloud?'可写明目标朗读时长。长故事会分章调用写作模型，按服务商用量计费。':'本地预览使用固定示例。按想法拟书名、写长篇需要云端写作服务。')+'</p>'}
  <div class="actions">${submitBtn(importMode?'保存并审稿':cloud?'写故事':'生成示例稿')}</div></form></section>
  <section class="manuscript-shelf"><div class="head"><h2>我的稿架</h2></div><div class="tabs">${[['all','全部'],['draft','草稿'],['published','已发布'],['archive','已归档']].map(([v,t])=>act('studio-filter',t,'tab '+(studioTab===v?'on':''),v)).join('')}</div>
  <details><summary>查找作品</summary><form id="library-search">${input('query','标题、主题或系列',libraryQuery)}${pick('childfilter','发布给',[['all','全部听众'],...children().map(k=>[k.id,k.name])],libraryChild)}${submitBtn('查找')}</form></details>
  <div class="draft-list">${library()}</div></section></div></div>`;
}
forms.set('library-search',d=>{libraryQuery=d.get('query').trim();libraryChild=d.get('childfilter');render()});
forms.set('new-story',data=>{
  const idea=(data.get(importMode?'title':'idea')||'').trim(),text=(data.get('body')||'').trim();
  if(!idea||(importMode&&!text))throw Error('请先填写'+(importMode?'标题和正文。':'故事想法。'));
  if(importMode){
    checkTitle(idea,bookTitleLimit);
    for(const ch of manuscriptChapters(text))if(ch.name)checkTitle(ch.name,chapterTitleLimit);
  }
  if(state.stories.length>=100){quotaMessage('书架已放满 100 个故事。');return;}
  if(used()+bytes(idea)+bytes(text)+1024>limitBytes){quotaMessage('家庭内容已达到 100 MB。');return;}
  const create=()=>{
    const s=makeStory(idea,text,'',importMode?idea:undefined);state.stories.unshift(s);advanceTour(2,3,s.id);save();
    if(importMode){sessionStorage.removeItem('import-title');sessionStorage.removeItem('import-body');go('edit',s.id);}
    else{sessionStorage.removeItem('story-idea');beginJob(s,'write');}
  };
  if(importMode)create();else withService('write',create);
});
function manuscriptChapters(text){
  const headings=[...text.matchAll(/^(第[ \t]*[0-9零〇一二两三四五六七八九十百千]+[ \t]*章)(?:[ \t　：:、·—-]([^\n]*))?\r?$/gm)];
  if(!headings.length)return [];
  const chapters=headings.map((heading,i)=>{
    const start=heading.index+heading[0].length,end=headings[i+1]?.index??text.length;
    return {title:heading[0].trim(),number:heading[1],name:(heading[2]||'').trim(),headingStart:heading.index,text:text.slice(start,end).trim(),start,end};
  });
  if(text.slice(0,headings[0].index).trim())chapters.unshift({title:'序言',text:text.slice(0,headings[0].index).trim(),start:0,end:headings[0].index});
  return chapters;
}
let editingChapter=null;
function replaceChapter(text,section,body){
  if(!section)return body;
  return text.slice(0,section.start)+(section.start?'\n\n':'')+body+(section.end<text.length?'\n\n':'')+text.slice(section.end);
}
function narrationTake(s){
  const section=editingChapter;
  return section?{chapter:section.index,title:section.title,input:section.text.trim()}:{title:s.title,input:s.text.trim()};
}
function editor(){
  const s=story(routeId);if(!s)return '<div class="wrap">'+empty('找不到这篇作品','回稿架挑另一篇。',act('create','我的稿架'))+'</div>';
  const job=state.jobs[s.id];
  if(job)return jobReader(job);
  const chapters=manuscriptChapters(s.text);
  const index=Math.min(Number(sessionStorage.getItem('chapter-'+s.id))||0,chapters.length-1);
  editingChapter=chapters[index]?{...chapters[index],index}:null;
  const failed=failedVoiceFor(s,editingChapter?.index);
  const contents=chapters.length?`<nav class="chapter-nav" aria-label="章节目录"><h2>章节目录</h2>
    <div class="chapter-list">${chapters.map((ch,i)=>`<button type="button" data-act="select-chapter" data-id="${i}" ${i===index?'aria-current="true"':''}>${html(ch.title)}</button>`).join('')}</div></nav>`:'';
  const recordings=s.recordings.filter(r=>r.chapter===editingChapter?.index);
  const earlier=s.recordings.filter(r=>r.chapter!==editingChapter?.index && !chapters[r.chapter]);
  return `<div class="wrap section-page editing-desk">${state.tourV2?.story===s.id?coach(3)+coach(4):''}${act('create','我的稿架','light')}<div class="head"><div class="row book-heading"><img src="${html(cover(s.cover))}" alt="故事封面"><div><small>书名</small><h1 data-book-title>${html(s.title)}</h1></div>${act('rename-book','改书名','light')}${cloud?act('generate-cover','生成封面','secondary'):''}</div><span class="pill">${s.archived?'已归档':s.published?'已发布 · 可继续改稿':'草稿'}</span></div>${s.coverError?'<p role="status">'+html(s.coverError)+'</p>':''}
  <div class="editor-columns">${contents}<div class="card editor-manuscript"><form id="edit-form">${editingChapter?`<div class="row between"><h2>${html(editingChapter.title)}</h2>${editingChapter.number?act('rename-chapter','改章名','light'):''}</div>`:''}
  ${area('text','正文',editingChapter?.text??s.text,16)}<small class="word-count" data-word-count title="汉字逐字计，英文单词和数字串各计一字">${manuscriptWords(editingChapter?.text??s.text)} 字</small>
  <small id="save-state">${cloud?'草稿自动同步到家庭书架':'草稿自动保存于当前浏览器'}</small><details><summary>封面、系列与版本</summary>${pick('cover','封面主题',s.cover?.startsWith('cover-')?[...covers,[s.cover,'我的图片','flower']]:covers,s.cover)}${cloud?'<label>上传自己的封面<input type="file" accept="image/png,image/jpeg,image/webp" id="cover-upload"></label>':''}${input('series','系列',s.series)}
  <div class="check-list">${s.versions.map((v,i)=>act('restore','恢复「'+html(v.title)+'」 · '+new Date(v.at).toLocaleTimeString(),'secondary',String(i))).join('')||'保存版本后可在这里恢复。'}</div></details>
  <p role="status" ${s.writeError?'':'hidden'}>${html(s.writeError)}</p><div class="actions">${submitBtn('保存版本')}${act('rewrite','改写一段','secondary')}${s.failedWrite&&s.failedWrite.actor===cloudAdult?act('retry-write','继续写作（已完成 '+Number(s.failedWrite.completed)+' 章）','primary'):!s.text?act('regen','生成草稿','secondary'):''}</div></form></div>
  <aside class="card editor-voice"><h2>${editingChapter?'本章配音':'给故事配音'}</h2>
  ${pick('voice','声音',voiceChoices(),state.prefs[state.kid]?.voice)}<div class="actions">${act('short-preview','试听一句')}${act('record',editingChapter?'生成本章朗读':'生成朗读','primary')}</div>
  ${cloud&&failed&&failed.actor===cloudAdult?'<p>上次已保存 '+Number(failed.completed||0)+' 段。</p>'+act('retry-voice','继续生成剩余片段'):''}
  ${recordingRows(s,recordings)}</aside></div>
  ${earlier.length?'<details class="card"><summary>其他已存录音</summary>'+recordingRows(s,earlier)+'</details>':''}
  <details class="card"><summary>作品管理</summary><div class="actions">${act('sequel','写下一集')}${act('export','导出文本')}${act('archive',s.archived?'移出归档':'归档')}${s.published?act('unpublish','撤回发布'):''}${act('delete-story','删除作品','danger')}</div></details></div>`;
}
function recordingRows(s,records){
  return records.map(r=>`<div class="list-row"><div class="grow"><strong>${html(r.title)}</strong><div class="meta">${html(r.voice)} · 约 ${time(r.duration)}${publishedIds(s).includes(r.id)?' · 已发布':''}</div></div>${act('audition','试听','secondary',r.id)}${act('publish','放进书架','primary',r.id)}${r.cloud?'<a class="secondary" download="story.wav" href="/api/audio/'+encodeURIComponent(r.id)+'">下载音频</a>':''}${act('drop-record','删除录音','light',r.id)}</div>`).join('');
}
function failedVoiceFor(s,chapter){
  return chapter===undefined?s.failedVoice:s.failedChapters?.[chapter];
}
function storeForm(){
  const f=$('#edit-form'),s=story(routeId);if(!f||!s)return true;
  const d=new FormData(f),body=d.get('text'),series=d.get('series');
  if(body!==(editingChapter?.text??s.text)&&body.includes('章')&&manuscriptChapters(body).some(ch=>[...(ch.name||'')].length>chapterTitleLimit)){
    $('#save-state').textContent='章名最多 '+chapterTitleLimit+' 个字符，请缩短后保存。';return false;
  }
  const text=editingChapter?.text===body?s.text:replaceChapter(s.text,editingChapter,body);
  if(used()+bytes(text)+bytes(series)-bytes(s.text)-bytes(s.series)>limitBytes){notify('空间不足，新输入仍在编辑框内。');return false;}
  if(editingChapter && text!==s.text){
    editingChapter.end+=text.length-s.text.length;
    editingChapter.text=body;
  }
  Object.assign(s,{text,series,cover:d.get('cover'),updated:Date.now()});save();return true;
}
function snapshot(s,next=s){
  const version={title:s.title,text:s.text,at:Date.now()};
  const delta=bytes(JSON.stringify([next.title,next.text]))-bytes(JSON.stringify([s.title,s.text]));
  if(used()+bytes(JSON.stringify(version))+1+delta>limitBytes)throw Error('空间不足，请先整理旧版本。');
  s.versions.unshift(version);s.title=next.title;s.text=next.text;save();
}
pages.set('create',studio);pages.set('edit',editor);
on('mode',()=>{importMode=!importMode;render()});on('prompt',id=>{const field=$('[name=idea]');field.value=id;field.dispatchEvent(new Event('input',{bubbles:true}));field.focus()});
on('edit',id=>go('edit',id));on('studio-filter',id=>{studioTab=id;render()});
document.addEventListener('input',e=>{
  if(e.target.closest('#new-story')){const key={title:'import-title',body:'import-body',idea:'story-idea'}[e.target.name];if(key&&!cloud)sessionStorage.setItem(key,e.target.value);}
  if(e.target.matches('#edit-form [name=text]'))$('[data-word-count]').textContent=manuscriptWords(e.target.value)+' 字';
  if(e.target.closest('#edit-form')&&storeForm())$('#save-state').textContent=cloud?'正在同步草稿…':'已保存草稿';
});
document.addEventListener('change',e=>{
  if(e.target.closest('#edit-form')&&storeForm()&&e.target.name==='cover')$('.book-heading img').src=cover(e.target.value);
});
function renameTitle(chapter){
  const s=story(routeId),section=chapter?editingChapter:null;
  if(!storeForm() || (chapter&&!section?.number))return;
  const label=chapter?'章名':'书名',limit=chapter?chapterTitleLimit:bookTitleLimit;
  dialog('修改'+label,input('name',label+'（最多 '+limit+' 字）',chapter?section.name:s.title,limit*2),submitBtn('保存'+label),d=>{
    const name=checkTitle(d.get('name'),limit);
    const next=chapter?{title:s.title,text:s.text.slice(0,section.headingStart)+section.number+' '+name+s.text.slice(section.start)}:{title:name,text:s.text};
    if(next.title!==s.title||next.text!==s.text)snapshot(s,next);
    accepted();render();
  });
}
on('rename-book',()=>renameTitle(false));
on('rename-chapter',()=>renameTitle(true));
on('select-chapter',index=>{
  if(index===String(editingChapter?.index)||!storeForm())return;
  const scroll=$('.chapter-list').scrollTop;
  sessionStorage.setItem('chapter-'+routeId,index);
  render();
  $('.chapter-list').scrollTop=scroll;
  const active=$('.chapter-list [aria-current]');
  active.focus({preventScroll:true});
  revealChapter();
});
function revealChapter(){
  const active=$('.chapter-list [aria-current]');
  if(!active)return;
  const list=active.parentElement,box=list.getBoundingClientRect(),item=active.getBoundingClientRect();
  if(item.top<box.top)list.scrollTop+=item.top-box.top;
  else if(item.bottom>box.bottom)list.scrollTop+=item.bottom-box.bottom;
}
forms.set('edit-form',()=>{if(!storeForm())return;const s=story(routeId);if(!s.title.trim()||!s.text.trim())throw Error('请补全标题与正文。');snapshot(s);render();notify('版本已保存。')});
on('restore',index=>confirmAction('恢复此版本？','当前稿件会先保存为一个版本。','恢复',()=>{const s=story(routeId),v=s.versions[Number(index)];snapshot(s,v);render()}));
on('regen',()=>withService('write',()=>beginJob(story(routeId),'write')));
function rewriteParagraph(){
  const s=story(routeId),paras=(editingChapter?.text??s.text).split(/\n+/).filter(Boolean);if(!paras.length){notify('请先写下正文。');return;}
  dialog('改写一段',pick('paragraph','选择段落',paras.map((p,i)=>[String(i),p.slice(0,26)]),'0')+area('instruction','希望怎么改？','让语气更温柔',2),submitBtn(cloud?'使用写作额度生成建议':'预览改写'),async d=>{
    const idx=Number(d.get('paragraph')),wish=d.get('instruction').trim();
    let proposed;
    if(cloud){
      const c=configsFor('write').find(c=>c.preferred)||configsFor('write')[0];
      const r=await dialogJob('正在润色这一段',{kind:'rewrite',listener:state.kid,config:c.managed?c.id:'',provider:c.provider,model:c.model,style:'',input:'修改要求：'+wish+'\n原文：'+paras[idx]});
      if(!r)return;proposed=r.text;
    }else proposed=wish.includes('短')?paras[idx].split(/[，。]/)[0]+'。':'夜色轻轻落下来。'+paras[idx].replace(/[！!]/g,'。');
    dialog('确认改写',area('replacement','改写结果（可编辑）',proposed,4),submitBtn('替换这一段'),v=>{
      const edited=v.get('replacement').trim();if(!edited)throw Error('请输入正文。');const next=paras.map((p,i)=>i===idx?edited:p).join('\n\n');
      for(const ch of manuscriptChapters(edited))if(ch.name)checkTitle(ch.name,chapterTitleLimit);
      snapshot(s,{title:s.title,text:replaceChapter(s.text,editingChapter,next)});accepted();render();
    });
  });
}
on('rewrite',()=>cloud?withService('write',rewriteParagraph):rewriteParagraph());
on('short-preview',()=>{
  if(!storeForm())return;
  const s=story(routeId),take=narrationTake(s),voice=$('[name=voice]').value;
  if(!take.input){notify('先写一句故事。');return;}
  if(cloud)withService('voice',()=>confirmAction('试听开头一句？','服务商将按试听文本计费。','生成试听',()=>cloudPreview({...take,text:take.input,cover:s.cover},voice)));
  else sayPreview(take.input.split(/[。！？]/)[0],voice);
});
on('record',()=>{
  if(!storeForm())return;
  const s=story(routeId),take=narrationTake(s),v=$('[name=voice]').value;
  if(!take.input||!s.title.trim()){notify('请先补全标题和正文。');return;}
  const same=s.recordings.find(r=>r.chapter===take.chapter&&r.text===take.input&&r.voice===v&&(!cloud||r.provider===(configsFor('voice').find(c=>c.preferred)||configsFor('voice')[0])?.provider));
  if(same){notify('已找到相同朗读，可以直接试听或发布。');return;}
  withService('voice',()=>confirmAction('生成「'+take.title+'」的朗读？',manuscriptWords(take.input)+' 字 · '+v+(cloud?'。将发送给所选服务商并按其价格计费。':'。本次使用本地预演。'),'生成朗读',()=>beginJob(s,'voice',v,take)));
});
async function sayPreview(text,style){
  stopPlayback();const token=speechRun,voice=await localMandarinVoice();
  if(token!==speechRun)return;
  if(!voice){notify('设备没有可用的普通话音色，可到首页试听内置录音。');return;}
  const chunks=narrationPhrases(text);let next=0;
  function read(){
    if(token!==speechRun||next>=chunks.length)return;
    const utterance=makeUtterance(chunks[next++],style,voice);
    utterance.onend=read;utterance.onerror=e=>{if(!['interrupted','canceled'].includes(e.error))notify('设备语音暂时不可用。')};
    deviceVoice().speak(utterance);
  }
  read();
}

on('audition',rid=>{const r=story(routeId).recordings.find(x=>x.id===rid);if(r.cloud)return playTake(r,story(routeId).cover);sayPreview(r.text,r.voice);dialog('试听朗读','<p>'+html(r.title)+' · '+html(r.voice)+'</p>',submitBtn('结束试听'),()=>{stopPlayback();accepted()},stopPlayback)});
on('publish',rid=>{
  const s=story(routeId),record=s.recordings.find(r=>r.id===rid);
  const recordingIds=record.chapter===undefined?[rid]:s.recordings.filter(r=>r.id===rid||
    (publishedIds(s).includes(r.id)&&r.chapter!==undefined&&r.chapter!==record.chapter))
    .sort((a,b)=>a.chapter-b.chapter).map(r=>r.id);
  const audience=children().map(k=>`<label><input type="checkbox" name="kids" value="${html(k.id)}" ${(s.published?.kids||[state.kid]).includes(k.id)?'checked':''}>${html(k.name)}</label>`).join('');
  const publishTitle=record.chapter===undefined?s.title:manuscriptChapters(s.text)[record.chapter]?.title||record.title;
  const summary=record.chapter===undefined?'':'<p>发布「'+html(publishTitle)+'」后，所选听众可收听本书已发布的 '+recordingIds.length+' 章。</p>';
  dialog('放进谁的书架？',summary+'<div class="check-list">'+audience+'</div>',submitBtn('确认发布'),d=>{
    const kids=d.getAll('kids');if(!kids.length)throw Error('至少选择一位听众。');
    record.title=publishTitle;
    s.published={rid:recordingIds[0],kids,cover:s.cover,title:s.title};
    if(record.chapter!==undefined)s.published.tracks=recordingIds;
    s.archived=false;save();accepted();
    if(activeTour()&&state.tourV2.step===4&&state.tourV2.story===s.id){
      advanceTour(4,5,s.id);state.kid=kids.includes(state.kid)?state.kid:kids[0];save();go('shelf');
    }else render();
    notify('故事已放进所选孩子的书架。');
  });
});
on('drop-record',id=>{const s=story(routeId);if(publishedIds(s).includes(id)){notify('请先撤回发布，再删除这版朗读。');return;}confirmAction('删除这版朗读？','稿件和其他朗读会保留。','删除',()=>{s.recordings=s.recordings.filter(r=>r.id!==id);save();render()})});
on('archive',()=>{const s=story(routeId);s.archived=!s.archived;save();render()});
on('unpublish',()=>confirmAction('从孩子书架撤回？','家长仍然可以编辑和重新发布。','撤回',()=>{story(routeId).published=null;stopPlayback();save();render()}));
on('delete-story',()=>confirmAction('删除整篇作品？','稿件、所有版本及朗读都会删除。','确认删除',()=>{const id=routeId;state.stories=state.stories.filter(s=>s.id!==id);delete state.jobs[id];if(now?.id===id)stopPlayback();save();go('create')}));
on('sequel',()=>{const s=story(routeId);if(state.stories.length>=100){quotaMessage('书架已满。');return;}const next=makeStory(s.title+' · 下一集','',s.series||s.title);next.cover=s.cover;next.idea='续写《'+s.title+'》：'+s.text.slice(-90);state.stories.unshift(next);save();go('edit',next.id)});
function download(name,content,type){const url=URL.createObjectURL(new Blob([content],{type}));const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
on('export',()=>{const s=story(routeId);download((s.title||'故事')+'.txt',s.title+'\n\n'+s.text,'text/plain;charset=utf-8')});
