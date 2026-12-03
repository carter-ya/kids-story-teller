function voiceChoices(){
  const presets=[['温柔晚安','温柔晚安','moon','语速略慢，句尾轻柔收声。','设备音色'],['轻快晨读','轻快晨读','sun','语速较快，语调明亮。','设备音色']];
  if(!cloud)return presets;
  const configs=configsFor('voice'),provider=(configs.find(c=>c.preferred)||configs[0])?.provider||'openai';
  return cloudVoices[provider]?.map(({id,name,description,category},i)=>[id,name[0].toUpperCase()+name.slice(1),i<2?presets[i][2]:'music',description,category])||presets;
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
  const batch=job.batch?'全书配音 '+(job.batch.total-job.batch.pending.length)+' / '+job.batch.total+' · ':'';
  if(!cloud)return batch+jobLabel(job);
  if(view?.reconnecting)return '正在重新连接，稍后更新进度';
  if(!view)return job.type==='voice'?'正在提交配音任务':job.type==='cover'?'正在提交绘图任务':'正在同步稿件和任务状态…';
  if(job.type==='cover')return view.status==='queued'?'封面正在排队':'正在绘制故事封面';
  if(job.type==='voice')return batch+(view.status==='queued'?'配音排队中':'正在配音'+(view.completed?' · 已完成 '+view.completed+' 段':''));
  if(view.status==='done')return '全文已保存';
  const count=view.chapters?'已保存 '+view.completed+' / '+view.chapters+' 章 · ':'';
  if(view.status==='queued')return count+(view.chapters?'下一章正在排队':'稿件已保存，正在排队');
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
      section.innerHTML='<h2><span></span><span class="draft-stamp">'+studioBadge('草稿')+'</span></h2><div class="reader-prose"></div>';
      pages.append(section);
    }
    const heading=section.firstElementChild,body=section.lastElementChild;
    const titleText=heading.firstElementChild;
    if(titleText.textContent!==chapter.title)titleText.textContent=chapter.title;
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
function coverJobKey(id){return 'cover:'+id}
function storyProgress(s){
  const jobs=[state.jobs[s.id],state.jobs[coverJobKey(s.id)]].filter(Boolean);
  return jobs.map(job=>(job.title||s.title)+' · '+progressLabel(job,readingProgress.get(job))).join(' ／ ');
}
function showJobProgress(id,job,view){
  readingProgress.set(job,view);
  if(page==='create'){
    const row=document.getElementById('job-label-'+id);
    if(row)row.textContent=storyProgress(story(id));
    const title=row?.closest('.list-row')?.querySelector('h3');
    if(title && job.type==='write' && view.title)title.textContent=view.title;
  }
  if(page!=='edit'||routeId!==id)return;
  const status=$('[data-media-progress]');
  if(status){status.textContent=storyProgress(story(id));return;}
  if(job.type!=='write'||!$('#job-reader'))return;
  updateReader(story(id),job,view);
}
function schedule(id){
  if(cloud)return cloudPoll(id);
  if(jobTimers.has(id))return;
  const job=state.jobs[id];if(!job)return;
  jobTimers.set(id,setTimeout(()=>{
    jobTimers.delete(id);const s=story(id),j=state.jobs[id];if(!s||!j)return;
    let recorded=false;
    if(j.type==='write'){
      const text=buildText(s);
      if(used()+bytes(text)<=limitBytes){s.title='小狐狸的羽毛来信';s.text=text;}else notify('家庭空间已满，想法已保留。');
    }else if(used()+j.reserve+bytes(j.input??s.text)+1024<=limitBytes){
      recorded=true;advanceTour(3,4,id);
      s.recordings.unshift({id:uid(),chapter:j.chapter,title:j.title??s.title,text:j.input??s.text,voice:j.voice,duration:Math.max(5,Math.ceil([...(j.input??s.text)].length/(j.voice==='轻快晨读'?5:4))),bytes:j.reserve});
    }else notify('家庭空间不足，稿件已保留。');
    s.updated=Date.now();state.usage.push({at:Date.now(),type:j.type,config:j.config,chars:j.chars??s.text.length});delete state.jobs[id];save();
    if(j.batch){if(recorded)batchNext(s,j.batch);else{s.batchNotice='批量配音已暂停，家庭空间不足。';save();}}
    if(page==='edit'&&routeId===id&&j.type!=='write')refreshMedia(s);else if(page==='edit'&&routeId===id||page==='create')render();
  },Math.max(0,job.due-Date.now())));
}
function resumeJobs(){Object.keys(state.jobs).forEach(schedule)}
function beginJob(s,type,voice,take,service){
  if(state.jobs[type==='cover'?coverJobKey(s.id):s.id])return;
  if(cloud)return cloudBegin(s,type,voice,take,service);
  const config=service||configsFor(type).find(c=>c.preferred)||configsFor(type)[0];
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
  state.jobs[s.id]={...take,type,voice,reserve,config:config?.id,chars,due:Date.now()+1400};save();schedule(s.id);if(type==='write')go('edit',s.id);else refreshMedia(s);
}
function quotaMessage(msg){
  dialog('家庭额度',`<p>${html(msg)}</p><p class="hint">故事 ${storyCount()}/100 · 家人 ${state.people.length}/20 · 空间 ${(used()/1e6).toFixed(1)}/100 MB</p>`,act('dismiss','稍后整理')+submitBtn('整理作品'),()=>{accepted();studioTab='all';go('create')});
}
on('dismiss',closeDialog);
function library(){
  const stories=state.stories.filter(s=>(studioTab==='all'||(studioTab==='published'?s.published&&!s.archived:studioTab==='archive'?s.archived:!s.published&&!s.archived))&&(!libraryQuery||[s.title,s.series,s.idea].join(' ').includes(libraryQuery))&&(libraryChild==='all'||s.published?.kids.includes(libraryChild))).sort((a,b)=>b.updated-a.updated);
  return stories.length?stories.map(s=>`<div class="list-row"><img class="thumb" src="${cover(s.cover)}" alt=""><div class="grow"><h3>${html(readingProgress.get(state.jobs[s.id])?.title||s.title)}</h3><small id="job-label-${html(s.id)}">${html(storyProgress(s))||(s.writeError?'写作中断':s.archived?'已归档':s.published?shelfEdition(s).label:'草稿')}${s.series?' · '+html(s.series):''}</small></div>${act('edit','打开','secondary',s.id)}</div>`).join(''):empty('这里还没有故事','写下一句话，或者导入已有的故事。');
}
function writingModelPicker(field){
  const writers=configsFor('write');
  if(!writers.length)return '';
  const choices=writers.map(c=>[c.id,(c.managed?providerName(c.provider):c.name)+' · '+c.model,'pen',c.endpoint||'']);
  return pick(field,'本次写作模型',choices,(writers.find(c=>c.preferred)||writers[0]).id);
}
function selectedWriter(id){
  const writers=configsFor('write');
  const writer=id?writers.find(c=>c.id===id):writers.find(c=>c.preferred)||writers[0];
  if(!writer)throw Error('所选写作配置已变化，请重新选择模型。');
  return writer;
}
function studio(){
  return `<div class="wrap section-page writing-desk">${coach(2)}${title('写故事','记下一个点子，或把写好的稿子带来。')}<div class="desk-spread"><section class="card manuscript"><div class="row between"><h2>${importMode?'导入故事':'今晚想讲什么？'}</h2>${act('mode',importMode?'从一个想法开始':'导入已有故事','light')}</div>
  <form id="new-story">${importMode?input('title','故事标题（最多 '+bookTitleLimit+' 字）',!cloud&&sessionStorage.getItem('import-title')||'',bookTitleLimit*2)+area('body','粘贴正文',!cloud&&sessionStorage.getItem('import-body')||''):area('idea','故事想法',!cloud&&sessionStorage.getItem('story-idea')||'',3)}
  ${!importMode?'<div class="row">'+['小狐狸第一次露营','一只在雨天送信的蜗牛'].map(t=>act('prompt',t,'light',t)).join('')+'</div>':''}
  ${importMode?'':writingModelPicker('storyWriter')}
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
  if(storyCount()>=100){quotaMessage('书架已放满 100 个故事。');return;}
  if(used()+bytes(idea)+bytes(text)+1024>limitBytes){quotaMessage('家庭内容已达到 100 MB。');return;}
  const create=()=>{
    const writer=importMode?null:selectedWriter(data.get('storyWriter'));
    const s=makeStory(idea,text,'',importMode?idea:undefined);state.stories.unshift(s);advanceTour(2,3,s.id);save();
    if(importMode){sessionStorage.removeItem('import-title');sessionStorage.removeItem('import-body');go('edit',s.id);}
    else{sessionStorage.removeItem('story-idea');beginJob(s,'write','',null,writer);}
  };
  if(importMode)create();else withService('write',create);
});
function manuscriptChapters(text){
  const headings=[...text.matchAll(/^(第[ \t]*[0-9零〇一二两三四五六七八九十百千]+[ \t]*章)(?:[ \t　：:、·—-]([^\n]*))?\r?$/gm)];
  if(!headings.length)return [];
  const counts=new Map();
  const chapters=headings.map((heading,i)=>{
    const start=heading.index+heading[0].length,end=headings[i+1]?.index??text.length;
    const number=heading[1].replace(/\s/g,''),occurrence=counts.get(number)||0;counts.set(number,occurrence+1);
    return {key:number+(occurrence?'#'+occurrence:''),title:heading[0].trim(),number:heading[1],name:(heading[2]||'').trim(),headingStart:heading.index,text:text.slice(start,end).trim(),start,end};
  });
  if(text.slice(0,headings[0].index).trim())chapters.unshift({key:'preface',title:'序言',text:text.slice(0,headings[0].index).trim(),start:0,end:headings[0].index});
  return chapters;
}
let editingChapter=null;
function replaceChapter(text,section,body){
  if(!section)return body;
  const content=!body&&section.blank!==undefined?section.blank:section.prefix+body+section.suffix;
  return text.slice(0,section.start)+content+text.slice(section.end);
}
function narrationTake(s){
  const section=editingChapter;
  return section?{chapter:section.index,title:section.title,input:section.text.trim()}:{title:s.title,input:s.text.trim()};
}
function titlePen(action,label){
  return '<button type="button" class="title-pen" data-act="'+action+'" aria-label="'+label+'" title="'+label+'">'+icon('pen',17)+'</button>';
}
function chapterArt(s,ch){return s.chapterCovers?.[ch?.key]?.id||s.cover}
function setCover(s,key,id,source){
  if(key){
    if(id)(s.chapterCovers??={})[key]={id,source};
    else if(s.chapterCovers)delete s.chapterCovers[key];
    if(s.chapterCoverErrors)delete s.chapterCoverErrors[key];
  }else{s.cover=id;delete s.coverError;}
  s.updated=Date.now();
}
function coverError(s,key,message){
  if(key)(s.chapterCoverErrors??={})[key]=message;else s.coverError=message;
}
on('cover-options',scope=>{
  const s=story(routeId),ch=scope==='chapter'?editingChapter:null;
  if(!storeForm())return;
  const key=ch?.key,job=state.jobs[coverJobKey(s.id)],drawing=job&&job.coverChapter===key;
  const art=key?s.chapterCovers?.[key]?.id:s.cover;
  const choices=[...(ch?[['','沿用书封 · 无需生成','flower']]:[]),...covers];
  if(art?.startsWith('cover-'))choices.push([art,'当前图片','flower']);
  const label=ch?'章节封面':'书的封面';
  const controls=pick('art','封面来源',choices,art||'')+
    (cloud?'<div class="cover-tools">'+(!job?act('generate-cover',ch?'生成独立章封':'生成书封','secondary',scope):'')+
    '<label class="upload-label">上传图片<input type="file" id="cover-upload" accept="image/png,image/jpeg,image/webp" data-chapter="'+html(key||'')+'"></label></div>':'');
  dialog(label,'<div class="art-preview"><img src="'+html(cover(art||s.cover))+'" alt="'+label+'预览"><strong>'+html(ch?.title||s.title)+'</strong></div>'+
    (drawing?'<p role="status">正在绘制这张封面。</p>':controls),submitBtn(drawing?'完成':'使用所选封面'),d=>{
    if(!drawing){const next=d.get('art');if(next!==(art||'')){setCover(s,key,next,'theme');save();refreshMedia(s);}}
    accepted();
  });
  const field=$('#dialog [name=art]');
  if(field)field.addEventListener('change',()=>{$('#dialog .art-preview img').src=cover(field.value||s.cover);});
});
// Compare the draft with the title, art and text actually available on the child's shelf.
function shelfEdition(s,chapters=manuscriptChapters(s.text)){
  const byChapter=new Map(),bookChanges=[],unmatched=[];
  if(!s.published||s.archived)return {byChapter,bookChanges,unmatched,pending:0,label:s.archived?'已归档':'草稿'};
  const ids=new Set(publishedIds(s));
  const live=s.recordings.filter(r=>ids.has(r.id));
  if(s.title!==(s.published.title||live[0]?.title||s.title))bookChanges.push('书名');
  if(cover(s.cover)!==cover(s.published.cover))bookChanges.push('书封');
  let pending=0;
  for(const r of live){
    const ch=chapters[r.chapter];
    if(!ch&&(chapters.length||r.chapter!==undefined)){
      unmatched.push(r);continue;
    }
    const text=(ch?ch.text:s.text).trim(),changes=[];
    if(ch&&ch.title!==r.title)changes.push('章名');
    if(ch&&(s.chapterCovers?.[ch.key]?.id||null)!==(r.cover||null))changes.push('章封');
    if(text!==r.text)changes.push('正文');
    const ready=text===r.text?r:s.recordings.find(t=>t.chapter===r.chapter&&t.text===text);
    byChapter.set(r.chapter,{changes,ready});
    if(changes.length)pending++;
  }
  return {byChapter,bookChanges,unmatched,pending,label:pending||bookChanges.length||unmatched.length?'待更新上架':'已上架'};
}
function bookShelfStatus(edition){
  const parts=[studioBadge(edition.label,'book-state')];
  if(edition.bookChanges.length)parts.push('<span>'+edition.bookChanges.join('、')+'已更改</span>'+act('update-book-shelf','更新书架信息','light'));
  if(edition.pending)parts.push('<span>'+edition.pending+' '+(edition.byChapter.has(undefined)?'篇':'章')+'待更新上架</span>');
  if(edition.unmatched.length)parts.push('<span>章节结构已更改，书架上仍有 '+edition.unmatched.length+' 段旧录音。</span>'+act('publish-all','检查上架章节','light'));
  return parts.join('');
}
function chapterShelfNotice(edition,index){
  const info=edition.byChapter.get(index);
  if(!info?.changes.length)return '';
  const text=info.changes.join('、')+'已更改，孩子书架仍是上一版。';
  return '<p>'+text+'</p>'+(info.ready?act('publish','更新上架','primary',info.ready.id):'<small>请先按当前正文生成朗读，再更新上架。</small>');
}
function refreshShelfStatus(s,selectedOnly=false){
  const chapters=manuscriptChapters(s.text);
  const edition=shelfEdition(s,chapters);
  $('[data-book-shelf-status]').innerHTML=bookShelfStatus(edition);
  $('[data-chapter-shelf-notice]').innerHTML=chapterShelfNotice(edition,editingChapter?.index);
  const badges=selectedOnly?'.chapter-list [aria-current] [data-chapter-badges]':'[data-chapter-badges]';
  document.querySelectorAll(badges).forEach(node=>{
    const i=Number(node.dataset.chapterBadges);
    if(chapters[i])node.innerHTML=chapterBadges(s,chapters[i],i,edition);
  });
}
function chapterBadges(s,ch,index,edition){
  const art=s.chapterCovers?.[ch.key];
  const current=s.recordings.some(r=>r.chapter===index&&r.text===ch.text.trim());
  const labels={generated:'已生成章封',uploaded:'已上传章封',theme:'自选章封'};
  return (art?studioBadge(labels[art.source]||'独立章封'):'')+
    (current?studioBadge('已有配音'):'')+
    (edition.byChapter.has(index)?studioBadge('已上架'):'');
}
on('badge-legend',()=>{
  const groups=[
    ['封面',['已生成章封','已上传章封','自选章封','独立章封']],
    ['配音',['已有配音']],
    ['书架',['已上架','待更新上架','草稿','已归档']],
    ['声音分类',['男声','女声','中性声','童声·男','童声·女','设备音色']]
  ];
  const rows=groups.map(([group,labels])=>'<h3>'+group+'</h3><ul>'+labels.map(label=>'<li><span aria-hidden="true">'+studioBadge(label)+'</span>'+label+'</li>').join('')+'</ul>').join('');
  dialog('状态图例','<div class="badge-legend">'+rows+'</div>',submitBtn('完成'),accepted);
});
function matchingTake(s,take,voice,selectedProvider){
  const configs=configsFor('voice'),provider=selectedProvider||(configs.find(c=>c.preferred)||configs[0])?.provider;
  return s.recordings.find(r=>r.chapter===take.chapter&&r.text===take.input&&r.voice===voice&&(!cloud||r.provider===provider));
}
function updateRecordButton(s){
  const b=$('[data-act=record]');if(!b)return;
  const take=narrationTake(s),v=$('.editor-voice [name=voice]').value,job=state.jobs[s.id];
  const same=matchingTake(s,take,v);
  for(const audition of document.querySelectorAll('.editor-voice [data-act=audition]'))audition.hidden=audition.dataset.id===same?.id;
  const connected=configsFor('voice').length>0;
  b.disabled=(!same&&(!!job||(cloud&&take.input.length>4000)))||!take.input;
  const info=$('[data-record-info]');
  info.textContent=same?'已有相同正文和音色的录音，可直接试听。':cloud&&take.input.length>4000?'配音每次最多 4000 个字符，请缩短本章正文。':cloud&&connected?manuscriptWords(take.input)+' 字 · 点击生成后按配音服务用量计费。':cloud?'首次使用需连接配音服务。':'本地设备朗读预演。';
  b.textContent=same?'试听已有朗读':job?.type==='voice'&&job.chapter===take.chapter?'正在生成朗读…':!connected?'连接配音服务':editingChapter?'生成本章朗读':'生成朗读';
}
function batchFailure(title,reason){return '批量配音在「'+title+'」暂停：'+reason;}
function mediaPanel(s,selected){
  const ch=editingChapter,job=state.jobs[s.id],failed=failedVoiceFor(s,ch?.index);
  const error=ch?s.chapterCoverErrors?.[ch.key]:null;
  const progress=storyProgress(s)||s.batchNotice||'';
  const showError=failed&&progress!==batchFailure(failed.title,failed.error);
  return '<h2>'+(ch?'本章配音':'故事配音')+'</h2>'+pick('voice','声音',voiceChoices(),selected||sessionStorage.getItem('voice-'+s.id)||state.prefs[state.kid]?.voice)+
    '<div class="actions">'+act('short-preview','试听一句')+act('record',ch?'生成本章朗读':'生成朗读','primary')+'</div>'+
    '<small data-record-info></small><p class="media-progress" data-media-progress role="status">'+html(progress)+'</p>'+
    (showError?'<p>'+html(failed.error||'上次朗读生成中断。')+'</p>':'')+
    (cloud&&failed&&failed.retryable!==false&&failed.actor===cloudAdult&&!job?act('retry-voice','继续生成剩余片段'):'')+
    recordingRows(s,s.recordings.filter(r=>r.chapter===ch?.index))+
    (ch?'<div class="chapter-art"><button type="button" class="chapter-thumbnail" data-act="cover-options" data-id="chapter" aria-label="查看或更换章封"><img src="'+html(cover(chapterArt(s,ch)))+'" alt="本章封面"></button><div><h3>章节封面</h3>'+act('cover-options','更换封面','light','chapter')+'</div></div>':'')+
    (error?'<p role="status">'+html(error)+'</p>':'');
}
function refreshMedia(s,voice){
  if(page!=='edit'||routeId!==s.id||!$('.editor-voice'))return;
  hideCoverPreview();
  const selected=voice||$('.editor-voice [name=voice]')?.value;
  $('.editor-voice').innerHTML=mediaPanel(s,selected);
  $('.book-heading img').src=cover(s.cover);
  const error=$('[data-book-cover-error]');error.textContent=s.coverError||'';error.hidden=!s.coverError;
  refreshShelfStatus(s);
  $('[data-studio-guide]').innerHTML=state.tourV2?.story===s.id?coach(3)+coach(4):'';
  updateRecordButton(s);
}
function editor(){
  const s=story(routeId);if(!s)return '<div class="wrap">'+empty('找不到这篇作品','回稿架挑另一篇。',act('create','我的稿架'))+'</div>';
  const job=state.jobs[s.id];
  if(job?.type==='write')return jobReader(job);
  const chapters=manuscriptChapters(s.text);
  const edition=shelfEdition(s,chapters);
  const index=Math.min(Number(sessionStorage.getItem('chapter-'+s.id))||0,chapters.length-1);
  editingChapter=chapters[index]?{...chapters[index],index}:null;
  if(editingChapter){
    const section=editingChapter,raw=s.text.slice(section.start,section.end);
    if(!section.text)section.blank=raw;
    section.prefix=raw.match(/^\s*/)[0]||(section.start?'\n':'');
    section.suffix=section.text?raw.match(/\s*$/)[0]:section.end<s.text.length?'\n':'';
  }
  const contents=chapters.length?`<nav class="chapter-nav" aria-label="章节目录"><div class="chapter-nav-title"><h2>章节目录</h2><button type="button" data-act="badge-legend" aria-label="查看状态图例" title="查看状态图例">${icon('help',16)}</button></div>
    <div class="chapter-list">${chapters.map((ch,i)=>`<button type="button" data-act="select-chapter" data-id="${i}" ${i===index?'aria-current="true"':''}><span class="chapter-name">${html(ch.title)}</span><span class="chapter-badges" data-chapter-badges="${i}">${chapterBadges(s,ch,i,edition)}</span></button>`).join('')}</div></nav>`:'';
  const earlier=s.recordings.filter(r=>r.chapter!==editingChapter?.index && !chapters[r.chapter]);
  return `<div class="wrap section-page editing-desk"><div data-studio-guide>${state.tourV2?.story===s.id?coach(3)+coach(4):''}</div>${act('create','我的稿架','light')}
  <header class="book-heading"><button type="button" class="book-art" data-act="cover-options" data-id="book" title="更换书封" aria-label="更换书封"><img src="${html(cover(s.cover))}" alt="故事封面"></button><div class="book-identity"><div class="book-shelf-status" data-book-shelf-status>${bookShelfStatus(edition)}</div><div class="title-line"><h1 data-book-title>${html(s.title)}</h1>${titlePen('rename-book','修改书名')}</div></div>
  <details class="work-menu"><summary>作品管理</summary><div>${act('record-all','一键全部配音')}${act('publish-all','一键上架')}${cloud&&s.published&&!s.archived?act('share-plaza','广场分享','secondary',s.id):''}${act('sequel','写下一集')}${act('export','导出文本')}${act('archive',s.archived?'移出归档':'归档')}${s.published?act('unpublish','撤回发布'):''}${act('delete-story','删除作品','danger')}</div></details></header>
  <p role="status" data-book-cover-error ${s.coverError?'':'hidden'}>${html(s.coverError||'')}</p>
  <div class="editor-columns">${contents}<div class="card editor-manuscript"><form id="edit-form">${editingChapter?`<div class="title-line"><h2>${html(editingChapter.title)}</h2>${editingChapter.number?titlePen('rename-chapter','修改章名'):''}</div>`:''}
  <div class="shelf-notice" data-chapter-shelf-notice aria-live="polite">${chapterShelfNotice(edition,editingChapter?.index)}</div>
  ${area('text','正文',editingChapter?.text??s.text,16)}<small class="word-count" data-word-count title="汉字逐字计，英文单词和数字串各计一字">${manuscriptWords(editingChapter?.text??s.text)} 字</small>
  <small id="save-state">${cloud?'草稿自动同步到家庭书架':'草稿自动保存于当前浏览器'}</small><details><summary>系列与版本</summary>${input('series','系列',s.series)}
  <div class="check-list">${s.versions.map((v,i)=>act('restore','恢复「'+html(v.title)+'」 · '+new Date(v.at).toLocaleTimeString(),'secondary',String(i))).join('')||'保存版本后可在这里恢复。'}</div></details>
  <p role="status" ${s.writeError?'':'hidden'}>${html(s.writeError)}</p><div class="actions"><button type="submit" class="primary" ${canSaveVersion(s)?'':'disabled'}>保存版本</button>${act('rewrite','改写一段','secondary')}${s.failedWrite&&s.failedWrite.actor===cloudAdult?act('retry-write',s.failedWrite.completed?'继续写作（已完成 '+Number(s.failedWrite.completed)+' 章）':'用原模型重试','primary'):''}${!s.text?act('regen','生成草稿','secondary'):''}</div></form></div>
  <aside class="card editor-voice">${mediaPanel(s)}</aside></div>
  ${earlier.length?'<details class="card"><summary>其他已存录音</summary>'+recordingRows(s,earlier)+'</details>':''}</div>`;
}
document.addEventListener('click',e=>{
  const menu=$('.work-menu[open]');
  if(menu&&(!menu.contains(e.target)||e.target.closest('[data-act]')))menu.open=false;
});
document.addEventListener('keydown',e=>{
  const menu=$('.work-menu[open]');
  if(e.key==='Escape'&&menu){menu.open=false;menu.querySelector('summary').focus();}
});
function recordingRows(s,records){
  const ids=new Set(publishedIds(s));
  const liveChapters=new Set(s.recordings.filter(r=>ids.has(r.id)).map(r=>r.chapter));
  return records.map(r=>{
    const published=ids.has(r.id);
    const label=published?'上架设置':liveChapters.has(r.chapter)?'换用此录音':'放进书架';
    return `<div class="list-row"><div class="grow"><strong>${html(r.title)}</strong><div class="meta">${html(r.voice)} · 约 ${time(r.duration)}${published?' · 已发布':''}</div></div>${act('audition','试听','secondary',r.id)}${act('publish',label,'primary',r.id)}${r.cloud?'<a class="secondary" download="story.wav" href="/api/audio/'+encodeURIComponent(r.id)+'">下载音频</a>':''}${act('drop-record','删除录音','light',r.id)}</div>`;
  }).join('');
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
  if(text===s.text&&series===s.series)return true;
  // Keep the unedited manuscript as the comparison point until its first explicit version.
  const base=text!==s.text&&!s.versions.length&&!s.versionBase?{title:s.title,text:s.text}:null;
  if(used()+bytes(text)+bytes(series)-bytes(s.text)-bytes(s.series)+(base?bytes(JSON.stringify(base))+16:0)>limitBytes){
    notify('空间不足，新输入仍在编辑框内。');return false;
  }
  if(base)s.versionBase=base;
  if(editingChapter && text!==s.text){
    editingChapter.end+=text.length-s.text.length;
    editingChapter.text=body;
  }
  if(text!==s.text)delete s.batchNotice;
  Object.assign(s,{text,series,updated:Date.now()});
  if(s.versionBase&&sameManuscript(s,s.versionBase))delete s.versionBase;
  save();return true;
}
function sameManuscript(a,b){return a.title===b.title&&a.text===b.text}
function canSaveVersion(s){
  if(!s.title.trim()||!s.text.trim())return false;
  if(s.versions.length)return !s.versions.some(v=>sameManuscript(s,v));
  return !!s.versionBase&&!sameManuscript(s,s.versionBase);
}
function snapshot(s,next=s){
  if(next!==s&&sameManuscript(s,next))return;
  const version=s.versions.some(v=>sameManuscript(s,v))?null:{title:s.title,text:s.text,at:Date.now()};
  const delta=bytes(JSON.stringify([next.title,next.text]))-bytes(JSON.stringify([s.title,s.text]));
  const added=(version?bytes(JSON.stringify(version))+1:0)-(s.versionBase?bytes(JSON.stringify(s.versionBase)):0);
  if(used()+added+delta>limitBytes)throw Error('空间不足，请先整理旧版本。');
  if(version)s.versions.unshift(version);
  delete s.versionBase;
  s.title=next.title;s.text=next.text;s.updated=Date.now();save();
}
pages.set('create',studio);pages.set('edit',editor);
on('mode',()=>{importMode=!importMode;render()});on('prompt',id=>{const field=$('[name=idea]');field.value=id;field.dispatchEvent(new Event('input',{bubbles:true}));field.focus()});
on('edit',id=>go('edit',id));on('studio-filter',id=>{studioTab=id;render()});
document.addEventListener('input',e=>{
  if(e.target.closest('#new-story')){const key={title:'import-title',body:'import-body',idea:'story-idea'}[e.target.name];if(key&&!cloud)sessionStorage.setItem(key,e.target.value);}
  if(e.target.matches('#edit-form [name=text]'))$('[data-word-count]').textContent=manuscriptWords(e.target.value)+' 字';
  if(e.target.closest('#edit-form')){
    const stored=storeForm();
    $('#edit-form [type=submit]').disabled=!stored||!canSaveVersion(story(routeId));
    if(!stored)return;
    $('#save-state').textContent=cloud?'正在同步草稿…':'已保存草稿';
    const s=story(routeId);updateRecordButton(s);
    refreshShelfStatus(s,true);
  }
});
document.addEventListener('change',e=>{
  if(e.target.closest('#edit-form'))storeForm();
  if(e.target.matches('.editor-voice [name=voice]')){sessionStorage.setItem('voice-'+routeId,e.target.value);updateRecordButton(story(routeId));}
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
forms.set('edit-form',()=>{if(!storeForm())return;const s=story(routeId);if(!canSaveVersion(s))return;snapshot(s);render();notify('版本已保存。')});
on('restore',index=>confirmAction('恢复此版本？','当前稿件会先保存为一个版本。','恢复',()=>{const s=story(routeId),v=s.versions[Number(index)];snapshot(s,v);render()}));
on('regen',()=>withService('write',()=>{
  const s=story(routeId);
  if(configsFor('write').length===1)return beginJob(s,'write','',null,selectedWriter());
  dialog('生成草稿',writingModelPicker('draftWriter'),submitBtn('生成草稿'),d=>{
    const writer=selectedWriter(d.get('draftWriter'));accepted();beginJob(s,'write','',null,writer);
  });
}));
function rewriteParagraph(){
  const s=story(routeId),paras=(editingChapter?.text??s.text).split(/\n+/).filter(Boolean);if(!paras.length){notify('请先写下正文。');return;}
  dialog('改写一段',(cloud?writingModelPicker('rewriteWriter'):'')+pick('paragraph','选择段落',paras.map((p,i)=>[String(i),p.slice(0,26)]),'0')+area('instruction','希望怎么改？','让语气更温柔',2),submitBtn(cloud?'使用写作额度生成建议':'预览改写'),async d=>{
    const idx=Number(d.get('paragraph')),wish=d.get('instruction').trim();
    let proposed;
    if(cloud){
      const c=selectedWriter(d.get('rewriteWriter'));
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
  if(cloud)withService('voice',()=>confirmAction('试听开头一句？','服务商将按试听文本计费。','生成试听',()=>cloudPreview({...take,text:take.input,cover:chapterArt(s,editingChapter)},voice)));
  else sayPreview(take.input.split(/[。！？]/)[0],voice);
});
on('record',()=>{
  if(!storeForm())return;
  const s=story(routeId),take=narrationTake(s),v=$('[name=voice]').value;
  if(!take.input||!s.title.trim()){notify('请先补全标题和正文。');return;}
  const same=matchingTake(s,take,v);
  if(same)return actions.get('audition')(same.id);
  if(state.jobs[s.id])return;
  if(!configsFor('voice').length){configDialog('voice',null,()=>{refreshMedia(s);$('[data-act=record]')?.focus();});return;}
  beginJob(s,'voice',v,take);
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

on('audition',rid=>{const r=story(routeId).recordings.find(x=>x.id===rid);if(r.cloud)return playTake(r,chapterArt(story(routeId),editingChapter));sayPreview(r.text,r.voice);dialog('试听朗读','<p>'+html(r.title)+' · '+html(r.voice)+'</p>',submitBtn('结束试听'),()=>{stopPlayback();accepted()},stopPlayback)});
function bookTakes(s){
  const chapters=manuscriptChapters(s.text);
  return chapters.length?chapters.map((ch,chapter)=>({chapter,key:ch.key,title:ch.title,input:ch.text.trim()})):[{title:s.title,input:s.text.trim()}];
}
function batchNext(s,batch){
  if(state.jobs[s.id])return;
  const config=configsFor('voice').find(c=>c.id===batch.config);
  const current=bookTakes(s);
  while(batch.pending.length){
    const take=batch.pending.shift(),now=current[take.chapter??0];
    if(!config||config.provider!==batch.provider||config.model!==batch.model||config.endpoint!==batch.endpoint||!now||now.key!==take.key||now.input!==take.input){
      s.batchNotice='批量配音已暂停，稿件或服务已更改。可重新选择「一键全部配音」。';break;
    }
    if(matchingTake(s,take,batch.voice,config.provider))continue;
    s.batchNotice='';
    const failed=failedVoiceFor(s,take.chapter);
    if(cloud&&failed&&failed.retryable!==false&&failed.actor===cloudAdult&&failed.input===take.input&&failed.voice===batch.voice&&
      failed.config===config.id&&failed.provider===config.provider&&failed.model===config.model&&failed.endpoint===config.endpoint){
      state.jobs[s.id]={...failed,title:now.title,batch,attempt:uid()+uid()};
      save();refreshMedia(s);cloudPoll(s.id);return;
    }
    beginJob(s,'voice',batch.voice,{...take,title:now.title,batch},config);
    if(!state.jobs[s.id])s.batchNotice='批量配音已暂停，请检查剩余空间及服务用量后继续。';
    save();return;
  }
  if(!s.batchNotice)s.batchNotice=current.every(t=>matchingTake(s,t,batch.voice,batch.provider))?'全书配音已完成。':'部分章节已修改，可重新选择「一键全部配音」补齐录音。';
  save();refreshMedia(s);
}
on('record-all',()=>{
  const s=story(routeId);if(!storeForm())return;
  const active=state.jobs[s.id];
  if(cloud&&active?.batch&&active.actor!==cloudAdult){
    confirmAction('接收另一位家长的本章结果？','如果本章已结束，将保存结果并结束这批任务。其余章节可由你重新确认配音。','接收本章结果',()=>cloudPoll(s.id,true));return;
  }
  if(active){notify('请等待本书当前任务完成。');return;}
  withService('voice',()=>{
    const config=configsFor('voice').find(c=>c.preferred)||configsFor('voice')[0];
    const choices=voiceChoices(),chosen=$('.editor-voice [name=voice]')?.value;
    const takes=bookTakes(s);
    const pending=voice=>takes.filter(t=>!matchingTake(s,t,voice,config.provider));
    dialog('全书配音',pick('batchVoice','全书朗读声音',choices,chosen)+'<p data-batch-estimate></p>',submitBtn('开始全部配音'),d=>{
      const voice=d.get('batchVoice'),list=pending(voice);
      const invalid=list.find(t=>!t.input||(cloud&&t.input.length>4000));
      if(invalid)throw Error('请先调整「'+invalid.title+'」的正文，每章需有内容，云端配音每章最多 4000 字符。');
      accepted();sessionStorage.setItem('voice-'+s.id,voice);refreshMedia(s,voice);
      if(!list.length){notify('所有章节已有该声音的最新录音。');return;}
      s.batchNotice='';
      batchNext(s,{id:uid()+uid(),config:config.id,provider:config.provider,model:config.model,endpoint:config.endpoint,voice,total:list.length,pending:list});
    });
    const field=$('#dialog [name=batchVoice]');
    const estimate=()=>{
      const list=pending(field.value);
      $('[data-batch-estimate]').textContent='共 '+takes.length+' 章，复用 '+(takes.length-list.length)+' 章，待配音 '+list.length+' 章（'+list.reduce((n,t)=>n+manuscriptWords(t.input),0)+' 字）。'+(cloud?'待生成部分按服务商用量计费。':'使用本地设备预演。');
    };
    field.addEventListener('change',estimate);estimate();
  });
});
function audienceChoices(s){
  return children().map(k=>`<label><input type="checkbox" name="kids" value="${html(k.id)}" ${(s.published?.kids||[state.kid]).includes(k.id)?'checked':''}>${html(k.name)}</label>`).join('');
}
function publishSelection(s,records,tracks,kids){
  if(!kids.length)throw Error('至少选择一位听众。');
  const chapters=manuscriptChapters(s.text);
  for(const r of records){
    const ch=chapters[r.chapter];
    if(ch){r.title=ch.title;r.cover=s.chapterCovers?.[ch.key]?.id;}
    else if(r.chapter===undefined)r.title=s.title;
  }
  s.published={rid:tracks[0],kids,cover:s.cover,title:s.title};
  if(records[0].chapter!==undefined)s.published.tracks=tracks;
  s.archived=false;save();accepted();
  if(activeTour()&&state.tourV2.step===4&&state.tourV2.story===s.id){
    advanceTour(4,5,s.id);state.kid=kids.includes(state.kid)?state.kid:kids[0];save();go('shelf');
  }else render();
  notify('故事已放进所选孩子的书架。');
}
on('update-book-shelf',()=>{
  const s=story(routeId);
  confirmAction('更新书架信息？','将当前书名和书封同步给已选听众。沿用书封的已上架章节也会显示这张书封。','确认更新',()=>{
    s.published.title=s.title;s.published.cover=s.cover;save();render();notify('书架信息已更新。');
  });
});
on('publish-all',()=>{
  const s=story(routeId);if(!storeForm())return;
  const takes=bookTakes(s),ready=[],tracks=[],missing=[];
  const voice=$('.editor-voice [name=voice]').value,live=publishedIds(s);
  for(const t of takes){
    const record=matchingTake(s,t,voice)||s.recordings.find(r=>r.chapter===t.chapter&&r.text===t.input);
    if(record){ready.push(record);tracks.push(record.id);}
    else{
      missing.push(t.title);
      const previous=s.recordings.find(r=>r.chapter===t.chapter&&live.includes(r.id));
      if(previous)tracks.push(previous.id);
    }
  }
  if(!ready.length){notify('还没有与当前正文一致的录音，请先配音。');return;}
  const removed=s.recordings.filter(r=>live.includes(r.id)&&!takes.some(t=>t.chapter===r.chapter));
  const info='<p>本次上架 '+ready.length+' 章，共 '+tracks.length+' 章可播放。</p>'+
    (removed.length?'<p>确认后，将从书架撤下旧稿录音：'+removed.map(r=>html(r.title)).join('、')+'。</p>':'')+
    (missing.length?'<details><summary>'+missing.length+' 章缺少最新配音</summary><p>'+missing.map(html).join('、')+'。已上架的章节沿用原录音。</p></details>':'');
  dialog('一键上架',info+'<div class="check-list">'+audienceChoices(s)+'</div>',submitBtn('确认上架'),d=>publishSelection(s,ready,tracks,d.getAll('kids')));
});
on('publish',rid=>{
  const s=story(routeId),record=s.recordings.find(r=>r.id===rid);
  const recordingIds=record.chapter===undefined?[rid]:s.recordings.filter(r=>r.id===rid||
    (publishedIds(s).includes(r.id)&&r.chapter!==undefined&&r.chapter!==record.chapter))
    .sort((a,b)=>a.chapter-b.chapter).map(r=>r.id);
  const publishTitle=record.chapter===undefined?s.title:manuscriptChapters(s.text)[record.chapter]?.title||record.title;
  const summary=record.chapter===undefined?'':'<p>发布「'+html(publishTitle)+'」后，所选听众可收听本书已发布的 '+recordingIds.length+' 章。</p>';
  dialog('放进谁的书架？',summary+'<div class="check-list">'+audienceChoices(s)+'</div>',submitBtn('确认发布'),d=>publishSelection(s,[record],recordingIds,d.getAll('kids')));
});
on('drop-record',id=>{const s=story(routeId);if(publishedIds(s).includes(id)){notify('请先撤回发布，再删除这版朗读。');return;}confirmAction('删除这版朗读？','稿件和其他朗读会保留。','删除',()=>{s.recordings=s.recordings.filter(r=>r.id!==id);save();render()})});
on('archive',()=>{const s=story(routeId);s.archived=!s.archived;save();render()});
on('unpublish',()=>confirmAction('从孩子书架撤回？','家长仍然可以编辑和重新发布。','撤回',()=>{story(routeId).published=null;stopPlayback();save();render()}));
on('delete-story',()=>confirmAction('删除整篇作品？','稿件、所有版本及朗读都会删除。','确认删除',()=>{const id=routeId;state.stories=state.stories.filter(s=>s.id!==id);delete state.jobs[id];delete state.jobs[coverJobKey(id)];if(now?.id===id)stopPlayback();save();go('create')}));
on('sequel',()=>{const s=story(routeId);if(storyCount()>=100){quotaMessage('书架已满。');return;}const next=makeStory(s.title+' · 下一集','',s.series||s.title);next.cover=s.cover;next.idea='续写《'+s.title+'》：'+s.text.slice(-90);state.stories.unshift(next);save();go('edit',next.id)});
function download(name,content,type){const url=URL.createObjectURL(new Blob([content],{type}));const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
on('export',()=>{const s=story(routeId);download((s.title||'故事')+'.txt',s.title+'\n\n'+s.text,'text/plain;charset=utf-8')});
