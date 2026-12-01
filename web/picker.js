// Shared illustrated single-select for all shelf, studio and family forms.
const pick = (() => {
  const escape = text => String(text).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  let open = null;
  function close() {
    if (!open) return;
    const list = open.querySelector('[role=listbox]');
    if(list.isConnected)list.hidePopover?.();
    list.hidden = true;
    const button = open.querySelector('button');
    button.setAttribute('aria-expanded','false');
    button.removeAttribute('aria-activedescendant');
    open = null;
  }
  function highlight(index) {
    const rows = [...open.querySelectorAll('[role=option]')];
    const active = rows[Math.max(0, Math.min(index, rows.length-1))];
    rows.forEach(row => row.classList.toggle('active',row===active));
    open.querySelector('button').setAttribute('aria-activedescendant',active.id);
    const list=active.parentElement,box=list.getBoundingClientRect(),row=active.getBoundingClientRect();
    if(row.top<box.top)list.scrollTop+=row.top-box.top;
    else if(row.bottom>box.bottom)list.scrollTop+=row.bottom-box.bottom;
  }
  function positionList(){
    if(!open?.isConnected)return;
    const list=open.querySelector('[role=listbox]'),anchor=open.querySelector('button').getBoundingClientRect();
    const dialog=open.closest('dialog')?.getBoundingClientRect();
    const viewport=document.documentElement;
    if(anchor.bottom<=Math.max(0,dialog?.top??0) || anchor.top>=Math.min(viewport.clientHeight,dialog?.bottom??Infinity)){
      close();
      return;
    }
    const gap=4,below=viewport.clientHeight-anchor.bottom-gap,above=open.getBoundingClientRect().top-gap;
    list.style.width=Math.min(anchor.width,viewport.clientWidth)+'px';
    list.style.left=Math.max(0,Math.min(anchor.left,viewport.clientWidth-list.offsetWidth))+'px';
    list.style.removeProperty('max-height');
    const flip=below<list.offsetHeight && above>below;
    list.style.maxHeight=Math.min(list.offsetHeight,Math.max(0,flip?above:below))+'px';
    list.style.top=(flip?above-list.offsetHeight:anchor.bottom+gap)+'px';
  }
  window.addEventListener('resize',positionList);
  document.addEventListener('scroll',e=>{
    if(open && !open.contains(e.target))positionList();
  },true);
  function expand(field) {
    close(); open=field;
    const button=field.querySelector('button');
    button.focus(); button.setAttribute('aria-expanded','true');
    const list=field.querySelector('[role=listbox]');
    list.hidden=false;
    list.showPopover?.();
    positionList();
    if(!open)return;
    highlight([...field.querySelectorAll('[role=option]')].findIndex(row=>row.getAttribute('aria-selected')==='true'));
  }
  function choose(row) {
    const field=open, button=field.querySelector('button'), input=field.querySelector('input');
    input.value=row.dataset.value;
    field.querySelectorAll('[role=option]').forEach(item=>item.setAttribute('aria-selected',String(item===row)));
    button.innerHTML=row.querySelector('.pick-caption').innerHTML+icon('chevron-down',15);
    close();button.focus();
    input.dispatchEvent(new Event('change',{bubbles:true}));
  }
  // Keep focus on the combobox until the option's click commits the value.
  // Otherwise a modal can take focus on mousedown and close the list first.
  document.addEventListener('mousedown',e=>{
    if(e.button===0 && open?.contains(e.target.closest('[role=option]')))e.preventDefault();
  });
  document.addEventListener('click',e=>{
    const button=e.target.closest('.picker [role=combobox]');
    if(button){const field=button.closest('.picker'); if(open===field)close();else expand(field);return;}
    const row=e.target.closest('.picker [role=option]');
    if(row && open?.contains(row)) choose(row);else close();
  });
  document.addEventListener('focusin',e=>{if(open&&!open.contains(e.target))close()});
  document.addEventListener('keydown',e=>{
    const button=e.target.closest('.picker [role=combobox]');
    if(!button)return;
    const field=button.closest('.picker');
    if(e.key==='Escape' && open===field){e.preventDefault();e.stopPropagation();close();return;}
    if(e.key==='Tab'){close();return;}
    if(!['ArrowDown','ArrowUp','Home','End','Enter',' '].includes(e.key))return;
    e.preventDefault();
    const wasOpen=open===field;
    if(!wasOpen)expand(field);
    if(!open)return;
    const rows=[...field.querySelectorAll('[role=option]')];
    const i=rows.findIndex(row=>row.classList.contains('active'));
    if(['Enter',' '].includes(e.key)){if(wasOpen)choose(rows[i]);}
    else if(e.key==='Home')highlight(0);
    else if(e.key==='End')highlight(rows.length-1);
    else if(wasOpen)highlight(i+(e.key==='ArrowDown'?1:-1));
  });
  return function(name,label,choices,value) {
    if(!choices.length)return '';
    const selected=choices.find(c=>c[0]===value)||choices[0];
    const content=choice=>{
      const [,caption,drawing,description,category]=choice;
      const symbol=category?studioBadge(category,'voice-category'):icon(drawing||'flower',20);
      return symbol+(description?'<span class="voice-caption">'+escape(caption)+'<small>'+escape(description)+'</small></span>':escape(caption));
    };
    const id='pick-'+name;
    return '<div class="picker"><span class="picker-label" id="'+id+'-label">'+escape(label)+'</span>'+
      '<input type="hidden" name="'+name+'" value="'+escape(selected[0])+'"><button type="button" role="combobox" aria-expanded="false" aria-controls="'+id+'-options" aria-labelledby="'+id+'-label"  >'+content(selected)+icon('chevron-down',15)+'</button>'+
      '<div role="listbox" popover="manual" id="'+id+'-options" aria-labelledby="'+id+'-label" hidden>'+choices.map((c,i)=>'<div role="option" id="'+id+'-'+i+'" aria-selected="'+(c===selected)+'" data-value="'+escape(c[0])+'" ><span class="pick-caption">'+content(c)+'</span><span class="pick-check">'+icon('check',16)+'</span></div>').join('')+'</div></div>';
  };
})();
