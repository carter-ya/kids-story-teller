// Media URLs are built from edition identifiers, never from another family's URLs.
function plazaCover(id,art){
  return /^cover-[a-f0-9-]{36}$/.test(art)?'/api/plaza/'+encodeURIComponent(id)+'/cover/'+art.slice(6):cover(art);
}
function plazaBook(book){
  const tracks=book.tracks.map(t=>({recording:t.id,chapterTitle:t.title,text:t.text,duration:t.duration,timing:t.timing,
    cover:plazaCover(book.id,t.cover),audio:'/api/plaza/'+encodeURIComponent(book.id)+'/audio/'+encodeURIComponent(t.id)}));
  return shelfBook(book.id,book.title,'故事广场',plazaCover(book.id,book.cover),tracks);
}

on('share-plaza',async id=>{
  if(!storeForm())return;
  const epoch=cloudEpoch;
  await flushCloud();
  const shared=await api('plaza?story='+encodeURIComponent(id));
  if(epoch!==cloudEpoch||page!=='edit'||routeId!==id)return;
  if(shared.id){
    confirmAction('从故事广场撤回？','其他家庭将无法再从广场和书架收听这部故事。','撤回分享',async()=>{
      await api('plaza/'+shared.id,'DELETE');notify('已撤回广场分享。');
    });
  }else{
    const revision=cloudRevision;
    confirmAction('分享到故事广场？','其他家庭的家长可以试听已上架版本，并把它加入孩子的书架。分享包含书名、封面和已上架章节的正文与录音。','确认分享',async()=>{
      await api('plaza','POST',{story:id,revision});notify('已分享到故事广场。');
    });
  }
});

pages.set('plaza',()=>'<div class="wrap section-page plaza">'+act('back-shelf',icon('chevron-left',18)+' 我的书架','room-back')+
  title('故事广场','试听其他家庭分享的故事，为孩子挑一本。')+'<div data-plaza-list aria-busy="true">正在打开广场…</div></div>');
on('open-plaza',()=>gate(()=>go('plaza')));
async function loadPlaza(before){
  const host=$('[data-plaza-list]');if(!host)return;
  const more=host.querySelector('[data-act=more-plaza]');if(more)more.disabled=true;
  try{
    const result=await api('plaza'+(before?'?before='+encodeURIComponent(before):''));
    if(!host.isConnected)return;
    if(!before)host.innerHTML='<div class="grid"></div>';
    more?.remove();
    const grid=host.querySelector('.grid');
    for(const b of result.stories){
      const saved=state.plazaShelf?.some(s=>s.id===b.id);
      grid.insertAdjacentHTML('beforeend','<article class="book"><button class="cover" data-act="view-plaza" data-id="'+html(b.id)+'" aria-label="试听'+html(b.title)+'"><img alt="" src="'+plazaCover(b.id,b.cover)+'"><span class="listen-dot">'+icon('play',18)+'</span></button>'+
        '<div class="book-info"><div><button class="book-title titleface" data-act="view-plaza" data-id="'+html(b.id)+'">'+html(b.title)+'</button><p class="meta">'+b.chapters+' 段朗读'+(b.mine?' · 本家庭分享':saved?' · 已加入书架':'')+'</p></div></div></article>');
    }
    if(!grid.children.length)host.innerHTML=empty('广场还没有故事','家长可以在已上架作品的「作品管理」中分享故事。');
    if(result.next)host.insertAdjacentHTML('beforeend',act('more-plaza','查看更多','secondary',String(result.next)));
  }catch(e){
    if(!host.isConnected)return;
    if(more){more.disabled=false;notify(e.message);}
    else host.innerHTML='<p>'+html(e.message)+'</p>'+act('more-plaza','重新加载');
  }finally{host.removeAttribute('aria-busy');}
}
on('more-plaza',id=>loadPlaza(id));
on('view-plaza',async id=>{
  const host=$('[data-plaza-list]'),book=await api('plaza/'+encodeURIComponent(id));
  if(!host?.isConnected)return;
  const existing=state.plazaShelf?.find(b=>b.id===id);
  const audiences=children().map(k=>'<label><input type="checkbox" name="kids" value="'+html(k.id)+'" '+((existing?.kids||[state.kid]).includes(k.id)?'checked':'')+'>'+html(k.name)+'</label>').join('');
  const preview=book.tracks.map((t,i)=>'<div class="plaza-track"><strong>'+html(t.title||book.title)+'</strong><audio controls preload="none" aria-label="试听第 '+(i+1)+' 段" src="/api/plaza/'+encodeURIComponent(id)+'/audio/'+encodeURIComponent(t.id)+'"></audio></div>').join('');
  dialog(book.title,preview+(book.mine?'':'<fieldset class="check-list"><legend>放进谁的书架？</legend>'+audiences+'</fieldset>'),
    '<button type="button" class="light" data-close>关闭</button>'+(book.mine?'':submitBtn(existing?'保存书架选择':'加入书架')),async d=>{
      const kids=d.getAll('kids');if(!existing&&!kids.length)throw Error('至少选择一位听众。');
      const epoch=cloudEpoch;
      await flushCloud();
      await serializeShelfWrite(async()=>{
        if(epoch!==cloudEpoch)return;
        const result=await api('plaza/'+id+'/shelf','PUT',{kids,revision:cloudRevision});
        if(epoch!==cloudEpoch)return;
        cloudRevision=result.revision;state.plazaShelf=(state.plazaShelf||[]).filter(b=>b.id!==id);
        if(result.book)state.plazaShelf.push(result.book);
      });
      if(epoch!==cloudEpoch)return;
      accepted();go('shelf');notify(kids.length?'已加入所选听众的书架。':'已从家庭书架移除。');
    });
  const body=$('#dialog-body');
  body.querySelectorAll('audio').forEach(el=>el.addEventListener('play',()=>{
    if(isPlaying)pausePlayback();
    body.querySelectorAll('audio').forEach(other=>{if(other!==el)other.pause();});
  }));
});
