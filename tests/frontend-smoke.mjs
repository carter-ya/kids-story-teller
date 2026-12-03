// Run against a running static preview, using a separate temporary Chrome profile.
import {verifyHomeLayout} from './home-layout.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const fixture=process.argv.includes('--cloud')?await (await import('./email-browser-fixture.mjs')).emailBrowserFixture():null;
const site = fixture?.url || process.argv[2] || 'http://127.0.0.1:8000/';
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = await mkdtemp(join(tmpdir(), 'story-ui-'));
const child = spawn(chrome, ['--headless','--disable-gpu','--disable-background-networking','--no-first-run','--autoplay-policy=no-user-gesture-required','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
let socket;
const errors = [];
async function until(check, label) {
  for(let n=0;n<100;n++){try{if(await check())return;}catch(e){if(!/navigated|context was destroyed/i.test(e.message))throw e;}await sleep(100);}
  throw Error('Timed out waiting for '+label);
}
try {
  let port;
  await until(async()=>{try{port=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0];return true;}catch{return false;}},'Chrome');
  const tabs=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  socket=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);
  await new Promise((yes,no)=>{socket.onopen=yes;socket.onerror=no});
  let sequence=0;const replies=new Map();
  socket.onmessage=({data})=>{
    const m=JSON.parse(data);if(m.id){const [yes,no]=replies.get(m.id);replies.delete(m.id);if(m.error)no(Error(m.error.message));else yes(m.result);}
    if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
  };
  function send(method,params={}){
    const id=++sequence;return new Promise((yes,no)=>{replies.set(id,[yes,no]);socket.send(JSON.stringify({id,method,params}))});
  }
  async function js(expression){
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
    return result.result.value;
  }
  async function reload(){const before=await js('performance.timeOrigin');await send('Page.reload');await until(async()=>{const after=await js('performance.timeOrigin');return after!==before;},'fresh document');}
  const exists=selector=>until(()=>js('!!document.querySelector('+JSON.stringify(selector)+')'),selector);
  async function click(selector){await exists(selector);await js('document.querySelector('+JSON.stringify(selector)+').click()');}
  async function hover(selector){
    const point=await js(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block:'center'});
      const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      if(!el.contains(document.elementFromPoint(x,y)))throw Error('Hover target is covered');
      return {x,y};
    })()`);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  }
  async function pressAt(selector,touch=false){
    const point=await js(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block:'nearest'});
      const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      if(!el.contains(document.elementFromPoint(x,y)))throw Error('Control is covered');
      return {x,y};
    })()`);
    if(touch){
      await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
      await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }else{
      await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
    }
  }
  async function fill(selector,value){await exists(selector);await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}))})()`);}
  async function captureDesign(name){
    if(!process.env.STORY_DESIGN_SHOTS)return;
    await send('Page.enable');
    const shot=await send('Page.captureScreenshot',{format:'jpeg',quality:80});
    await writeFile(join(process.env.STORY_DESIGN_SHOTS,name+'.jpg'),Buffer.from(shot.data,'base64'));
  }
  await send('Runtime.enable');
  await send('Page.enable');
  if(fixture)await send('Page.addScriptToEvaluateOnNewDocument',{source:`
    window.EventSource=class extends EventSource{
      constructor(...args){super(...args);this.addEventListener('message',()=>window.seenStoryStream=true);}
    };
    window.turnstile={render(el,opts){queueMicrotask(()=>opts.callback('fixture-'+crypto.randomUUID()));return 'fixture-widget'},remove(){}};
  `});
  if(process.argv.includes('--home-layout')){
    await verifyHomeLayout({send,js,until,site,output:process.env.STORY_SCREENSHOTS});
    assert.deepEqual(errors,[]);
  }else{
  if(process.env.STORY_DESIGN_SHOTS)await send('Emulation.setDeviceMetricsOverride',{width:1280,height:880,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:site});
  await exists('#app:not([inert]) .mail-hero');
  assert.equal(await js("document.querySelector('.mast nav').hidden"),true);
  await click('[data-act=browse-samples]');
  await until(()=>js("document.querySelector('.sample-shelf').getBoundingClientRect().top<innerHeight/2"),'sample navigation');
  const sampleCover='.sample-shelf .cover[data-id=fox]';
  await hover(sampleCover);
  assert.equal(await js("document.querySelector('#cover-preview').hidden"),true);
  await pressAt(sampleCover);
  await until(()=>js('document.querySelector("audio").currentTime>0'),'guest sample playback');
  await exists('#play-button[data-playing=true] .show-pause svg');
  const activeLine=()=>js("document.querySelector('.read-along [aria-current=true]')?.textContent");
  await until(async()=>(await activeLine())?.startsWith('最后一扇窗'),'read along after the spoken title');
  await click('#play-button');await exists('#play-button[data-playing=false]');
  // Static test hosts may stream assets without HTTP range support.
  // Use the identical media bytes for the seek controls in that case.
  await js(`(async()=>{
    if(audio.seekable.length&&audio.seekable.end(0)>29)return;
    const url=URL.createObjectURL(await (await fetch(audio.currentSrc)).blob());
    const ready=new Promise(resolve=>audio.addEventListener('canplay',resolve,{once:true}));
    audio.src=url;await ready;URL.revokeObjectURL(url);
  })()`);
  await js('seek(28.9)');
  assert.equal(await activeLine(),'晚安。');
  await click('[data-act=rewind]');
  assert.match(await activeLine(),/今晚的月亮/);
  await click('[data-act=forward]');
  assert.equal(await activeLine(),'晚安。');
  assert.equal(await js("document.querySelector('.transcript').open"),false);
  for(const width of [390,1280]){
    await send('Emulation.setDeviceMetricsOverride',{width,height:width===390?844:880,deviceScaleFactor:1,mobile:false});
    await js('seek(3)');
    const positionOfControls=()=>js("document.querySelector('.transport').getBoundingClientRect().top");
    const controls=await positionOfControls();
    assert.match(await activeLine(),/最后一扇窗/);
    assert.equal(await js("document.querySelector('.caption-next').textContent"),'信封上画了一弯月亮，却没有写地址。');
    await captureDesign(width===390?'player-captions-mobile':'player');
    await js('seek(28.9)');
    assert.equal(await activeLine(),'晚安。');
    assert.equal(await positionOfControls(),controls,'changing caption length keeps playback controls steady');
    await js('seek(now.duration-0.5)');
    assert.equal(await js("document.querySelector('.caption-next').textContent"),'');
  }
  if(!process.env.STORY_DESIGN_SHOTS)await send('Emulation.clearDeviceMetricsOverride');
  await js('seek(0)');await click('#play-button');
  await click('.transcript summary');
  await captureDesign('letter');
  await click('[data-act=timer]');await fill('[name=minutes]','17');await click('#dialog-actions [type=submit]');
  await until(()=>js("document.querySelector('#sleep-label').textContent.includes('暂停')"),'custom sleep timer');
  await click('[data-act=timer]');assert.equal(await js("document.querySelector('[name=minutes]').value"),'17');
  await click('[data-act=cancel-sleep]');assert.equal(await js("document.querySelector('.transcript').open"),true);
  assert.equal(await js("Object.keys(state.progress).length"),0);
  await click('[data-act=back-shelf]');await exists('.welcome');
  if(process.argv.includes('--cloud')){
    const owner='parent@example.test',member='carer@example.test';
    async function verifyMailbox(email){
      await fixture.advanceCooldown(email);
      await fill('[name=email]',email);await click('#dialog-actions [type=submit]');
      await until(async()=>{const error=await js("document.querySelector('#dialog-error').textContent");if(error)throw Error(error);return js("!!document.querySelector('[name=code]')")},'mail code entry');
      assert.equal(await js("document.querySelector('[data-resend]').disabled"),true);
      await fill('[name=code]',fixture.code(email));await click('#dialog-actions [type=submit]');
    }
    await click('#sign-in');
    if(process.env.STORY_LOGIN_SCREENSHOT){
      await send('Page.enable');
      const image=await send('Page.captureScreenshot',{format:'jpeg',quality:75});
      await (await import('node:fs/promises')).writeFile(process.env.STORY_LOGIN_SCREENSHOT,Buffer.from(image.data,'base64'));
    }
    await verifyMailbox(owner);await exists('#guide-family');
    await fill('[name=nickname]','云端听众');await click('#guide-family [type=submit]');await exists('#new-story');
    await click('[data-act=mode]');await fill('[name=title]','云端故事');await fill('[name=body]','第1章 窗边\n小兔轻声说晚安。\n第2章 晚安\n天上的星星回应小兔。');
    await click('#new-story [type=submit]');await exists('#edit-form');await js('flushCloud()');
    await reload();await exists('#edit-form');
    const bulkBook=await js('routeId');
    assert.equal(await js("document.querySelector('[data-book-title]').textContent"),'云端故事');
    await click('[data-nav=create]');await fill('[name=idea]','消防车嘟嘟，播放时长2小时左右的故事，给3岁孩子讲不同的场景和英文单词。');
    await click('#new-story [type=submit]');await fill('[name=key]','browser-fixture-only');await click('#dialog-actions [type=submit]');
    const seesDraft=()=>js("document.querySelector('[data-reader-draft]')?.textContent.includes('嘟嘟打开车灯')");
    await until(seesDraft,'live chapter text before completion');
    assert.match(await js("document.querySelector('[data-reader-pages]').textContent"),/第2章 第2站/);
    const atLatest=()=>js("document.querySelector('[data-reader-end]').getBoundingClientRect().bottom<=innerHeight && scrollY>0");
    await until(atLatest,'automatic scroll to the active chapter');
    await reload();await until(seesDraft,'restored live chapter');await until(atLatest,'follow after reload');
    const previousY=await js('scrollY');
    fixture.growDraft();
    await until(()=>js("document.querySelector('[data-reader-draft]').textContent.includes('街灯亮起来了')"),'growing chapter');
    await until(atLatest,'follow the new paragraph');assert.ok(await js('scrollY')>previousY);
    await js('scrollTo(0,300)');await exists('[data-act=jump-draft]:not([hidden])');
    const readingY=await js('scrollY');
    fixture.advanceDraft();
    await until(()=>js("document.querySelector('[data-reader-draft]')?.textContent.includes('小兔跳上车')"),'second streamed paragraph');
    assert.equal(await js('scrollY'),readingY);
    await click('[data-act=jump-draft]');await until(atLatest,'resumed automatic scrolling');
    await captureDesign('live-writing');
    assert.equal(await js("window.seenStoryStream===true"),true);
    await js('scrollTo(0,300)');await exists('[data-act=jump-draft]:not([hidden])');
    await js("window.liveChapter=document.querySelector('[data-reader-draft]').parentElement");
    fixture.finishDraft();
    await until(()=>js("document.querySelector('[data-reader-status]').textContent.includes('调整')"),'chapter revision');
    assert.equal(await js("liveChapter.querySelector('[data-reader-draft]').textContent.endsWith('它看见了星星。')"),true);
    fixture.finishRevision();await exists('[data-act=finish-reading]:not([hidden])');
    assert.equal(await js("document.querySelectorAll('[data-reader-pages]>section').length"),24);
    assert.equal(await js("liveChapter===document.querySelector('[data-reader-pages]').children[2] && liveChapter.querySelector('[data-reader-saved]').textContent.startsWith('修改后，嘟嘟继续巡游。')"),true);
    await click('[data-act=finish-reading]');await exists('.chapter-list');
    assert.equal(await js("document.querySelector('[data-book-title]').textContent"),'嘟嘟的小城巡游');
    assert.equal(await js("document.querySelectorAll('.chapter-list button').length"),24);
    await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
    assert.ok(await js(`(()=>{
      const rect=s=>document.querySelector(s).getBoundingClientRect();
      const list=document.querySelector('.chapter-list'),text=rect('[name=text]'),voice=rect('.editor-voice');
      return list.scrollHeight>list.clientHeight && rect('.chapter-nav').right<text.left &&
        text.right<voice.left && text.width>voice.width*2 && text.height>=400;
    })()`));
    await pressAt('[data-act=select-chapter][data-id="23"]');
    assert.ok(await js("document.querySelector('.chapter-list').scrollTop>0 && document.querySelector('.chapter-list [aria-current]').dataset.id==='23'"));
    await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:true});
    assert.ok(await js("document.documentElement.scrollWidth<=innerWidth && document.querySelector('.chapter-nav').getBoundingClientRect().right<=document.querySelector('[name=text]').getBoundingClientRect().left"));
    assert.equal(await js("document.querySelectorAll('.chapter-list .chapter-badge').length"),0);
    await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
    const bookId=await js("routeId"),original=await js("story(routeId).text");
    await click('[data-act=select-chapter][data-id="1"]');
    const second=await js("document.querySelector('[name=text]').value");
    assert.equal(second,await js("manuscriptChapters(story(routeId).text)[1].text"));
    assert.ok(second.length<4000 && !second.includes('第3章'));
    assert.ok(await js("document.querySelector('#edit-form [type=submit]').disabled"));
    await fill('[name=text]',second+'星星');await fill('[name=text]',second);
    assert.ok(await js("document.querySelector('#edit-form [type=submit]').disabled"));
    await fill('[name=text]','小兔在第二站下车。');
    assert.equal(await js("story(routeId).text"),original.replace('第2章 第2站\n\n'+second,'第2章 第2站\n\n小兔在第二站下车。'));
    await js('flushCloud()');await reload();await exists('.chapter-list');
    assert.equal(await js("document.querySelector('[name=text]').value"),'小兔在第二站下车。');
    assert.equal(await js("document.querySelector('#edit-form [type=submit]').disabled"),false);
    assert.equal(await js("document.querySelector('[data-word-count]').textContent"),'8 字');
    await click('[data-act=rename-book]');await fill('#dialog [name=name]','星'.repeat(49));
    await click('#dialog-actions [type=submit]');assert.match(await js("document.querySelector('#dialog-error').textContent"),/48/);
    await fill('#dialog [name=name]','星光巡游');await click('#dialog-actions [type=submit]');
    assert.equal(await js("document.querySelector('[data-book-title]').textContent"),'星光巡游');
    await click('[data-nav=family]');await click('[data-act=family-tab][data-id=services]');
    await click('[data-act=add-config][data-id=voice]');
    assert.equal(await js("document.querySelector('[name=keyFrom]').value"),await js("cloudServices.find(s=>s.type==='write').id"));
    assert.equal(await js("document.querySelector('[name=key]').disabled"),true);
    await captureDesign('key-reuse');
    const keyPicker='[aria-controls=pick-keyFrom-options]';
    const newKey='#pick-keyFrom-options [data-value=""]';
    const savedKey='#pick-keyFrom-options [role=option]';
    let documented=false;
    async function checkManualEntry(){
      assert.equal(await js("document.querySelector('[name=keyFrom]').value"),'');
      assert.equal(await js("document.activeElement===document.querySelector('[name=key]') && document.activeElement.checkVisibility() && document.activeElement.required"),true);
      if(!documented){await captureDesign('manual-key-entry');documented=true;}
      await send('Input.insertText',{text:'test-manual-entry'});
      assert.equal(await js("new FormData(document.querySelector('#dialog-form')).get('key')"),'test-manual-entry');
    }
    for(const touch of [false,true]){
      if(touch){
        await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
        await send('Emulation.setTouchEmulationEnabled',{enabled:true});
      }
      const vendor='[aria-controls=pick-vendor-options]';
      await js(`document.querySelector('${vendor}').scrollIntoView({block:'nearest'})`);
      const dialogLayout=()=>js(`[scrollY,document.documentElement.scrollHeight,
        document.querySelector('#dialog').scrollTop,document.querySelector('#dialog').scrollHeight,
        ...['#dialog','#key-source','#dialog-actions'].map(s=>document.querySelector(s).getBoundingClientRect().top)]`);
      const before=await dialogLayout();
      await pressAt(vendor,touch);
      assert.deepEqual(await dialogLayout(),before);
      await captureDesign(touch?'provider-menu-mobile':'provider-menu-desktop');
      await pressAt('#pick-vendor-options [data-value=openai]',touch);
      assert.equal(await js("document.querySelector('[aria-controls=pick-vendor-options]').getAttribute('aria-expanded')"),'false');
      await pressAt(keyPicker,touch);await pressAt(newKey,touch);
      await checkManualEntry();
      await pressAt(keyPicker,touch);await pressAt(savedKey,touch);
      assert.equal(await js("document.querySelector('[name=key]').disabled && !document.querySelector('[name=key]').value"),true);
    }
    await send('Emulation.setTouchEmulationEnabled',{enabled:false});
    await send('Emulation.clearDeviceMetricsOverride');
    await js("document.querySelector('[aria-controls=pick-keyFrom-options]').focus()");
    for(const key of ['End','Enter']){
      await send('Input.dispatchKeyEvent',{type:'keyDown',key});
      await send('Input.dispatchKeyEvent',{type:'keyUp',key});
    }
    await checkManualEntry();
    await pressAt(keyPicker);await pressAt(savedKey);
    await click('#dialog-actions [type=submit]');
    await until(()=>js("cloudServices.some(s=>s.type==='voice') && !document.querySelector('#dialog').open"),'saved narration with writing key');
    const voiceId=await js("cloudServices.find(s=>s.type==='voice').id");
    const voiceCheck='[data-act=check-service][data-id="'+voiceId+'"]';
    await click(voiceCheck);
    await until(()=>js(`document.querySelector(${JSON.stringify(voiceCheck)}).closest('.list-row').querySelector('[role=status]').textContent.includes('HTTP 403')`),'narration permission result');
    if(process.env.STORY_DESIGN_SHOTS){
      await js(`document.querySelector(${JSON.stringify(voiceCheck)}).closest('.list-row').scrollIntoView({block:'center'})`);
      await captureDesign('connection-check');
    }
    await click('[data-nav=create]');await click('[data-act=edit][data-id="'+bookId+'"]');
    assert.equal(await js("document.querySelectorAll('#pick-voice-options [role=option]').length"),12);
    await click('[aria-controls=pick-voice-options]');
    assert.equal(await js("document.querySelectorAll('#pick-voice-options [role=option] .voice-category svg').length"),12);
    await captureDesign('voice-stamps');
    await click('#pick-voice-options [data-value=coral]');
    assert.ok(await js("Array.from(document.querySelectorAll('#pick-voice-options [role=option]')).every(o=>o.querySelector('small')?.textContent)"));
    await click('[data-act=record]');
    assert.equal(await js("!!document.querySelector('#edit-form') && !document.querySelector('#job-reader')"),true);
    await until(()=>fixture.narrated.length===1,'voice request started');
    await click('[data-act=select-chapter][data-id="0"]');await js('flushCloud()');await reload();await exists('#edit-form');
    assert.equal(await js("document.querySelector('[data-act=record]').disabled"),true);
    assert.equal(await js("document.querySelectorAll('[data-chapter-badges]')[1].textContent"),'');
    await click('.book-art');await exists('[data-act=generate-cover]');await click('#dialog [data-close]');
    await js("document.querySelector('[name=text]').focus()");
    fixture.finishNarration();
    await until(()=>js("!state.jobs[routeId]"),'voice completed while reading another chapter');
    assert.equal(await js("document.activeElement===document.querySelector('[name=text]')"),true);
    assert.equal(await js("!!document.querySelector('[data-act=audition]')"),false);
    await click('[data-act=select-chapter][data-id="1"]');
    assert.equal(await js("document.querySelector('[data-act=record]').textContent"),'试听已有朗读');
    await click('[data-act=record]');await exists('#dialog[open] [data-act=toggle]');await click('#dialog-actions [type=submit]');
    await exists('[data-act=audition]');assert.deepEqual(fixture.narrated,['小兔在第二站下车。']);
    assert.deepEqual(fixture.voices,['coral']);
    await click('[data-act=rename-chapter]');await fill('#dialog [name=name]','星'.repeat(25));
    await click('#dialog-actions [type=submit]');assert.match(await js("document.querySelector('#dialog-error').textContent"),/24/);
    await fill('#dialog [name=name]','星光车站');await click('#dialog-actions [type=submit]');
    assert.equal(await js("document.querySelector('.chapter-list [aria-current] .chapter-name').textContent"),'第2章 星光车站');
    await click('.book-art');await click('[data-act=generate-cover]');await exists('#dialog [name=model]');
    assert.equal(await js("document.querySelector('#dialog [name=model]').value"),'gpt-image-2');
    await click('#dialog-actions [type=submit]');await exists('[data-manual-brief]');await click('#dialog-actions [type=submit]');
    await exists('[name=description]');assert.match(await js("document.querySelector('[name=description]').value"),/巡游车/);
    assert.ok(fixture.briefInputs.some(input=>input.includes('第24章')));assert.equal(fixture.images.length,0);
    await fill('[name=description]','嘟嘟在星光车站等小兔');
    await click('#dialog-actions [type=submit]');await exists('.book-heading img[src^="/api/covers/"]');
    assert.equal(fixture.images.length,1);assert.match(fixture.images[0].prompt,/嘟嘟在星光车站等小兔/);
    assert.equal(fixture.images[0].output_format,'webp');assert.equal(fixture.images[0].model,'gpt-image-2');
    const briefCalls=fixture.briefInputs.length;
    await click('.book-art');await click('[data-act=generate-cover]');await exists('[name=description]');
    assert.equal(await js("document.querySelector('[name=description]').value"),'嘟嘟在星光车站等小兔');
    assert.equal(fixture.briefInputs.length,briefCalls);await click('#dialog [data-close]');
    const coverPath=await js("document.querySelector('.book-heading img').getAttribute('src')");
    assert.equal(await js("fetch("+JSON.stringify(coverPath)+").then(r=>r.headers.get('content-type'))"),'image/webp');
    assert.equal(await js("document.querySelector('.chapter-art img').getAttribute('src')"),coverPath);
    assert.equal(await js("document.querySelector('.chapter-list [aria-current] .chapter-badges').textContent"),'已有配音');
    await click('.chapter-art [data-act=cover-options]');await click('#dialog-actions [type=submit]');
    assert.equal(fixture.images.length,1);
    await click('[data-act=publish]');await click('#dialog-actions [type=submit]');await js('flushCloud()');
    assert.equal(await js("document.querySelector('[data-chapter-shelf-notice]').textContent"),'');
    await click('.chapter-art [data-act=cover-options]');await click('#dialog [data-act=generate-cover]');
    await exists('[data-manual-brief]');await click('#dialog-actions [type=submit]');await exists('[name=description]');
    assert.match(await js("document.querySelector('[name=description]').value"),/星光车站/);
    assert.match(fixture.briefInputs.at(-1),/小兔在第二站下车/);assert.doesNotMatch(fixture.briefInputs.at(-1),/第24章/);
    await click('#dialog-actions [type=submit]');
    await until(()=>js("document.querySelector('.chapter-list [aria-current] .chapter-badges').textContent.includes('已生成章封')"),'generated chapter cover');
    const chapterPath=await js("document.querySelector('.chapter-art img').getAttribute('src')");
    for(const [selector,path] of [['.book-art',coverPath],['.chapter-thumbnail',chapterPath]]){
      await hover(selector);
      await exists('#cover-preview:not([hidden])');
      assert.ok(await js(`(()=>{
        const img=document.querySelector('#cover-preview'),style=getComputedStyle(img);
        const width=img.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
        const height=img.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom);
        return Math.abs(height-width*img.naturalHeight/img.naturalWidth)<=1;
      })()`),'preview frame follows the cover aspect ratio');
      assert.ok(await js(`(()=>{const img=document.querySelector('#cover-preview'),r=img.getBoundingClientRect();return img.src===new URL('${path}',location.href).href&&r.width>200&&r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})()`));
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0});
      await exists('#cover-preview[hidden]');
    }
    assert.notEqual(chapterPath,coverPath);assert.equal(fixture.images.length,2);
    await js('flushCloud()');await reload();await exists('.chapter-list');
    assert.match(await js("document.querySelector('.chapter-list [aria-current] .chapter-badges').textContent"),/已有配音.*已上架/);
    assert.match(await js("document.querySelector('[data-chapter-shelf-notice]').textContent"),/章封已更改/);
    assert.match(await js("document.querySelector('[data-book-shelf-status]').textContent"),/1 章待更新上架/);
    assert.equal(await js("listed().find(b=>b.id===routeId).tracks[0].cover"),coverPath);
    if(process.env.STORY_DESIGN_SHOTS){
      await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
      await js('scrollTo(0,0)');await captureDesign('chapter-shelf-update');
    }
    await click('[data-chapter-shelf-notice] [data-act=publish]');await click('#dialog-actions [type=submit]');await js('flushCloud()');
    assert.equal(await js("document.querySelector('[data-chapter-shelf-notice]').textContent"),'');
    assert.equal(await js("listed().find(b=>b.id===routeId).tracks[0].cover"),chapterPath);
    const publishedText=await js("document.querySelector('[name=text]').value");
    await fill('[name=text]',publishedText+'小兔回家了。');
    assert.match(await js("document.querySelector('[data-chapter-shelf-notice]').textContent"),/正文已更改.*先按当前正文生成朗读/);
    assert.equal(await js("document.querySelector('[data-chapter-shelf-notice] button')"),null);
    await fill('[name=text]',publishedText);
    assert.equal(await js("document.querySelector('[data-chapter-shelf-notice]').textContent"),'');
    assert.match(await js("document.querySelector('.chapter-list [aria-current] .chapter-badges').textContent"),/已有配音.*已上架/);
    if(process.env.STORY_DESIGN_SHOTS)await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
    await click('[data-act=badge-legend]');assert.match(await js("document.querySelector('.badge-legend').innerText"),/已生成章封/);
    assert.ok(await js(`Array.from(document.querySelectorAll('.chapter-badge')).every(b=>
      b.querySelector('svg[aria-hidden=true] path') && !b.querySelector('.story-icon-sparkle') && b.querySelector('.sr-only')?.textContent===b.title)`));
    assert.equal(await js("document.querySelectorAll('.badge-legend svg').length"),15);
    await captureDesign('chapter-stamps');
    await click('#dialog-actions [type=submit]');
    if(process.env.STORY_DESIGN_SHOTS){await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});await js('scrollTo(0,0)');await until(()=>js("!document.querySelector('#notice').textContent"),'cleared publication notice');await captureDesign('chapter-recording');}
    await click('.chapter-art [data-act=cover-options]');await click('[aria-controls=pick-art-options]');await click('#pick-art-options [data-value=""]');
    await click('#dialog-actions [type=submit]');
    assert.equal(await js("document.querySelector('.chapter-art img').getAttribute('src')"),coverPath);
    assert.equal(fixture.images.length,2);await js('flushCloud()');
    await click('[data-nav=family]');await click('[data-act=family-tab][data-id=members]');await click('[data-act=lock]');await exists('.hero-art');
    assert.equal(await js("adult"),false);
    assert.equal(await js("state.stories.length"),1);
    assert.equal(await js("fetch("+JSON.stringify(coverPath)+").then(r=>r.status)"),200);
    assert.equal(await js("document.querySelector('.cover[data-id='+CSS.escape(state.stories[0].id)+'] img').getAttribute('src')"),coverPath);
    assert.equal(await js("state.stories[0].recordings[0].title"),'第2章 星光车站');
    const shelfCover='.cover[data-id="'+bookId+'"]';
    for(const selector of ['.hero-art',shelfCover]){
      await hover(selector);
      assert.equal(await js("document.querySelector('#cover-preview').hidden"),true);
    }
    await pressAt(shelfCover);await exists('[name=play-chapter]');
    await until(()=>js("audio.currentTime>0"),'published chapter audio');
    assert.equal(await js("document.querySelector('.record-sleeve img').getAttribute('src')"),chapterPath);
    assert.equal(await js("document.querySelector('.letter-text').textContent"),'小兔在第二站下车。');
    await click('[data-nav=create]');await verifyMailbox(owner);await exists('#new-story');
    await click('[data-nav=create]');await click('[data-act=edit][data-id="'+bulkBook+'"]');
    fixture.holdCover();
    await click('.book-art');await click('[data-act=generate-cover]');await click('[data-manual-brief]');
    await fill('[name=description]','小兔坐在窗边。');await click('#dialog-actions [type=submit]');
    await until(()=>fixture.images.length===3,'book cover in progress');
    await js(`(async()=>{
      const key=coverJobKey(routeId),job=state.jobs[key];
      delete job.storyId;state.jobs[routeId]=job;delete state.jobs[key];
      markCloud();await flushCloud();
    })()`);
    await reload();await exists('#edit-form');
    assert.ok(await js("state.jobs[coverJobKey(routeId)]?.storyId===routeId && !state.jobs[routeId]"));
    assert.equal(await js("document.querySelector('[data-act=record]').disabled"),false);
    fixture.failVoiceOnce('天上的星星回应小兔。');
    await click('[data-act=record-all]');await click('[aria-controls=pick-batchVoice-options]');await click('#pick-batchVoice-options [data-value="小小探险家"]');
    assert.match(await js("document.querySelector('[data-batch-estimate]').textContent"),/待配音 2 章/);
    await click('#dialog-actions [type=submit]');await js('flushCloud()');await reload();await exists('#edit-form');
    assert.ok(await js("state.jobs[coverJobKey(routeId)]?.type==='cover'"));
    fixture.finishCover();
    await exists('.book-heading img[src^="/api/covers/"]');
    await until(()=>js("story(routeId).failedChapters?.[1] && !state.jobs[routeId]"),'batch paused at failed second chapter');
    assert.equal(await js("story(routeId).recordings.length"),1);
    await click('[data-act=record-all]');assert.match(await js("document.querySelector('[data-batch-estimate]').textContent"),/复用 1 章，待配音 1 章/);
    await click('#dialog-actions [type=submit]');
    await until(()=>js("story(routeId).recordings.length===2 && !state.jobs[routeId]"),'batch resumes at remaining chapter');
    assert.deepEqual(fixture.narrated.slice(1),['小兔轻声说晚安。','天上的星星回应小兔。','天上的星星回应小兔。']);
    await click('[data-act=record-all]');await click('[aria-controls=pick-batchVoice-options]');await click('#pick-batchVoice-options [data-value="小小探险家"]');
    assert.match(await js("document.querySelector('[data-batch-estimate]').textContent"),/复用 2 章，待配音 0 章/);
    await click('#dialog-actions [type=submit]');assert.equal(fixture.narrated.length,4);
    await click('[data-act=publish-all]');await click('#dialog-actions [type=submit]');
    assert.deepEqual(await js(`(()=>{const b=story(${JSON.stringify(bulkBook)});return b.published.tracks.map(id=>b.recordings.find(r=>r.id===id).chapter)})()`),[0,1]);
    const trackIds=await js(`story(${JSON.stringify(bulkBook)}).published.tracks`);
    for(const background of [false,true]){
      await click('[data-nav=shelf]');await click('.cover[data-id="'+bulkBook+'"]');
      await click('[aria-controls=pick-play-chapter-options]');await click('#pick-play-chapter-options [data-value="'+trackIds[0]+'"]');
      if(background)await click('[data-act=back-shelf]');
      await until(()=>js(`now?.recording===${JSON.stringify(trackIds[1])} && !audio.paused`),'automatic second chapter');
      assert.equal(await js("page"),background?'shelf':'player');
      assert.equal(await js(background?"document.querySelector('.mini-story strong').textContent":"document.querySelector('.letter-text').textContent"),background?'第2章 晚安':'天上的星星回应小兔。');
      assert.equal(await js(background?"document.querySelector('.mini-line').textContent":"document.querySelector('.read-along [aria-current]').textContent"),'天上的星星回应小兔。');
      await until(()=>js("audio.paused && !isPlaying"),'stop at the end of the book');
      assert.equal(await js("now.recording"),trackIds[1]);
    }
    // Editing an existing service keeps its ID, even when the provider changes.
    fixture.failVoiceOnce('小兔轻声说晚安。');
    await click('[data-nav=create]');await click('[data-act=edit][data-id="'+bulkBook+'"]');
    await click('[data-act=record-all]');await click('[aria-controls=pick-batchVoice-options]');await click('#pick-batchVoice-options [data-value="温柔晚安"]');
    await click('#dialog-actions [type=submit]');
    await until(()=>js("story(routeId).failedChapters?.[0]?.provider==='openai'&&!state.jobs[routeId]"),'OpenAI batch failed');
    const oldRequest=await js('story(routeId).failedChapters[0].request');
    await js(`api('configs/'+${JSON.stringify(voiceId)},'PUT',{provider:'deepseek',type:'voice',model:'',key:'browser-fixture-only'}).then(refreshServices)`);
    await click('[data-act=record-all]');await click('#dialog-actions [type=submit]');
    await until(()=>js("story(routeId).recordings.filter(r=>r.provider==='deepseek').length===2&&!state.jobs[routeId]"),'both chapters use replacement provider');
    assert.equal(await js("story(routeId).recordings.some(r=>r.id==="+JSON.stringify(oldRequest)+")"),false);
    await click('[data-nav=create]');await click('[data-act=edit][data-id="'+bookId+'"]');
    await click('[data-act=share-plaza]');await click('#dialog[open] #dialog-actions [type=submit]');
    await until(()=>js("document.querySelector('#notice').textContent.includes('已分享到故事广场')"),'published plaza edition');
    await click('[data-nav=family]');await click('[data-act=invite-adult]');await fill('[name=name]','测试照护者');
    await click('#dialog-actions [type=submit]');await exists('textarea[readonly]');const invite=await js("document.querySelector('textarea[readonly]').value");
    await click('#dialog-actions [type=submit]');await click('[data-act=logout]');await exists('.welcome');
    const reader='plaza-reader@example.test';
    await click('#sign-in');await verifyMailbox(reader);await exists('#guide-family');
    await click('[data-act=skip-guide]');await click('[data-act=open-plaza]');await exists('[data-act=view-plaza]');
    if(process.env.STORY_DESIGN_SHOTS)await until(()=>js("!document.querySelector('#notice').textContent"),'clear plaza notification');
    await captureDesign('story-plaza');
    await click('[data-act=view-plaza]');await exists('.plaza-track audio');
    await js("document.querySelector('.plaza-track audio').play()");
    await until(()=>js("document.querySelector('.plaza-track audio').currentTime>0"),'another family previews shared audio');
    await click('#dialog-actions [type=submit]');await exists('.cover[data-id^=plaza-]');
    await reload();await exists('.cover[data-id^=plaza-]');
    await click('[data-nav=family]');await click('[data-act=lock]');await exists('.cover[data-id^=plaza-]');
    await click('.cover[data-id^=plaza-]');await until(()=>js("audio.currentTime>0&&audio.currentSrc.includes('/api/plaza/')"),'child plays adopted story');
    assert.equal(await js("document.querySelector('.letter-text').textContent"),'小兔在第二站下车。');
    await click('[data-nav=family]');await verifyMailbox(reader);await exists('[data-act=logout]');await click('[data-act=logout]');await exists('.welcome');
    await send('Page.navigate',{url:invite});await verifyMailbox(member);await exists('#app:not([inert]) .coach');
    await click('[data-nav=family]');await exists('[data-act=logout]');
    assert.equal(await js("document.querySelector('[data-act=remove-member],[data-act=erase-family]')===null"),true);
    await js("api('configs/carer-voice','PUT',{provider:'openai',type:'voice',model:'',key:'browser-fixture-only'}).then(refreshServices)");
    await click('[data-nav=create]');await click('[data-act=edit][data-id="'+bulkBook+'"]');
    fixture.holdNarration();const beforeRevocation=fixture.narrated.length;
    await click('[data-act=record-all]');await click('[aria-controls=pick-batchVoice-options]');await click('#pick-batchVoice-options [data-value="echo"]');
    await click('#dialog-actions [type=submit]');await until(()=>fixture.narrated.length===beforeRevocation+1,'invited adult started first chapter');
    const foreignRequest=await js('state.jobs[routeId].request');
    await click('[data-nav=family]');
    await click('[data-act=logout]');await exists('.welcome');
    await click('#sign-in');await verifyMailbox(owner);await until(()=>js('signedIn && adult'),'owner signed back in');
    await click('[data-nav=create]');await click('[data-act=edit][data-id="'+bulkBook+'"]');
    await click('[data-act=record-all]');await click('#dialog-actions [type=submit]');
    await until(()=>js("document.querySelector('#notice').textContent.includes('仍在进行')"),'active parent retains the in-flight chapter');
    assert.equal(await js('state.jobs[routeId].request'),foreignRequest);
    await click('[data-nav=family]');await click('[data-act=revoke-adult]');await click('#dialog-actions [type=submit]');
    await until(()=>js("document.querySelector('[data-act=revoke-adult]')===null"),'adult removed');
    fixture.finishNarration();
    await until(()=>js(`!state.jobs[${JSON.stringify(bulkBook)}] && story(${JSON.stringify(bulkBook)}).recordings.some(r=>r.id===${JSON.stringify(foreignRequest)})`),'revoked adult recording collected');
    assert.equal(fixture.narrated.length,beforeRevocation+1);
    await js("api('configs/second-writer','PUT',{provider:'deepseek',type:'write',model:'deepseek-flash',key:'browser-fixture-only'}).then(refreshServices)");
    await click('[data-nav=create]');
    assert.notEqual(await js("document.querySelector('[name=storyWriter]').value"),'second-writer');
    await click('[aria-controls=pick-storyWriter-options]');
    if(process.env.STORY_DESIGN_SHOTS)await until(()=>js("!document.querySelector('#notice').textContent"),'clear notification before model picker screenshot');
    await captureDesign('story-writing-models');
    await click('#pick-storyWriter-options [data-value="second-writer"]');
    await fill('[name=idea]','小兔收到一封信。');await click('#new-story [type=submit]');
    await exists('[data-act=retry-write]');
    assert.equal(await js('story(routeId).failedWrite.config'),'second-writer');
    await reload();await click('[data-act=retry-write]');await click('#dialog-actions [type=submit]');
    await until(()=>js("story(routeId)?.title==='森林来信'"),'short draft recovered with selected model');
    assert.equal(await js("configsFor('write').find(c=>c.preferred).id==='second-writer'"),false);
    await click('[data-nav=family]');
    await click('[data-act=erase-family]');await fill('[name=confirm]','删除整个家庭');await click('#dialog-actions [type=submit]');await exists('.welcome');
    assert.equal(await js('signedIn'),false);assert.deepEqual(errors,[]);
    console.log('PASS · cross-family plaza publication, preview, adoption and child playback, cloud household creation, onboarding, 24-chapter writing, book and chapter renaming, version change detection, word counts, voice categories, resumable whole-book narration, ordered bulk publication, concurrent cover and voice recovery, cover previews, automatic chapter playback in both players, chapter editing and persistence, child isolation, adult login, one-time invitation, removal, archive permissions and confirmed erasure');
  }else{
  await click('#sign-in');
  await click('#dialog-actions [type=submit]');await exists('#guide-family');
  await fill('[name=nickname]','小桃');await click('#guide-family [type=submit]');await exists('#new-story');
  assert.match(await js("document.querySelector('.coach').textContent"),/2 \/ 5/);
  await reload();await exists('#new-story');
  await fill('[name=idea]','云朵上的晚餐');await click('#new-story [type=submit]');
  await click('[role=combobox]');await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
  await fill('[name=endpoint]','https://example.org/v1');await fill('[name=key]','test-placeholder');
  await click('#dialog-actions [type=submit]');await exists('#edit-form');
  assert.match(await js("document.querySelector('.coach').textContent"),/3 \/ 5/);
  assert.equal(await js("document.querySelector('[data-book-title]').textContent"),'小狐狸的羽毛来信');
  const saveDisabled=()=>js("document.querySelector('#edit-form [type=submit]').disabled");
  assert.ok(await saveDisabled());
  const unedited=await js("story(routeId).text");
  await fill('[name=text]',unedited+'晚安。');assert.equal(await saveDisabled(),false);
  await fill('[name=text]',unedited);assert.ok(await saveDisabled());
  await fill('[name=text]','小狐狸在云朵上吃晚餐。晚安。');await click('#edit-form [type=submit]');
  assert.ok(await saveDisabled());
  await js("document.querySelector('#edit-form').requestSubmit()");
  assert.equal(await js('story(routeId).versions.length'),1);
  await click('[data-act=record]');await click('#dialog-actions [type=submit]');await click('[data-act=record]');
  await exists('[data-media-progress]');assert.equal(await js("document.querySelector('[name=text]').value"),'小狐狸在云朵上吃晚餐。晚安。');
  await exists('[data-act=publish]');assert.match(await js("document.querySelector('.coach').textContent"),/4 \/ 5/);await click('[data-act=publish]');await click('#dialog-actions [type=submit]');
  await exists('[data-act=tour-listen]');await click('[data-act=tour-listen]');
  await exists('.storybook-player');assert.equal(await js('state.tourV2.step'),0);
  const singleBook=await js('routeId');
  await click('[data-nav=create]');await click('[data-act=edit][data-id="'+singleBook+'"]');
  const singleText=await js("document.querySelector('[name=text]').value");
  await fill('[name=text]','第1章 云朵上的晚餐\n\n'+singleText);
  assert.match(await js("document.querySelector('[data-book-shelf-status]').textContent"),/章节结构已更改，书架上仍有 1 段旧录音/);
  await click('#edit-form [type=submit]');await click('[data-act=record]');await exists('.editor-voice [data-act=publish]');
  await click('[data-book-shelf-status] [data-act=publish-all]');assert.match(await js("document.querySelector('#dialog-body').textContent"),/撤下旧稿录音/);
  await click('#dialog-actions [type=submit]');
  assert.equal(await js("document.querySelector('[data-book-shelf-status]').textContent"),'已上架');
  assert.deepEqual(await js("listed().find(b=>b.id===routeId).tracks.map(t=>t.chapterTitle)"),['第1章 云朵上的晚餐']);
  await click('[data-nav=create]');await click('[data-act=mode]');
  await fill('[name=title]','雨夜来信');await fill('[name=body]','第1章 邮局\n\n小狐狸收到了信。\n\n第2章 到家\n\n小兔轻轻敲门。');
  await click('#new-story [type=submit]');await exists('.chapter-list');
  const bookId=await js('routeId');
  await click('[data-act=record]');await exists('[data-act=publish]');
  await click('[data-act=publish-all]');assert.match(await js("document.querySelector('#dialog-body').textContent"),/1 章缺少最新配音/);
  await click('#dialog-actions [type=submit]');
  await click('[data-act=record-all]');assert.match(await js("document.querySelector('[data-batch-estimate]').textContent"),/复用 1 章，待配音 1 章/);
  await click('#dialog-actions [type=submit]');await reload();await exists('#edit-form');
  await until(()=>js("story(routeId).recordings.length===2"),'local batch after reload');
  await click('[data-act=publish-all]');await click('#dialog-actions [type=submit]');
  const recordings=await js("story(routeId).published.tracks");assert.equal(recordings.length,2);
  await click('[data-act=rename-book]');await fill('#dialog [name=name]','雨夜的新来信');await click('#dialog-actions [type=submit]');
  assert.match(await js("document.querySelector('[data-book-shelf-status]').textContent"),/书名已更改/);
  assert.equal(await js("listed().find(b=>b.id===routeId).title"),'雨夜来信');
  await click('[data-act=update-book-shelf]');await click('#dialog-actions [type=submit]');
  assert.equal(await js("listed().find(b=>b.id===routeId).title"),'雨夜的新来信');
  assert.deepEqual(await js("story(routeId).published.tracks"),recordings);
  await click('[data-nav=shelf]');await click('.cover[data-id="'+bookId+'"]');await exists('[name=play-chapter]');
  assert.equal(await js('now.text'),'小狐狸收到了信。');await js('pausePlayback();seek(1)');
  const chapterButton='[aria-controls=pick-play-chapter-options]';
  const playerLayout=()=>js(`[scrollY,document.documentElement.scrollHeight,...['.sound-track','.transport','.transcript'].map(s=>document.querySelector(s).getBoundingClientRect().top)]`);
  for(const mobile of [false,true]){
    await send('Emulation.setDeviceMetricsOverride',{width:mobile?390:1100,height:mobile?440:820,deviceScaleFactor:1,mobile});
    await send('Emulation.setTouchEmulationEnabled',{enabled:mobile});
    await until(()=>js("!document.querySelector('#notice').textContent"),'clear chapter selector');
    await js(`document.querySelector('${chapterButton}').scrollIntoView({block:'${mobile?'end':'center'}'})`);
    const before=await playerLayout();
    await pressAt(chapterButton,mobile);
    assert.deepEqual(await playerLayout(),before);
    const menu=await js("document.querySelector('#pick-play-chapter-options').getBoundingClientRect().toJSON()");
    const anchor=await js("document.querySelector('.radio-face .picker').getBoundingClientRect().toJSON()");
    assert.ok(mobile?menu.bottom<=anchor.top&&menu.top>=0:menu.top>=anchor.bottom&&menu.bottom<=820);
    await pressAt('#pick-play-chapter-options [data-value="'+recordings[mobile?0:1]+'"]',mobile);
    await until(()=>js(`now.recording===${JSON.stringify(recordings[mobile?0:1])}`),'selected chapter loaded');
    if(!mobile){assert.equal(await js('now.text'),'小兔轻轻敲门。');await js('pausePlayback();seek(2)');}
  }
  await send('Emulation.setTouchEmulationEnabled',{enabled:false});
  await send('Emulation.clearDeviceMetricsOverride');
  assert.equal(await js('Math.floor(position())'),1);
  await click('[data-nav=family]');await click('[data-act=member]');
  await fill('#dialog [name=name]','新听众');await click('#dialog-actions [type=submit]');
  await click('[data-act=lock]');await exists('.hero-art img');
  await click('.cover[data-id=fox]');
  await until(()=>js("document.querySelector('audio').currentTime>0"),'sample playback');
  await click('[data-act=back-shelf]');await exists('#mini:not([hidden]) .mini-story');
  await click('#mini [data-act=toggle]');
  await until(()=>js("document.querySelector('#mini .mini-play').dataset.playing==='false'"),'paused dock');
  assert.equal(await js("document.querySelector('#mini .mini-story strong').textContent"),'月亮邮差');
  assert.match(await js("document.querySelector('#mini .mini-clock').textContent"),/\d+:\d{2} \/ \d+:\d{2}/);
  if(process.env.STORY_DESIGN_SHOTS)await until(()=>js("!document.querySelector('#notice').textContent"),'cleared notification');
  await captureDesign('mini');
  const miniRect=()=>js("document.querySelector('#mini').getBoundingClientRect().toJSON()");
  const beforeDrag=await miniRect();
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:beforeDrag.x+24,y:beforeDrag.y+18});
  await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:beforeDrag.x+24,y:beforeDrag.y+18});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,x:38,y:54});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:38,y:54});
  const moved=await miniRect();
  assert.ok(Math.abs(moved.x-14)<2 && Math.abs(moved.y-36)<2 && await js("page==='shelf'"),JSON.stringify({beforeDrag,moved,state:await js("[page,miniPosition]")}));
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:false});
  await send('Emulation.setTouchEmulationEnabled',{enabled:true});
  await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:38,y:54}]});
  await send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:374,y:811}]});
  await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  const mobile=await miniRect();
  assert.ok(mobile.top>500&&mobile.right<=375&&mobile.bottom<=812);
  await captureDesign('mini-mobile');
  await pressAt('#mini [data-act=reopen]',true);await exists('#play-button[data-playing=false]');
  await send('Emulation.setTouchEmulationEnabled',{enabled:false});
  assert.equal(await js("document.querySelector('#mini').hidden"),true);
  assert.ok(await js("document.documentElement.scrollWidth<=innerWidth"));
  await captureDesign('player-mobile');
  await click('[data-act=back-shelf]');await exists('#mini:not([hidden]) .mini-close');
  await click('#mini [data-act=stop]');await until(()=>js("document.querySelector('#mini').hidden"),'closed dock');
  assert.equal(await js("document.querySelectorAll('.book').length"),5);
  await click('[data-act=fav]');await click('[data-act=filter][data-id=fav]');
  assert.equal(await js("document.querySelectorAll('.book').length"),1);
  await reload();await exists('#app:not([inert]) .hero-art img');
  assert.equal(await js("document.querySelectorAll('.book').length"),5);
  assert.equal(await js("JSON.stringify(state).includes('test-placeholder')"),false);
  await click('#profile');await js("Array.from(document.querySelectorAll('[data-act=switch-kid]')).find(b=>b.textContent.includes('新听众')).click()");
  assert.equal(await js("document.querySelectorAll('.book').length"),3);
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:true});
  assert.equal(await js("document.documentElement.scrollWidth<=innerWidth"),true);
  assert.equal(await js("document.querySelectorAll('select').length"),0);
  await click('[data-nav=create]');await click('#dialog-actions [type=submit]');
  await exists('#new-story');
  await js("while(state.stories.length<100)state.stories.push(makeStory('名额边界'));");
  await fill('[name=idea]','名额已满仍保留');await click('#new-story [type=submit]');
  assert.match(await js("document.querySelector('#dialog-body').textContent"),/100 个故事/);
  await click('[data-act=dismiss]');
  await js("state.stories=state.stories.slice(0,1);state.stories[0].recordings[0].bytes=100000000;");
  await click('#new-story [type=submit]');assert.match(await js("document.querySelector('#dialog-body').textContent"),/100 MB/);
  await click('[data-act=dismiss]');await click('[data-nav=family]');
  await js("while(state.people.length<20)state.people.push({id:uid(),kind:'成人',name:'边界成员'});");
  await click('[data-act=member]');assert.match(await js("document.querySelector('#notice').textContent"),/20 人/);
  await click('[data-act=guide]');await exists('#guide-family');await click('[data-act=skip-guide]');
  await exists('.hero-art img');await click('[data-nav=family]');await click('[data-act=logout]');await exists('.welcome');
  await send('Page.navigate',{url:site+'#edit/private'});await exists('.welcome');assert.equal(await js("!!document.querySelector('#edit-form')"),false);
  await click('#sign-in');await click('#dialog-actions [type=submit]');await exists('.hero-art img');
  assert.deepEqual(errors,[]);
  console.log('PASS · guest landing/audio, login, five-step onboarding, skip/replay, guest route isolation, draggable mini-player, version change detection, parent unlock, custom picker, create/edit/record/publish, members, child access, persistence, mobile layout, all three family quotas');
  }
  }
} finally {
  await fixture?.close();
  socket?.close();
  const stopped=new Promise(resolve=>{if(child.exitCode!==null)resolve();else child.once('exit',resolve)});
  child.kill();await Promise.race([stopped,sleep(2000)]);
  await rm(profile,{recursive:true,force:true,maxRetries:4,retryDelay:100});
}
