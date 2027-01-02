// Local Chromium only (set CHROME_BIN). Every /app/api request is answered by a mock below:
// no provider, production or paid request is made. CLASSIC_BRAINS_OUTPUT=<dir> also saves screenshots.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
require('tsx/cjs');
const {lengthOptions}=require('../src/clip-length.ts'),{storyForms}=require('../src/one-world.ts');
const read=name=>fs.readFileSync(path.resolve(__dirname,'../src',name),'utf8');
const origin='https://studio.test',draftId='00000000-0000-4000-8000-0000000000c1';
const output=process.env.CLASSIC_BRAINS_OUTPUT;
const full=['low','medium','high','xhigh','max'];
const scripts={'/app/text-video.js':'text-video-ui.js','/app/ugc.js':'ugc-ui.js','/app/social-captions.js':'social-caption-ui.js',
  '/app/trend-search.js':'trend-search-ui.js','/app/parallax.js':'parallax-ui.js'};
const status={llm:true,web_search:true,provider:'openai',model:'gpt-6.3-astra',reasoning:'high',reasoning_levels:['low','medium','high'],
  models:[{id:'gpt-6.3-astra',label:'GPT-6.3 Astra',drawing_default:'xhigh',drawing_levels:full},{id:'gpt-6.2-sol',label:'GPT-6.2 Sol',drawing_default:'high',drawing_levels:['low','medium','high']}],
  model_catalog:{source:'openai',checked_at:'2026-12-17T08:00:00Z'},formats:{},daily_limit:20,drafts_today:0,max_credits:4500,
  creative:{enabled:true,styles:[]}};
function provider(models,{drawingLevels,writingLevels,defaults,key}){
  return {status:'ready',models,checked_at:'2026-12-17T08:00:00Z',levels:drawingLevels,drawing_defaults:defaults,
    writing:{status:'ready',levels:writingLevels},key_name:key,message:''};
}
function catalog(){
  return {providers:{
    openai:provider(['gpt-6.3-astra','gpt-6.2-sol'],{key:'OPENAI_API_KEY',
      drawingLevels:{'gpt-6.3-astra':full,'gpt-6.2-sol':['low','medium','high']},defaults:{'gpt-6.3-astra':'xhigh','gpt-6.2-sol':'high'},
      writingLevels:{'gpt-6.3-astra':full,'gpt-6.2-sol':['low','medium','high']}}),
    anthropic:provider(['claude-opus-5-5'],{key:'ANTHROPIC_API_KEY',
      drawingLevels:{'claude-opus-5-5':[...full,'auto']},defaults:{'claude-opus-5-5':'max'},writingLevels:{'claude-opus-5-5':[...full,'auto']}}),
    gemini:provider(['gemini-3.1-pro-preview'],{key:'GEMINI_API_KEY',
      drawingLevels:{'gemini-3.1-pro-preview':['low','high','auto']},defaults:{'gemini-3.1-pro-preview':'high'},
      writingLevels:{'gemini-3.1-pro-preview':['low','high']}})},
   labels:{'gpt-6.3-astra':'GPT-6.3 Astra','gpt-6.2-sol':'GPT-6.2 Sol','claude-opus-5-5':'Claude Opus 5.5','gemini-3.1-pro-preview':'Gemini 3.1 Pro Preview'},
   pricing:{'gpt-6.3-astra':{input:2.5,output:15,cache_read:.25},'gpt-6.2-sol':{input:1.25,output:10,cache_read:.125},
     'claude-opus-5-5':{input:4,output:20,cache_read:.2,cache_write:5}},
   limits:{max_input_tokens:1200000,max_turns:48,max_output_tokens:{openai:{writing:24000,drawing:16000},anthropic:{writing:20000,drawing:20000},gemini:{writing:24000,drawing:32000}}},
   usd_to_thb:34,research:{provider:'openai',web_search:true,firecrawl_credit_limit:25}};
}
// What motion-api answers for the maxima above.
const clipLengths=lengthOptions({...catalog().limits,max_credits:status.max_credits});
const sceneModels={openai:{status:'ready',levels:{'gpt-6.3-astra':full},drawing_defaults:{'gpt-6.3-astra':'xhigh'},writing:{status:'ready',levels:{'gpt-6.3-astra':full}}}};
const savedDraft={id:draftId,status:'ready',topic:'คนชื่อกร ใครจ่ายบิล?',model:'claude-opus-5-5',reasoning:'high',note:'',
  draft:{title_th:'คนชื่อกร ใครจ่ายบิล?'},storyboard:{script:[{id:'one',text:'คนชื่อกร กินข้าวด้วยกัน'}]},
  creative:{engine:'classic',drawing_reasoning:'max',settings:{mode:'auto',locked:false,max_usd:3},
    classic_brains:{version:1,mode:'separate',writing:{provider:'anthropic',model:'claude-opus-5-5',reasoning:'high'},drawing:{provider:'openai',model:'gpt-6.3-astra',reasoning:'max'}},
    selection:{selected:{id:'rubber-hose',score:.9,reasons:['เหมาะกับเรื่อง'],confidence:.9},alternatives:[],low_confidence:false,
      plan:{identity:{palette:['#123456'],direction:'การ์ตูน'},scenes:[{seg:'one',objective:'เปิดเรื่อง',sound:{decision:'effects',cues:[]}}]}}},
  // The server's StageUsage list (classic-brains.ts addStage): one entry per stage and brain, in the order first used.
  usage:{stages:[
    stage('writing','anthropic','claude-opus-5-5','high',{input_tokens:30000,output_tokens:5000,cache_read_input_tokens:1000,cache_creation_input_tokens:2000,turns:4}),
    stage('research','openai','gpt-6.3-astra','medium',{input_tokens:12000,output_tokens:900,cache_read_input_tokens:4000,turns:3}),
    stage('drawing','openai','gpt-6.2-sol','high',{input_tokens:8000,output_tokens:3000,turns:1}),
    stage('drawing','openai','gpt-6.3-astra','max',{input_tokens:52000,output_tokens:21000,turns:6})]}};
function stage(name,provider,model,reasoning,tokens){
  return {stage:name,provider,model,reasoning,input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0,
    turns:0,receipts:[],usd_estimate:0,unpriced_turns:0,...tokens};
}
const quote={revision:'r1',quote_hash:'q1',known_total_usd:0,unknown:['narration'],items:[],
  classic_approval:{available:true,max_usd:3,allocations:{narration:3},unknown_ack_required:true,style_ack_required:false},
  costs:{usd:.1,estimated_usd:.1,actual_usd:0,recorded_usd:.1,next_usd:0,partial:true,lines:[
    {phase:'recorded',category:'research',model:'gpt-6.3-astra',basis:'estimate',usd:.04,units:16900,unit:'โทเค็น'},
    {phase:'recorded',category:'writing',model:'claude-opus-5-5',basis:'estimate',usd:.06,units:38000,unit:'โทเค็น'},
    {phase:'recorded',category:'drawing',model:'gpt-6.3-astra',basis:'unknown',usd:null,units:73000,unit:'โทเค็น'},
    {phase:'recorded',category:'repair',model:'gpt-6.3-astra',basis:'actual',usd:0,units:10,unit:'โทเค็น'}]}};

async function open(browser,{width=1440,height=1000,state}){
  const context=await browser.newContext({viewport:{width,height},deviceScaleFactor:output?2:1,reducedMotion:'reduce'});
  state.contexts.push(context);
  const page=await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>state.errors.push(e.message));
  page.on('dialog',d=>d.accept());
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname,method=req.method();
    if(url.origin!==origin)return route.abort();
    if(p==='/app')return route.fulfill({contentType:'text/html',body:state.html||read('ui.html')});
    if(scripts[p])return route.fulfill({contentType:'application/javascript',body:read(scripts[p])});
    if(!p.startsWith('/app/api/'))return route.abort();
    const body=req.postData()?JSON.parse(req.postData()):undefined;
    state.requests.push({method,path:p,search:url.search,body,key:req.headers()['idempotency-key']});
    const reply=(json,code=200)=>route.fulfill({status:code,json});
    const answer=await state.answer?.(method,p,body);
    if(answer)return reply(...answer);
    if(p==='/app/api/me')return reply({ui_enabled:true,authed:true});
    if(p==='/app/api/studio/status')return reply(state.status||status);
    if(p==='/app/api/studio/brain-models')return state.catalogDown?reply({error:'ตรวจรายชื่อโมเดลไม่สำเร็จ'},503):reply(state.catalog(url.searchParams.get('refresh')==='1'));
    if(p==='/app/api/creative/scene-models')return reply(sceneModels);
    if(p==='/app/api/studio/drafts'){
      const order=method==='POST'?state.orders?.shift():null;
      if(order==='login ended')return reply({error:'unauthorized'},401);
      if(order==='no answer')return route.abort();
      if(order==='internal error')return reply({error:'internal error'},500);
      return method==='POST'?reply({id:draftId},201):reply({drafts:[]});
    }
    if(p==='/app/api/studio/drafts/'+draftId+'/rewrite')return reply({id:draftId},201);
    if(p==='/app/api/studio/drafts/'+draftId)return reply(state.draft||{id:draftId,status:'queued',topic:'ทดสอบ',log:[],usage:{},creative:{engine:'classic'}});
    if(p==='/app/api/creative/'+draftId+'/estimate')return reply(quote);
    if(p==='/app/api/episodes')return reply({counts:{},episodes:[]});
    if(p==='/app/api/studio/characters')return reply({characters:[]});
    return reply({});
  });
  await page.goto(origin+'/app');
  return {page,context};
}
const tests=[];
const test=(name,fn)=>tests.push({name,fn});
function newState(extra={}){return {requests:[],errors:[],contexts:[],catalog:()=>catalog(),...extra};}
async function until(check,message){
  for(let i=0;i<100;i++){if(await check())return;await new Promise(r=>setTimeout(r,50));}
  throw Error('Timed out: '+message);
}
function controls(page){
  const box=page.locator('.classic-brains');
  const by=name=>box.getByLabel(name,{exact:true});
  return {box,mode:by('การใช้โมเดล Classic'),
    writer:{provider:by('ผู้ให้บริการสมองเขียนบท'),model:by('โมเดลสมองเขียนบท'),level:by('ระดับการคิดสมองเขียนบท')},
    drawer:{provider:by('ผู้ให้บริการสมองวาดฉาก'),model:by('โมเดลสมองวาดฉาก'),level:by('ระดับการคิดสมองวาดฉาก')},
    refresh:box.getByRole('button',{name:'อัปเดตรายชื่อโมเดล',exact:true}),
    summary:page.locator('.composer > .brain-summary'),start:page.getByRole('button',{name:'เริ่มค้นและเขียน',exact:true})};
}
async function ready(page){
  const c=controls(page);
  await c.writer.model.locator('option:enabled').first().waitFor({state:'attached'});
  await page.waitForFunction(()=>!document.querySelector('.classic-brains select')?.disabled);
  return c;
}
// Playwright reports an <option> inside a <label> as enabled, so read the DOM property.
const off=option=>option.evaluate(n=>n.disabled);
const values=select=>select.locator('option').evaluateAll(nodes=>nodes.map(n=>n.value));
const texts=select=>select.locator('option').evaluateAll(nodes=>nodes.map(n=>n.textContent));
const drafts=state=>state.requests.filter(r=>r.method==='POST'&&r.path==='/app/api/studio/drafts');
async function start(page,state,topic='คนชื่อกร ใครจ่ายบิล'){
  await page.getByLabel('หัวข้อเรื่อง',{exact:true}).fill(topic);
  await controls(page).start.click();
  await page.waitForFunction(()=>document.querySelector('.drawer'));
  const sent=drafts(state);
  assert.equal(sent.length,1);
  assert.match(sent[0].key,/^[0-9a-f-]{36}$/);
  return sent[0].body;
}
async function noOverflow(page){
  const result=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.classic-brains,.classic-brains .lemo-brain,.brain-summary,.spend-cap,.brain-spend,.composer')]
    .filter(n=>n.getClientRects().length).map(n=>({name:n.className||n.tagName,scroll:n.scrollWidth,client:n.clientWidth})));
  for(const n of result)assert.ok(n.scroll<=n.client+1,JSON.stringify(n));
}
// The panel and the summary sit far apart in the composer; save them stacked in one image.
async function capture(page,browser,file){
  // A viewport as tall as the page keeps the fixed mobile navigation off both elements.
  const size=page.viewportSize(),shots=[];
  await page.setViewportSize({width:size.width,height:await page.evaluate(()=>document.documentElement.scrollHeight+200)});
  for(const selector of ['.composer > .brain-panel','.composer > .brain-summary','.composer > .spend-cap']){
    const node=page.locator(selector);
    await node.scrollIntoViewIfNeeded();
    const box=await node.boundingBox();
    shots.push({width:box.width,data:(await node.screenshot({animations:'disabled'})).toString('base64')});
  }
  const width=Math.ceil(Math.max(...shots.map(s=>s.width)))+24;
  const sheet=await browser.newPage({viewport:{width,height:400},deviceScaleFactor:2});
  await sheet.setContent('<body style="margin:0;padding:12px;background:#E9EBE6;display:grid;gap:12px">'+
    shots.map(s=>'<img style="width:'+s.width+'px;display:block" src="data:image/png;base64,'+s.data+'">').join('')+'</body>');
  await sheet.locator('body').screenshot({path:path.join(output,file)});
  await sheet.close();
  await page.setViewportSize(size);
}

test('Linked default mirrors the writer, keeps each reasoning level independent and summarises a ceiling',async({browser,state})=>{
  const {page}=await open(browser,{state});
  const c=await ready(page);
  assert.equal(await c.mode.inputValue(),'linked');
  assert.deepEqual(await values(c.writer.provider),['openai','anthropic','gemini']);
  assert.equal(await off(c.writer.provider.locator('option[value=gemini]')),false);
  assert.deepEqual([await c.writer.provider.inputValue(),await c.writer.model.inputValue(),await c.writer.level.inputValue()],['openai','gpt-6.3-astra','high']);
  assert.deepEqual(await texts(c.writer.model),['GPT-6.3 Astra','GPT-6.2 Sol']);
  assert.equal(await c.drawer.provider.isVisible(),false);
  assert.equal(await c.box.locator('.lemo-picked:visible').innerText(),'OpenAI · GPT-6.3 Astra');
  assert.deepEqual(await values(c.drawer.level),full);
  assert.deepEqual(await texts(c.drawer.level),['Low','Medium','High','XHigh','Max']);
  assert.equal(await c.drawer.level.inputValue(),'xhigh');
  await c.writer.level.selectOption('medium');
  assert.equal(await c.drawer.level.inputValue(),'xhigh');
  await c.drawer.level.selectOption('max');
  assert.equal(await c.writer.level.inputValue(),'medium');
  assert.equal(await c.summary.locator('.brain-line').innerText(),'สมองเขียนบท OpenAI · GPT-6.3 Astra · Medium / สมองวาดฉาก OpenAI · GPT-6.3 Astra · Max');
  const summary=await c.summary.innerText();
  // 1.2M input at $2.50/1M + 48 × 24k writing and 48 × 16k drawing output at $15/1M.
  assert.match(summary,/เพดานค่า LLM ของสมองเขียนบทและสมองวาดฉาก ตามงบโทเค็นของร่างนี้ \$31\.80 · ฿1,081\.20/);
  assert.match(summary,/ไม่ใช่ประมาณการค่าใช้จริง/);
  assert.match(summary,/ไม่รวมคำขอค้นข้อมูลและตรวจแหล่งที่มาด้วย OpenAI/);
  assert.doesNotMatch(summary,/โปรโมชัน/);
  assert.match(await c.box.innerText(),/ค้นข้อมูลด้วย OpenAI Web Search แล้วสรุปหลักฐาน เขียนบทพากย์ไทย และวางสตอรีบอร์ด/);
  assert.match(await c.box.innerText(),/Firecrawl ไม่เกิน 25 เครดิต/);
  assert.match(await c.box.innerText(),/เขียนโค้ดวาดตัวละคร ฉาก และแอนิเมชัน รวมถึงซ่อมฉากที่ไม่ผ่าน/);
  assert.deepEqual(await c.box.locator('.lemo-brain > strong').evaluateAll(n=>n.map(x=>[x.textContent,getComputedStyle(x).color])),
    [['สมองเขียนบท','rgb(168, 67, 47)'],['สมองวาดฉาก','rgb(168, 67, 47)']]);
  assert.match(await page.locator('.composer').innerText(),/ตัวอย่างใช้ OpenAI · GPT-6.3 Astra · Medium/);
  // An explicit drawing level is kept, not replaced, when the linked model cannot use it.
  await c.writer.model.selectOption('gpt-6.2-sol');
  assert.equal(await c.drawer.level.inputValue(),'max');
  assert.equal(await c.drawer.level.locator('option[value=max]').innerText(),'Max · ใช้ไม่ได้');
  assert.match(await c.summary.innerText(),/ยังเริ่มไม่ได้: สมองวาดฉาก ไม่รองรับระดับ Max กรุณาเลือกใหม่/);
  await page.getByLabel('หัวข้อเรื่อง',{exact:true}).fill('คนชื่อกร ใครจ่ายบิล');
  await c.start.click();
  await page.locator('.composer > .err').getByText(/ไม่รองรับระดับ Max/).waitFor();
  assert.equal(drafts(state).length,0);
  assert.deepEqual(await values(c.drawer.level),['max','low','medium','high']);
  await c.drawer.level.selectOption('high');
  assert.equal(await c.summary.locator('.err').isVisible(),false);
  const body=await start(page,state);
  assert.deepEqual(body.classic_brains,{mode:'linked',writing:{provider:'openai',model:'gpt-6.2-sol',reasoning:'medium'},drawing:{provider:'openai',model:'gpt-6.2-sol',reasoning:'high'}});
  assert.equal(body.model,'gpt-6.2-sol');assert.equal(body.reasoning,'medium');assert.equal(body.drawing_reasoning,'high');
  assert.deepEqual(body.creative,{engine:'classic',tts_model:'eleven_v4',sfx_model:'eleven_text_to_sound_v3',mode:'auto'});
});

test('Separate mode sends a Claude writer and Gemini drawer exactly, with prices or a missing-price notice',async({browser,state})=>{
  const {page}=await open(browser,{state});
  const c=await ready(page);
  await c.mode.selectOption('separate');
  await c.writer.provider.selectOption('anthropic');
  assert.equal(await c.writer.model.inputValue(),'claude-opus-5-5');
  assert.equal(await c.writer.level.inputValue(),'medium');
  assert.deepEqual(await values(c.writer.level),[...full,'auto']);
  await c.writer.level.selectOption('high');
  await c.drawer.provider.selectOption('anthropic');
  assert.equal(await c.drawer.level.inputValue(),'max');
  let summary=await c.summary.innerText();
  // 1.2M input at the $5/1M cache-write rate + 2 × 48 × 20k output at $20/1M.
  assert.match(summary,/เพดานค่า LLM ของสมองเขียนบทและสมองวาดฉาก ตามงบโทเค็นของร่างนี้ \$44\.40 · ฿1,509\.60/);
  assert.match(summary,/ไม่หักเครดิตโปรโมชันของ Claude/);
  await c.drawer.provider.selectOption('gemini');
  assert.equal(await c.drawer.model.inputValue(),'gemini-3.1-pro-preview');
  assert.deepEqual(await values(c.drawer.level),['low','high','auto']);
  assert.deepEqual(await texts(c.drawer.level),['Low','High','Auto · ค่าเริ่มต้นของผู้ให้บริการ']);
  assert.equal(await c.drawer.level.inputValue(),'high');
  await c.drawer.level.selectOption('auto');
  assert.equal(await c.writer.level.inputValue(),'high');
  assert.equal(await c.summary.locator('.brain-line').innerText(),'สมองเขียนบท Claude · Opus 5.5 · High / สมองวาดฉาก Gemini · Gemini 3.1 Pro Preview · Auto');
  summary=await c.summary.innerText();
  assert.match(summary,/ยังไม่มีราคาอ้างอิงของ Gemini 3\.1 Pro Preview/);
  assert.doesNotMatch(summary,/\$/);
  assert.match(await page.locator('.composer').innerText(),/ตัวอย่างใช้ OpenAI · GPT-6.3 Astra · High \(ตัวอย่างการเล่ารองรับเฉพาะ OpenAI\)/);
  const body=await start(page,state);
  assert.deepEqual(body.classic_brains,{mode:'separate',writing:{provider:'anthropic',model:'claude-opus-5-5',reasoning:'high'},
    drawing:{provider:'gemini',model:'gemini-3.1-pro-preview',reasoning:'auto'}});
  assert.equal(body.model,'claude-opus-5-5');assert.equal(body.reasoning,'high');assert.equal(body.drawing_reasoning,'auto');
});

test('The ceiling uses the dearer long-request rates of a tiered price, and a null price is shown as missing',async({browser,state})=>{
  // The server's price card for a tiered model (modelPricing in clip-costs.ts) carries the rates above 200k tokens.
  state.catalog=()=>{const data=catalog();
    data.pricing['gemini-3.1-pro-preview']={input:2,output:12,cache_read:.2,cache_write:null,above_tokens:200000,above:{input:4,output:18,cache_read:.4}};
    data.pricing['gpt-6.2-sol']=null;return data;};
  const {page}=await open(browser,{state});
  const c=await ready(page);
  await c.writer.provider.selectOption('gemini');
  assert.equal(await c.drawer.model.inputValue(),'gemini-3.1-pro-preview');
  let summary=await c.summary.innerText();
  // 1.2M input at $4/1M + 48 × 24k writing and 48 × 32k drawing output at $18/1M, not the lower $2/$12.
  assert.match(summary,/เพดานค่า LLM ของสมองเขียนบทและสมองวาดฉาก ตามงบโทเค็นของร่างนี้ \$53\.184 · ฿1,808\.26/);
  assert.match(summary,/\(\$4\/1M\).*\(\$18\/1M\).*\(\$18\/1M\)/s);
  await c.writer.provider.selectOption('openai');
  await c.writer.model.selectOption('gpt-6.2-sol');
  summary=await c.summary.innerText();
  assert.match(summary,/ยังไม่มีราคาอ้างอิงของ GPT-6\.2 Sol/);
  assert.doesNotMatch(summary,/\$/);
});

test('Unset and unavailable providers are disabled with Thai reasons and the update button refreshes without resetting choices',async({browser,state})=>{
  let refreshed=false;
  state.catalog=refresh=>{
    if(refresh)refreshed=true;
    const data=catalog();
    data.providers.gemini={status:'unset',models:[],levels:{},key_name:'GEMINI_API_KEY',message:'ยังไม่ได้ตั้งค่า GEMINI_API_KEY บน motion-api'};
    if(!refreshed)data.providers.anthropic={status:'unavailable',models:[],levels:{},key_name:'ANTHROPIC_API_KEY',checked_at:null,message:'ตรวจรายชื่อโมเดลของ Anthropic ไม่สำเร็จ'};
    return data;
  };
  const {page}=await open(browser,{state});
  const c=await ready(page);
  await c.mode.selectOption('separate');
  for(const select of [c.writer.provider,c.drawer.provider]){
    assert.equal(await off(select.locator('option[value=anthropic]')),true);
    assert.equal(await select.locator('option[value=anthropic]').innerText(),'Claude · ใช้ไม่ได้ชั่วคราว');
    assert.equal(await off(select.locator('option[value=gemini]')),true);
    assert.equal(await select.locator('option[value=gemini]').innerText(),'Gemini · ยังไม่ได้ตั้งค่า');
  }
  const notes=await c.box.locator('.brain-status').innerText();
  assert.match(notes,/Gemini: ยังไม่ได้ตั้งค่า GEMINI_API_KEY บน motion-api/);
  assert.match(notes,/Claude: ตรวจรายชื่อโมเดลของ Anthropic ไม่สำเร็จ · กด “อัปเดตรายชื่อโมเดล” เพื่อตรวจอีกครั้ง/);
  assert.doesNotMatch(notes.split('\n').find(x=>x.startsWith('Gemini')),/อัปเดตรายชื่อโมเดล/);
  await c.writer.level.selectOption('low');
  await c.drawer.level.selectOption('max');
  const before=state.requests.filter(r=>r.path==='/app/api/studio/brain-models').length;
  await c.refresh.click();
  await c.writer.provider.locator('option[value=anthropic]:enabled').waitFor({state:'attached'});
  const catalogs=state.requests.filter(r=>r.path==='/app/api/studio/brain-models');
  assert.equal(catalogs.length,before+1);assert.equal(catalogs.at(-1).search,'?refresh=1');
  assert.deepEqual([await c.writer.level.inputValue(),await c.drawer.level.inputValue()],['low','max']);
  assert.doesNotMatch(await c.box.locator('.brain-status').innerText(),/Claude:/);
  assert.equal(drafts(state).length,0);
});

test('Choices persist across reload, are never replaced by defaults and an unavailable saved model blocks the start',async({browser,state})=>{
  const {page}=await open(browser,{state});
  let c=await ready(page);
  await page.evaluate(()=>localStorage.setItem('ms.ai',JSON.stringify({version:2,model:'gpt-6.2-sol',reasoning:'low'})));
  await c.mode.selectOption('separate');
  await c.writer.provider.selectOption('anthropic');await c.writer.level.selectOption('xhigh');
  await c.drawer.provider.selectOption('gemini');await c.drawer.level.selectOption('low');
  const expected={version:1,mode:'separate',writing:{provider:'anthropic',model:'claude-opus-5-5',reasoning:'xhigh'},drawing:{provider:'gemini',model:'gemini-3.1-pro-preview',reasoning:'low'}};
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('ms.classic.brains'))),expected);
  // A different server default must not replace the saved pair.
  state.status={...status,model:'gpt-6.2-sol',reasoning:'low'};
  await page.reload();
  c=await ready(page);
  assert.equal(await c.mode.inputValue(),'separate');
  assert.deepEqual(await Promise.all([c.writer.provider,c.writer.model,c.writer.level,c.drawer.provider,c.drawer.model,c.drawer.level].map(x=>x.inputValue())),
    ['anthropic','claude-opus-5-5','xhigh','gemini','gemini-3.1-pro-preview','low']);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('ms.ai'))),{version:2,model:'gpt-6.2-sol',reasoning:'low'});
  // The saved Gemini drawer becomes unavailable: keep it visible and block the start.
  state.catalog=()=>{const data=catalog();data.providers.gemini={status:'unavailable',models:[],levels:{},message:'ตรวจรายชื่อโมเดลของ Gemini ไม่สำเร็จ'};return data;};
  await page.reload();
  c=controls(page);
  await page.getByText(/ยังเริ่มไม่ได้: สมองวาดฉาก · Gemini 3\.1 Pro Preview ใช้ไม่ได้ กรุณาเลือกใหม่/).waitFor();
  assert.equal(await c.drawer.provider.inputValue(),'gemini');
  assert.equal(await c.drawer.model.inputValue(),'gemini-3.1-pro-preview');
  assert.equal(await c.drawer.model.locator('option:checked').innerText(),'Gemini 3.1 Pro Preview · ใช้ไม่ได้');
  assert.equal(await c.drawer.model.isDisabled(),true);
  await page.getByLabel('หัวข้อเรื่อง',{exact:true}).fill('คนชื่อกร ใครจ่ายบิล');
  await c.start.click();
  await page.locator('.composer > .err').getByText(/Gemini 3\.1 Pro Preview ใช้ไม่ได้/).waitFor();
  assert.equal(drafts(state).length,0);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('ms.classic.brains'))),expected);
});

test('Lemo keeps its own brain picker and the same request body without Classic fields',async({browser,state})=>{
  const {page}=await open(browser,{state});
  await ready(page);
  await page.getByLabel('Rendering engine',{exact:true}).selectOption('lemo');
  assert.equal(await page.locator('.classic-brains').isVisible(),false);
  assert.equal(await page.locator('.composer > .brain-summary').isVisible(),false);
  const lemo=page.locator('.composer .lemo-pair');
  await lemo.getByLabel('โมเดลเขียนบท',{exact:true}).locator('option[value="gpt-6.3-astra"]').waitFor({state:'attached'});
  await page.waitForFunction(()=>!document.querySelector('.composer .lemo-pair select').disabled);
  assert.equal(await lemo.getByRole('button',{name:'อัปเดตโมเดล',exact:true}).count(),1);
  await lemo.getByLabel('ระดับการคิดเขียนฉาก',{exact:true}).selectOption('max');
  const body=await start(page,state);
  assert.deepEqual(Object.keys(body),['topic','topic_selection','creative','story_mode','source_text','narration_style','narration_custom',
    'recurring_character','presenter_kind','note','auto_produce','model','reasoning','characters','style','music_mode']);
  assert.deepEqual(body.creative,{engine:'lemo',tts_model:'eleven_v4',sfx_model:'eleven_text_to_sound_v3',brain_mode:'linked',
    writing_brain:{provider:'openai',model:'gpt-6.3-astra',reasoning:'high'},scene_brain:{provider:'openai',model:'gpt-6.3-astra',reasoning:'max'},mode:'auto',max_usd:10});
  assert.equal(body.model,'gpt-6.3-astra');assert.equal(body.reasoning,'high');
  assert.equal(state.requests.filter(r=>r.path==='/app/api/creative/scene-models').length,1);
});

test('A saved Classic draft opened without a brain catalog shows model names from the draft, not raw ids',async({browser,state})=>{
  // Production opened the smoke-test draft before the catalog answered: "Claude · claude-sonnet-5-5 · High".
  state.catalogDown=true;
  state.draft={...savedDraft,brain_labels:{'claude-opus-5-5':'Claude Opus 5.5','gpt-6.3-astra':'GPT-6.3 Astra','gpt-6.2-sol':'GPT-6.2 Sol'}};
  const {page}=await open(browser,{width:390,height:844,state});
  await until(()=>state.requests.some(r=>r.path==='/app/api/studio/brain-models'),'catalog request');
  await page.evaluate(id=>openDraft(id),draftId);
  const summary=page.locator('.drawer .lemo-summary');
  await summary.waitFor();
  assert.match(await summary.innerText(),/สมองเขียนบท\s*Claude · Opus 5\.5 · High\s*สมองวาดฉาก\s*OpenAI · GPT-6\.3 Astra · Max/);
  await summary.getByText('การใช้โทเค็นแยกตามขั้นตอน').click();
  assert.match(await summary.locator('.brain-usage').innerText(),/วาดฉากด้วยโค้ด · OpenAI · GPT-6\.2 Sol · High/);
});

test('A saved Classic draft shows both brains, stage usage, distinct estimate and unpriced lines; only a failed draft offers a brain change, after confirmation',async({browser,state})=>{
  state.draft=savedDraft;
  const {page}=await open(browser,{width:390,height:844,state});
  await ready(page);
  await page.evaluate(id=>openDraft(id),draftId);
  const drawer=page.locator('.drawer');
  await drawer.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();
  const summary=drawer.locator('.lemo-summary');
  assert.match(await summary.innerText(),/สมองเขียนบท\s*Claude · Opus 5\.5 · High\s*สมองวาดฉาก\s*OpenAI · GPT-6\.3 Astra · Max/);
  await summary.getByText('การใช้โทเค็นแยกตามขั้นตอน').click();
  const usage=await summary.locator('.brain-usage').innerText();
  assert.match(usage,/สรุปหลักฐานค้นคว้า · OpenAI · GPT-6\.3 Astra · Medium · โทเค็นเข้า 12,000 \(อ่านแคช 4,000 · เขียนแคช 0\) · ออก 900 · 3 รอบ/);
  assert.match(usage,/วาดฉากด้วยโค้ด · OpenAI · GPT-6\.3 Astra · Max/);
  // Pipeline order, and a stage run by two brains lists both.
  assert.deepEqual((await summary.locator('.brain-usage li b').allInnerTexts()),
    ['สรุปหลักฐานค้นคว้า','เขียนบทและสตอรีบอร์ด','วาดฉากด้วยโค้ด','วาดฉากด้วยโค้ด']);
  assert.match(usage,/วาดฉากด้วยโค้ด · OpenAI · GPT-6\.2 Sol · High · โทเค็นเข้า 8,000 \(อ่านแคช 0 · เขียนแคช 0\) · ออก 3,000 · 1 รอบ/);
  const costs=await drawer.locator('.clip-cost').innerText();
  for(const label of ['LLM · สรุปหลักฐานค้นคว้า','LLM · เขียนบทและสตอรีบอร์ด','LLM · วาดด้วยโค้ด','LLM · ซ่อมฉาก'])assert.ok(costs.includes(label),label);
  assert.match(costs,/≈ \$0\.04 · ฿1\.36\s*ประมาณการ/);
  assert.match(costs,/ยังยืนยันราคาไม่ได้\s*ยังไม่รวมในยอด/);
  assert.match(costs,/\$0\.00 · ฿0\.00\s*ยืนยันแล้ว/);
  // A ready draft has no remaining work, so it offers no brain change (a change would rerun the whole draft).
  assert.equal(await drawer.locator('details.brain-change').count(),0);
  // A failed draft with saved work offers it for the remaining work.
  state.draft={...savedDraft,status:'failed',job_id:null};
  await page.reload();
  await ready(page);
  await page.evaluate(id=>openDraft(id),draftId);
  const change=drawer.locator('details.brain-change');
  await change.waitFor();
  await change.locator('summary').click();
  const box=change.locator('.classic-brains');
  await box.getByLabel('ระดับการคิดสมองวาดฉาก',{exact:true}).locator('option[value=max]:enabled').waitFor({state:'attached'});
  assert.equal(await box.getByLabel('การใช้โมเดล Classic',{exact:true}).inputValue(),'separate');
  assert.equal(await box.getByLabel('ผู้ให้บริการสมองเขียนบท',{exact:true}).inputValue(),'anthropic');
  await change.getByRole('button',{name:'ตรวจสมองใหม่',exact:true}).click();
  await change.getByText('สมองที่เลือกเหมือนเดิม ไม่ต้องเปลี่ยน').waitFor();
  await box.getByLabel('ระดับการคิดสมองวาดฉาก',{exact:true}).selectOption('high');
  assert.equal(state.requests.filter(r=>r.path.endsWith('/rewrite')).length,0);
  await change.getByRole('button',{name:'ตรวจสมองใหม่',exact:true}).click();
  assert.match(await change.locator('.brain-summary[role=status]').innerText(),/เดิม สมองเขียนบท Claude · Opus 5\.5 · High \/ สมองวาดฉาก OpenAI · GPT-6\.3 Astra · Max\s*ใหม่ สมองเขียนบท Claude · Opus 5\.5 · High \/ สมองวาดฉาก OpenAI · GPT-6\.3 Astra · High/);
  assert.equal(state.requests.filter(r=>r.path.endsWith('/rewrite')).length,0);
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  await change.getByRole('button',{name:'ยืนยันเปลี่ยนสมอง',exact:true}).click();
  await until(()=>state.requests.some(r=>r.path.endsWith('/rewrite')),'rewrite request');
  const rewrites=state.requests.filter(r=>r.path.endsWith('/rewrite'));
  assert.equal(rewrites.length,1);
  assert.deepEqual(rewrites[0].body,{note:'',confirm_brain_change:true,
    classic_brains:{mode:'separate',writing:{provider:'anthropic',model:'claude-opus-5-5',reasoning:'high'},drawing:{provider:'openai',model:'gpt-6.3-astra',reasoning:'high'}}});
});

test('An optional spend cap is sent as typed with its baht amount; a blank cap sends none',async({browser,state})=>{
  const {page}=await open(browser,{width:390,height:844,state});
  await ready(page);
  const cap=page.getByLabel('เพดานค่าใช้จ่ายของร่างนี้ (USD)',{exact:true});
  assert.match(await page.locator('.spend-cap').innerText(),/ไม่บังคับ · รวมค้นข้อมูล เขียนบท วาดฉาก ซ่อมฉาก ลองใหม่และเขียนใหม่ของร่างนี้/);
  await cap.fill('5');
  await page.locator('.spend-cap').getByText('≈ ฿170',{exact:true}).waitFor();
  await noOverflow(page);
  // The tab is drawn anew when the owner has thrown another draft away, or comes back to it. The cap stays, like the topic.
  await page.evaluate(()=>{document.querySelector('.composer').dataset.before='yes';return load();});
  await page.locator('.composer:not([data-before])').waitFor();
  await ready(page);
  await page.locator('.spend-cap').getByText('≈ ฿170',{exact:true}).waitFor();
  const body=await start(page,state);
  assert.equal(body.spend_cap_usd,'5');
  assert.equal(body.auto_produce,false);
  assert.equal(await cap.inputValue(),'','the cap belonged to that order');
  const blank=newState();
  const other=await open(browser,{state:blank});
  await ready(other.page);
  assert.equal('spend_cap_usd' in await start(other.page,blank),false);
  for(const context of blank.contexts)await context.close();
});

const unanswered='ยังไม่ได้คำตอบจากระบบ กดอีกครั้งเพื่อตรวจคำสั่งเดิม ระบบจะไม่สร้างงานซ้ำ';
test('An order that the ended login refused goes out as the form says at the next press, and one without an answer as it was',async({browser,state})=>{
  state.orders=['login ended','login ended'];
  const {page}=await open(browser,{state});
  const topic=page.getByLabel('หัวข้อเรื่อง',{exact:true}),order=async text=>{await ready(page);await topic.fill(text);await controls(page).start.click();};
  const login=async()=>{const word=page.getByLabel('รหัสผ่าน');await word.fill('test-only');await page.getByRole('button',{name:'เข้าสู่ระบบ'}).click();await word.waitFor({state:'detached'});};
  // Everything that was typed and chosen is still there after the password, so the same button sends the same order.
  await ready(page);
  await page.getByLabel('เพดานค่าใช้จ่ายของร่างนี้ (USD)',{exact:true}).fill('3');
  await page.getByLabel('โมเดลเสียง',{exact:true}).selectOption('eleven_v3');
  await page.getByLabel('ใช้ตัวละครหลักเดียวกันทุกฉาก',{exact:true}).check();
  await order('แมวบนดวงจันทร์');
  await login();
  await page.getByText('คำสั่งล่าสุดยังไม่ได้ทำ เพราะการเข้าสู่ระบบหมดอายุ กดอีกครั้งได้เลย').waitFor();
  await controls(page).start.click();
  await login();
  await order('ปลาในทะเลลึก');
  await page.getByRole('dialog').getByRole('button',{name:'ปิด'}).click();
  const [refused,same,sent]=drafts(state);
  assert.deepEqual([refused.body.topic,refused.body.spend_cap_usd,refused.body.creative.tts_model,refused.body.recurring_character],['แมวบนดวงจันทร์','3','eleven_v3',true]);
  assert.deepEqual([same.body,sent.body],[refused.body,{...refused.body,topic:'ปลาในทะเลลึก'}]);
  assert.equal(new Set([refused.key,same.key,sent.key]).size,3);
  // The order without an answer may have been stored, and so may one that ended in a fault of the server.
  // The login that ended after it says nothing about that.
  for(const lost of ['no answer','internal error']){
    const before=drafts(state).length;
    state.orders=[lost,'login ended'];
    await order('ช้างในสวน');
    await page.getByText(unanswered,{exact:true}).waitFor();
    await order('นกบนฟ้า');
    await login();
    await order('นกบนฟ้า');
    await page.getByRole('dialog').getByRole('button',{name:'ปิด'}).click();
    const [first,...repeated]=drafts(state).slice(before);
    assert.equal(first.body.topic,'ช้างในสวน');
    assert.deepEqual(repeated.map(r=>[r.key,r.body]),[[first.key,first.body],[first.key,first.body]],lost);
  }
});

test('Topics and an example of the telling: the next press sends what the ended login refused, the password does not',async({browser,state})=>{
  // The page first asks for the request that it may have sent before, and sends it when the service does not know it.
  state.status={...status,ai_suggestions:true};
  let ended,job={status:'failed',error:'ตัวแทนของผู้ให้บริการ'};
  const known=new Map(),path=/^\/app\/api\/studio\/(?:topic-suggestions|narration-previews)(?:\/([0-9a-f-]{36}))?(\/resume)?$/;
  state.answer=(method,p,body)=>{
    const [here,asked,resume]=path.exec(p)||[],id=asked||body?.request_id;
    if(!here)return;
    if(ended===(resume?'resume':method)){ended=null;return [{error:'unauthorized'},401];}
    if(method==='POST')known.set(id,resume?{status:'failed',error:'ตัวแทนตรวจคำขอเดิมแล้ว'}:job);
    return known.has(id)?[{id,...known.get(id)}]:[{error:'not found'},404];
  };
  const {page}=await open(browser,{state});await ready(page);
  const login=async()=>{const word=page.getByLabel('รหัสผ่าน');await word.fill('test-only');await page.getByRole('button',{name:'เข้าสู่ระบบ'}).click();await word.waitFor({state:'detached'});};
  const refused=page.getByText('คำสั่งล่าสุดยังไม่ได้ทำ เพราะการเข้าสู่ระบบหมดอายุ กดอีกครั้งได้เลย'),topic=page.getByLabel('หัวข้อเรื่อง',{exact:true});
  await page.evaluate(()=>{for(const box of document.querySelectorAll('.composer details'))box.open=true;});
  for(const [name,kind] of [[/^(AI สุ่มหัวข้อ|สุ่มหัวข้อใหม่)$/,'topic-suggestions'],[/^ดูตัวอย่างการเล่า$/,'narration-previews']]){
    const button=page.getByRole('button',{name}),requests=()=>state.requests.filter(r=>r.path.includes(kind)),sent=()=>requests().filter(r=>r.method==='POST').map(r=>r.body.topic);
    const press=async(text,when)=>{ended=when;await topic.fill(text);await button.click();if(when){await login();await refused.waitFor();}else await page.getByText('ตัวแทนของผู้ให้บริการ').waitFor();};
    await press('แมวครองเมือง','GET');
    await page.waitForTimeout(100);
    assert.deepEqual(sent(),[],'nothing is sent by the password');
    await press('ปลาในทะเลลึก','POST');
    await press('ช้างในสวน');
    assert.deepEqual(sent(),['ปลาในทะเลลึก','ช้างในสวน'],'each press sends what the form says then');
    assert.equal(new Set(requests().map(r=>r.path.split('/')[5]||r.body.request_id)).size,3);
    await topic.fill('');await page.getByText('ตัวแทนของผู้ให้บริการ').evaluateAll(texts=>texts.forEach(el=>{el.textContent='';}));
  }
  // An example that is only paused owns an answer that was paid for. It keeps its number, whatever the login does.
  job={status:'paused',error:'พัก'};state.requests.length=0;ended='resume';
  await topic.fill('นกบนฟ้า');
  const example=page.getByRole('button',{name:'ดูตัวอย่างการเล่า',exact:true});
  await example.click();await login();await refused.waitFor();
  await example.click();
  await page.getByText('ตัวแทนตรวจคำขอเดิมแล้ว').waitFor();
  const all=state.requests.filter(r=>r.path.includes('narration-previews'));
  assert.equal(all.filter(r=>r.method==='POST'&&r.body.request_id).length,1);
  assert.equal(new Set(all.map(r=>r.path.split('/')[5]||r.body.request_id)).size,1);
});

test('A capped draft shows the cap, spend, reservations, remaining amount and a block reason',async({browser,state})=>{
  state.draft={...savedDraft,spend:{lineage_id:'00000000-0000-4000-8000-0000000000d1',cap_usd:5,committed_usd:1.75,settled_usd:1.25,reserved_usd:.5,remaining_usd:3.25,
    blocked_reason:'คำขอ claude-sonnet-5-5 ถูกคิด $0.60 (฿20) เกินยอดที่จองไว้ $0.50 (฿17)',requests:4,usd_to_thb:34}};
  const {page}=await open(browser,{width:390,height:844,state});
  await ready(page);
  await page.evaluate(id=>openDraft(id),draftId);
  const drawer=page.locator('.drawer');
  await drawer.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();
  const text=await drawer.locator('.brain-spend').innerText();
  assert.match(text,/เพดานค่าใช้จ่าย\s*\$5\.00 \(฿170\) · ใช้แล้ว \$1\.25 \(฿43\) · จองไว้ \$0\.50 \(฿17\) · เหลือ \$3\.25 \(฿111\) · 4 คำขอ/);
  assert.match(text,/หยุดส่งคำขอ: คำขอ claude-sonnet-5-5 ถูกคิด/);
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  if(output)await drawer.locator('.lemo-summary').screenshot({path:path.join(output,'mobile-draft-spend.png'),animations:'disabled'});
});

test('A capped Classic draft says beside the button what a rewrite can still use, or why it is not possible',async({browser,state})=>{
  const spend={lineage_id:'00000000-0000-4000-8000-0000000000d1',cap_usd:5,committed_usd:3.7,settled_usd:3.7,reserved_usd:0,remaining_usd:1.3,blocked_reason:null,requests:12,usd_to_thb:34};
  const refusal='เพดานค่าใช้จ่ายของร่างนี้เหลือ $1.30 (฿44) แต่การเขียนใหม่ต้องมีเงินให้จองประมาณ $1.41 (฿48) ต่อหนึ่งคำขอ จึงเขียนใหม่ไม่ได้ · ถ้าต้องการบทใหม่ ให้สร้างร่างใหม่พร้อมเพดานใหม่';
  const {page}=await open(browser,{width:390,height:844,state});
  const drawer=page.locator('.drawer'),change=drawer.locator('details.brain-change'),button=name=>drawer.getByRole('button',{name,exact:true});
  const show=async draft=>{
    state.draft={...savedDraft,spend,...draft};
    await page.reload();await ready(page);
    await page.evaluate(id=>openDraft(id),draftId);
  };
  const edit=drawer.locator('details').filter({hasText:'ปรับบทหรือความยาวคลิป (ไม่บังคับ)'});
  await show({rewrite_refusal:null});
  await edit.locator('summary').click();
  await button('ให้ AI ปรับบท').waitFor();
  assert.match(await edit.innerText(),/เพดานเดิม \$5\.00 ใช้ไปแล้ว \$3\.70 เหลือ \$1\.30 · ร่างใหม่แทนที่ร่างนี้ทันที ถ้าเงินหมดก่อนเขียนเสร็จ จะไม่ได้ร่างนี้คืน/);
  await noOverflow(page);
  if(output)await edit.screenshot({path:path.join(output,'mobile-classic-rewrite.png'),animations:'disabled'});
  await show({rewrite_refusal:refusal});
  await edit.locator('summary').click();
  await edit.getByText(refusal,{exact:true}).waitFor();
  assert.deepEqual([await button('ให้ AI ปรับบท').count(),await edit.locator('textarea').count()],[0,0]);
  // A failed draft that has too little left for its own brains may go on with other ones. Nothing is sent for a stopped lineage.
  await show({status:'failed',job_id:null,rewrite_refusal:refusal});
  await drawer.getByText(refusal,{exact:true}).waitFor();
  assert.deepEqual([await button('ลองใหม่').count(),await change.count()],[0,1]);
  await show({status:'failed',job_id:null,rewrite_refusal:refusal,spend:{...spend,blocked_reason:'ตรวจยอด'}});
  await drawer.getByText(refusal,{exact:true}).waitFor();
  assert.deepEqual([await button('ลองใหม่').count(),await change.count()],[0,0]);
});

test('A stopped draft that can be approved by hand says before the press what a rewrite puts at risk',async({browser,state})=>{
  const {page}=await open(browser,{width:390,height:844,state});
  const drawer=page.locator('.drawer'),change=drawer.locator('details.brain-change');
  const warnings=place=>place.getByText('ร่างใหม่จะแทนที่ร่างนี้ทันที และคุณอาจตรวจและอนุมัติภาพที่บันทึกไว้ไม่ได้อีก',{exact:true}).count();
  for(const [done,button,expected] of [[1,'เริ่มเขียนใหม่ด้วย AI',1],[0,'ลองใหม่',0]]){
    state.draft={...savedDraft,status:'failed',job_id:null,scene_progress:{done,total:1}};
    await page.reload();await ready(page);
    await page.evaluate(id=>openDraft(id),draftId);
    await drawer.getByRole('button',{name:button,exact:true}).waitFor();
    assert.equal(await warnings(drawer.locator('.actions')),expected,button);
    // A change of brains starts a new draft as well.
    await change.locator('summary').click();
    const level=change.getByLabel('ระดับการคิดสมองวาดฉาก',{exact:true});
    await level.locator('option[value=high]:enabled').waitFor({state:'attached'});
    await level.selectOption('high');
    await change.getByRole('button',{name:'ตรวจสมองใหม่',exact:true}).click();
    await change.getByRole('button',{name:'ยืนยันเปลี่ยนสมอง',exact:true}).waitFor();
    assert.equal(await warnings(change.locator('.brain-summary[role=status]')),expected,'a change of brains');
    await noOverflow(page);
    if(output)await drawer.locator('.actions').screenshot({path:path.join(output,'mobile-stopped-'+done+'.png'),animations:'disabled'});
  }
});

test('A Classic or Lemo clip has a length to choose, with its end, scenes, cost and maxima; the next clip starts at one minute again',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const state=newState({status:{...status,clip_lengths:clipLengths}});
    const {page,context}=await open(browser,{width,height,state});
    const c=await ready(page),composer=page.locator('.composer'),length=composer.getByLabel('ความยาวคลิป',{exact:true});
    const panel=composer.locator('.chars').filter({has:page.getByLabel('ความยาวคลิป',{exact:true})}),hint=async()=>(await panel.locator('.hint').innerText()).split('\n');
    assert.deepEqual(await texts(length),['30 วินาที','1 นาที','1 นาทีครึ่ง','2 นาที','3 นาที']);
    assert.equal(await length.inputValue(),'60');
    assert.deepEqual(await hint(),['คลิปจบราว 45–75 วินาที · 6–8 ฉาก']);
    assert.match(await c.summary.innerText(),/ตามงบโทเค็นของร่างนี้ \$31\.80 /);
    assert.match(await composer.innerText(),/ค่าเสียงไม่เกิน 4,500 เครดิต\/คลิป/);
    await length.selectOption('180');
    const long=['คลิปจบราว 2:25–2:45 นาที · 17–20 ฉาก','จบก่อน 3 นาทีเล็กน้อย เพราะ YouTube Shorts รับคลิปยาวไม่เกิน 3 นาที','ค่าใช้จ่ายราว 3–4 เท่าของคลิป 1 นาที (ประมาณการ)'];
    assert.deepEqual(await hint(),long);
    // The owner sees the higher maxima before the press.
    assert.match(await c.summary.innerText(),/ตามงบโทเค็นของร่างนี้ \$153\.00 [\s\S]*อินพุตรวม 3,600,000 โทเค็น/);
    assert.match(await composer.innerText(),/ค่าเสียงไม่เกิน 6,000 เครดิต\/คลิป/);
    await noOverflow(page);
    if(output)await composer.screenshot({path:path.join(output,name+'-clip-length.png'),animations:'disabled'});
    // The same model chosen twice is one brain for the server, which writes and draws. Another one sends one scene per answer,
    // so its answers have the same limit for every length.
    const ceiling=async()=>/ตามงบโทเค็นของร่างนี้ (\S+) [\s\S]*เขียนบท 96 รอบ × ([\d,]+) โทเค็น[^+]*\+ วาดฉาก 96 รอบ × ([\d,]+) โทเค็น/.exec(await c.summary.innerText())?.slice(1);
    await c.mode.selectOption('separate');
    assert.deepEqual(await ceiling(),['$153.00','60,000','40,000']);
    await c.drawer.model.selectOption('gpt-6.2-sol');await c.drawer.level.selectOption('high');
    assert.deepEqual(await ceiling(),['$110.76','60,000','16,000']);
    await c.mode.selectOption('linked');
    const engine=page.getByLabel('Rendering engine',{exact:true});
    await engine.selectOption('lemo');
    assert.deepEqual(await hint(),[...long,'Lemo ใช้เวลาเรนเดอร์ราว 75 นาที (ประมาณการ) และอาจต้องเพิ่มงบผลิตสูงสุด']);
    await noOverflow(page);
    if(output)await panel.screenshot({path:path.join(output,name+'-clip-length-lemo.png'),animations:'disabled'});
    await engine.selectOption('classic');
    // The tab is drawn anew when the owner comes back to it. The choice stays, like the topic.
    await page.evaluate(()=>{document.querySelector('.composer').dataset.before='yes';return load();});
    await page.locator('.composer:not([data-before])').waitFor();
    await ready(page);
    assert.equal(await length.inputValue(),'180');
    assert.deepEqual(await hint(),long);
    assert.equal((await start(page,state)).target_seconds,180);
    assert.equal(await length.inputValue(),'60','a longer clip costs more, so it is chosen for one clip at a time');
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
});

/** The length cannot change while its order is on the way. After a refusal the owner can choose again. */
const heldOrder=async(state,press,controls,refusal)=>{
  let refuse;const refused=new Promise(done=>{refuse=done;}),orders=()=>state.requests.filter(r=>r.path.endsWith('/rewrite')).length,before=orders();
  state.answer=async(method,p)=>{if(p.endsWith('/rewrite')){await refused;return [{error:'เงินที่เหลือไม่พอ'},409];}};
  await press();
  await until(()=>orders()>before,'rewrite request');
  for(const control of controls)assert.equal(await off(control),true,'locked while the order is on the way');
  refuse();
  await refusal.waitFor();
  for(const control of controls)await until(async()=>!await off(control),'usable after the refusal');
  delete state.answer;state.requests=[];
};
/** The page has the answer to its order. One without an answer is kept, and goes out again as it was at the next press. */
const answered=page=>page.waitForFunction(()=>!Object.keys(sessionStorage).some(k=>k.startsWith('ms.request:')));
const unsavedWords='บทที่แก้ไว้ยังไม่ได้บันทึก ร่างใหม่จะเขียนต่อจากบทเดิม ถ้าต้องการใช้บทที่แก้ ให้กด “บันทึกการแก้ไข” ก่อน';
const drawnWords='บทที่แก้ไว้บันทึกไม่ได้ เพราะวาดภาพตามบทเดิมแล้ว ร่างใหม่จะเขียนต่อจากบทเดิม ถ้าต้องการบทที่แก้ ให้พิมพ์ไว้ในช่องคำแนะนำด้านบน';
const missed='บทยาวราว 3 นาที 14 วินาที แต่เลือกความยาวคลิปไว้ 3 นาที (จบราว 2:25–2:45 นาที) · อาจยาวเกิน 3 นาที ซึ่ง YouTube Shorts ไม่รับ · ถ้าต้องการให้ตรงกับที่เลือก ให้ปรับบทก่อนยืนยันผลิต';
test('The window of a draft that is written or has stopped names its length, and so does the list of running work',async({browser})=>{
  const word='https://studio.test/'+'a'.repeat(80);   // breaks nowhere by itself
  const dream='ทำไมเราถึงรู้สึกเหมือนเคยอยู่ในเหตุการณ์นี้มาก่อน';
  for(const [name,width,height] of [['desktop',1440,1000],['tablet',768,1024],['mobile',390,844]]){
    const writing=(id,topic,target_seconds,updated_at='2026-12-29T03:01:00Z')=>({id,topic,target_seconds,status:'writing',log:[{at:updated_at,msg:'รอบที่ 1: ค้นข้อมูล/วางบท'}],created_at:'2026-12-29T02:50:00Z',updated_at});
    const state=newState({answer:(method,p)=>p==='/app/api/working'?[{jobs:[],now:'2026-12-29T03:01:05Z',
      drafts:[writing('d1','แสงบนผิวน้ำ',180),writing('d2','เงาในน้ำ',60),writing('d3','ร่างเดิม',undefined),writing('d4',word,60),writing('d5',dream,60,'2026-12-29T02:54:25Z')]}]:undefined});
    const {page,context}=await open(browser,{width,height,state});
    // A press that got no answer goes out again as it was. This line says which length it had, whatever the form shows by now.
    for(const [fields,expected] of [
      [{status:'queued',target_seconds:180},['ความยาวคลิป: 3 นาที']],
      [{status:'writing',target_seconds:60},['ความยาวคลิป: 1 นาที']],
      [{status:'failed',error:'หยุด',target_seconds:90},['ความยาวคลิป: 1 นาทีครึ่ง']],
      [{status:'failed',error:'หยุด',target_seconds:60,clip_lengths:undefined},[]]]){   // Parallax has its own length
      state.draft={id:draftId,topic:'แสงบนผิวน้ำ',usage:{},log:[],creative:{engine:'classic'},clip_lengths:clipLengths,...fields};
      await page.reload();await ready(page);
      await page.evaluate(id=>openDraft(id),draftId);
      await page.locator('.drawer .d-title').waitFor();
      assert.deepEqual(await page.locator('.drawer').getByText(/^ความยาวคลิป: /).allInnerTexts(),expected,fields.status);
      await noOverflow(page);
    }
    await page.reload();await ready(page);
    await page.evaluate(()=>go('working'));
    await page.locator('.job b').nth(2).waitFor();
    assert.deepEqual(await page.locator('.job > b').allInnerTexts(),['เขียนคลิป: [3 นาที] แสงบนผิวน้ำ','เขียนคลิป: เงาในน้ำ','เขียนคลิป: ร่างเดิม','เขียนคลิป: '+word,'เขียนคลิป: '+dream]);
    await noOverflow(page);
    // The long state of work without news leaves the title a readable width.
    await page.locator('.job').last().getByText(/ไม่มีความเคลื่อนไหว/).waitFor();
    const shares=await page.locator('.job').evaluateAll(rows=>rows.map(n=>n.children[0].getBoundingClientRect().width/n.clientWidth));
    assert.ok(shares.every(share=>share>1/3),name+' '+shares.map(share=>share.toFixed(2)));
    // On a phone the state stands below the title, which has the whole width.
    const place=await page.locator('.job').first().evaluate(n=>{const [title,status]=[...n.children].map(x=>x.getBoundingClientRect());return {wide:title.width>=n.clientWidth-1,below:status.top>=title.bottom};});
    assert.deepEqual(place,{wide:name==='mobile',below:name==='mobile'});
    if(output)await page.screenshot({path:path.join(output,name+'-clip-length-working.png'),animations:'disabled'});
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
});

test('The review page of a Community draft shows the length that the server estimates, also while the script is edited',async({browser,state})=>{
  const line='ก'.repeat(45)+' '+'ข'.repeat(46),script=Array.from({length:18},(_,i)=>({id:'s'+(i+1),text:line,beat:!i?'hook':i===17?'cta':'info'}));
  state.draft={id:draftId,status:'ready',topic:'แสงบนผิวน้ำ',note:'',source_type:'community',model:'gpt-6.3-astra',reasoning:'high',usage:{},log:[],problems:[],research:[],
    draft:{title_th:'แสงบนผิวน้ำ',script,scenes:[],sources:[],claims:[],captions:{},format:'mystery',warnings:[]},storyboard:{script},
    estimated_credits:2000,clip_lengths:clipLengths,target_seconds:180,estimated_seconds:147,length_notice:missed};
  const {page}=await open(browser,{width:390,height:844,state});
  await ready(page);
  await page.evaluate(id=>openDraft(id),draftId);
  const drawer=page.locator('.drawer'),facts=drawer.locator('dl.facts dd').first();
  await drawer.getByText(missed,{exact:true}).waitFor();
  assert.equal(await facts.innerText(),'1656 ตัวอักษร ≈ 2 นาที 27 วินาที · เลือกไว้ 3 นาที');
  const starts=()=>drawer.locator('.segc .top > span:first-child').evaluateAll(n=>n.map(x=>x.textContent.split(' ')[0]));
  assert.deepEqual((await starts()).filter((_,i)=>[0,1,17].includes(i)),['~0:00','~0:08','~2:19']);
  // Two scenes without words: 1,456 of 1,638 letters are left.
  for(const id of ['s2','s18'])await drawer.getByLabel('บทพูด '+id,{exact:true}).fill('');
  assert.equal(await facts.innerText(),'1472 ตัวอักษร ≈ 2 นาที 11 วินาที · เลือกไว้ 3 นาที');
  const unsaved=drawer.getByText(unsavedWords,{exact:true});
  await noOverflow(page);
  if(output)await drawer.screenshot({path:path.join(output,'mobile-clip-length-community.png'),animations:'disabled'});
  await drawer.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ',{exact:true}).click();
  assert.equal(await unsaved.isVisible(),true,'the new draft goes on from the saved script');
  const length=drawer.getByLabel('ความยาวคลิป',{exact:true});
  await length.selectOption('120');
  const again=drawer.getByRole('button',{name:'เขียนใหม่',exact:true}),rewrites=()=>state.requests.filter(r=>r.path.endsWith('/rewrite')).map(r=>r.body);
  await heldOrder(state,()=>again.click(),[length],page.locator('.toast').getByText('เงินที่เหลือไม่พอ',{exact:true}));
  for(const id of ['s2','s18'])await drawer.getByLabel('บทพูด '+id,{exact:true}).fill(line);
  assert.equal(await unsaved.isVisible(),false);
  // The wishes of the draft stay until the owner writes others, like on the Classic page.
  const show=async fields=>{Object.assign(state.draft,fields);state.requests=[];await page.reload();await ready(page);await page.evaluate(id=>openDraft(id),draftId);await facts.waitFor();};
  for(const [wish,expected] of [['','เล่าแบบตลก'],[' ย่อบท ','ย่อบท']]){
    await show({note:'เล่าแบบตลก'});
    await drawer.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ',{exact:true}).click();
    await drawer.getByPlaceholder(/^อยากให้แก้อะไร/).fill(wish);
    await again.click();
    await until(()=>rewrites().length,'rewrite request');
    assert.deepEqual(rewrites(),[{note:expected}]);
    await answered(page);
  }
  // The server refuses another script once the pictures are drawn. The words can only go along as a wish.
  const {draft}=state.draft;
  await show({draft:{...draft,storyboard:{script,shots:[]}}});
  await drawer.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ',{exact:true}).click();
  const drawn=drawer.getByText(drawnWords,{exact:true});
  assert.equal(await drawn.isVisible(),false);
  await drawer.getByLabel('บทพูด s2',{exact:true}).fill('แสงเปลี่ยนไป');
  assert.deepEqual([await drawn.isVisible(),await unsaved.count()],[true,0]);
  await noOverflow(page);
  if(output)await drawer.locator('details').filter({hasText:'สั่งเขียนใหม่พร้อมคำแนะนำ'}).screenshot({path:path.join(output,'mobile-clip-length-community-drawn.png'),animations:'disabled'});
  // A page that is open while the server goes back to the version before the choice: the pace is the one of that version.
  await show({draft,estimated_seconds:undefined,length_notice:undefined,clip_lengths:undefined,target_seconds:undefined});
  assert.equal(await facts.innerText(),'1656 ตัวอักษร ≈ 2 นาที 2 วินาที');
  assert.deepEqual((await starts()).filter((_,i)=>[0,1,17].includes(i)),['~0:00','~0:07','~1:55']);
});

test('Another length is chosen where a draft is written again: the note stays, and the pages name the length',async({browser,state})=>{
  const {page}=await open(browser,{width:390,height:844,state});
  const drawer=page.locator('.drawer'),press=name=>drawer.getByRole('button',{name,exact:true}).click();
  const rewrites=()=>state.requests.filter(r=>r.path.endsWith('/rewrite')).map(r=>r.body);
  const show=async draft=>{
    state.requests=[];
    state.draft={...savedDraft,note:'เล่าแบบตลก',clip_lengths:clipLengths,target_seconds:60,estimated_seconds:62,...draft};
    await page.reload();await ready(page);
    await page.evaluate(id=>openDraft(id),draftId);
  };
  const sent=async body=>{await until(()=>rewrites().length,'rewrite request');assert.deepEqual(rewrites(),[body]);await answered(page);};
  const edit=drawer.locator('details').filter({hasText:'ปรับบทหรือความยาวคลิป (ไม่บังคับ)'}),length=drawer.getByLabel('ความยาวคลิป',{exact:true});
  // A finished Classic draft.
  await show({});
  await drawer.getByText('Classic Motion Studio · 1 ฉาก · คลิปยาวราว 1 นาที 2 วินาที',{exact:true}).waitFor();
  await edit.locator('summary').click();
  await press('ให้ AI ปรับบท');
  await drawer.getByText('ระบุสิ่งที่ต้องการปรับ หรือเลือกความยาวใหม่ก่อน',{exact:true}).waitFor();
  assert.deepEqual(rewrites(),[]);
  await length.selectOption('120');
  await edit.getByText('คลิปจบราว 1:45–2:08 นาที · 12–15 ฉาก',{exact:true}).waitFor();
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  if(output)await edit.screenshot({path:path.join(output,'mobile-clip-length-rewrite.png'),animations:'disabled'});
  await heldOrder(state,()=>press('ให้ AI ปรับบท'),[length],drawer.getByText('เงินที่เหลือไม่พอ',{exact:true}));
  await press('ให้ AI ปรับบท');
  await sent({note:'เล่าแบบตลก',auto_produce:false,target_seconds:120});
  await show({target_seconds:180,estimated_seconds:194,length_notice:missed});
  await drawer.getByText(missed,{exact:true}).waitFor();
  await noOverflow(page);
  if(output)await drawer.screenshot({path:path.join(output,'mobile-clip-length-missed.png'),animations:'disabled'});
  await show({target_seconds:120,estimated_seconds:118});
  await drawer.getByText('Classic Motion Studio · 1 ฉาก · คลิปยาวราว 1 นาที 58 วินาที (เลือกไว้ 2 นาที)',{exact:true}).waitFor();
  await edit.locator('summary').click();
  assert.equal(await length.inputValue(),'120');
  await edit.getByLabel('สิ่งที่ต้องการปรับในบท',{exact:true}).fill('ย่อบท');
  await press('ให้ AI ปรับบท');
  await sent({note:'ย่อบท',auto_produce:false});
  // A draft that stopped, for example because its script missed the length. Trying again keeps the length.
  const change=drawer.locator('details.length-change'),other=change.getByRole('button',{name:'เขียนใหม่ด้วยความยาวนี้',exact:true});
  const failed={status:'failed',job_id:null,target_seconds:120,estimated_seconds:null};
  await show(failed);
  await press('ลองใหม่');
  await sent({note:'เล่าแบบตลก'});
  await show(failed);
  await change.locator('summary').click();
  assert.equal(await length.inputValue(),'120');
  assert.equal(await off(other),true);
  await length.selectOption('90');assert.equal(await off(other),false);
  await length.selectOption('120');assert.equal(await off(other),true,'nothing to change');
  await length.selectOption('90');
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  if(output)await drawer.screenshot({path:path.join(output,'mobile-clip-length-stopped.png'),animations:'disabled'});
  await heldOrder(state,()=>other.click(),[length,other],change.getByText('เงินที่เหลือไม่พอ',{exact:true}));
  assert.equal(await length.inputValue(),'90');
  await other.click();
  await sent({note:'เล่าแบบตลก',target_seconds:90});
  await until(()=>state.requests.some(r=>r.path.endsWith('/drafts/'+draftId)),'the new draft');
  assert.equal(await drawer.count(),1,'the window of the old draft is closed');
  // No offer that the server would refuse, and none without the choices.
  for(const none of [{rewrite_refusal:'เงินไม่พอ'},{uncertain_planner_charge:true},{clip_lengths:undefined}]){
    await show({...failed,...none});
    await drawer.getByRole('button',{name:'ทิ้ง',exact:true}).waitFor();
    assert.equal(await change.count(),0,Object.keys(none)[0]);
  }
  await show({clip_lengths:undefined});
  await edit.locator('summary').click();
  await edit.getByLabel('สิ่งที่ต้องการปรับในบท',{exact:true}).waitFor();
  assert.equal(await length.count(),0);
});

const lemoDraft=()=>{
  const dream=require('../../lemo-worker/tests/fixtures/dream.json'),[selected,...alternatives]=dream.creative.candidates.map(c=>({...c,score:.8}));
  const settings={version:1,engine:'lemo',mode:'auto',locked:false,tts_model:'eleven_v4',sfx_model:'eleven_text_to_sound_v3',max_usd:10};
  return {id:draftId,status:'ready',topic:'ความฝัน',note:'เล่าแบบตลก',model:'gpt-6.3-astra',reasoning:'high',usage:{},draft:{title_th:'ความฝัน',script:dream.script},
    storyboard:{script:dream.script,creative:dream.creative},creative:{engine:'lemo',settings,selection:{selected,alternatives,plan:dream.creative,low_confidence:false}},
    clip_lengths:clipLengths,target_seconds:90,estimated_seconds:88,length_notice:missed};
};
test('A Lemo draft names its length and starts again with another one',async({browser,state})=>{
  const {settings}=(state.draft=lemoDraft()).creative;
  const {page}=await open(browser,{width:390,height:844,state});
  await ready(page);
  await page.evaluate(id=>openDraft(id),draftId);
  const drawer=page.locator('.drawer'),change=drawer.locator('details.length-change');
  await drawer.getByText('Lemo Creative Motion · คลิปยาวราว 1 นาที 28 วินาที (เลือกไว้ 1 นาทีครึ่ง)',{exact:true}).waitFor();
  await drawer.getByText(missed,{exact:true}).waitFor();
  await change.locator('summary').click();
  await change.getByLabel('ความยาวคลิป',{exact:true}).selectOption('120');
  await change.getByText('Lemo ใช้เวลาเรนเดอร์ราว 50 นาที (ประมาณการ) และอาจต้องเพิ่มงบผลิตสูงสุด',{exact:true}).waitFor();
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  if(output)await change.screenshot({path:path.join(output,'mobile-clip-length-lemo-draft.png'),animations:'disabled'});
  const other=change.getByRole('button',{name:'เขียนใหม่ด้วยความยาวนี้',exact:true});
  const rewrites=()=>state.requests.filter(r=>r.path.endsWith('/rewrite')).map(r=>r.body);
  await other.click();
  await until(()=>rewrites().length,'rewrite request');
  assert.deepEqual(rewrites(),[{note:'เล่าแบบตลก',creative:settings,target_seconds:120}]);
  await answered(page);   // and the page opens the new draft
  assert.equal(await drawer.count(),1,'the window of the old draft is closed');
  // What the owner changed on the page goes along without a save, for example a higher maximum for the longer clip.
  await drawer.getByText('ปรับบท สไตล์ และรายละเอียดฉาก รวมถึงวงเงินผลิต',{exact:true}).click();
  const budget=drawer.getByLabel('วงเงินผลิตสูงสุด (USD)',{exact:true});
  await budget.fill('0');
  await change.locator('summary').click();
  await change.getByLabel('ความยาวคลิป',{exact:true}).selectOption('180');
  await other.click();
  await change.getByText('กรอกวงเงินผลิตมากกว่า 0 และไม่เกิน 1,000 USD',{exact:true}).waitFor();
  assert.equal(rewrites().length,1);
  await budget.fill('30');
  await other.click();
  await until(()=>rewrites().length>1,'the second rewrite');
  const {creative,...rest}=rewrites()[1];
  assert.deepEqual(rest,{note:'เล่าแบบตลก',target_seconds:180});
  assert.deepEqual({...settings,...creative,scene_brain:undefined},{...settings,max_usd:30,scene_brain:undefined});
  assert.equal(state.requests.filter(r=>r.method==='PATCH').length,0,'the draft that is replaced is not changed first');
});

test('The order buttons of a Lemo draft send what its form shows, also after a refusal, and name words that are not saved',async({browser,state})=>{
  state.draft=lemoDraft();
  let refused=true,down=false;
  state.answer=(method,p)=>down&&p.endsWith('/scene-models')?[{error:'ปลายทางไม่ตอบ'},503]:refused&&p.endsWith('/rewrite')?[{error:'เงินที่เหลือไม่พอ'},409]:undefined;
  const {page}=await open(browser,{width:390,height:844,state});
  const drawer=page.locator('.drawer'),change=drawer.locator('details.length-change'),other=change.getByRole('button',{name:'เขียนใหม่ด้วยความยาวนี้',exact:true});
  const budget=drawer.getByLabel('วงเงินผลิตสูงสุด (USD)',{exact:true}),said=text=>change.getByText(text,{exact:true});
  const sent=()=>state.requests.filter(r=>r.method==='PATCH'||r.path.endsWith('/rewrite')).map(r=>r.body);
  const show=async()=>{
    state.requests=[];
    await page.goto(origin+'/app');await ready(page);   // without the address of a draft, which the page would open by itself
    await page.evaluate(id=>openDraft(id),draftId);
    await drawer.getByText('ปรับบท สไตล์ และรายละเอียดฉาก รวมถึงวงเงินผลิต',{exact:true}).click();
    await change.locator('summary').click();
    await change.getByLabel('ความยาวคลิป',{exact:true}).selectOption('120');
  };
  await show();
  // The brain writes on from the saved script. Words that only the form knows are not in it.
  const words=drawer.getByLabel(/^บทฉาก /).first(),saved=await words.inputValue();
  const unsaved=said(unsavedWords);
  await budget.fill('300');
  assert.equal(await unsaved.isVisible(),false,'the maximum goes along without a save');
  await words.fill(saved+' แล้วตื่น');
  assert.equal(await unsaved.isVisible(),true);
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  if(output)await change.screenshot({path:path.join(output,'mobile-clip-length-lemo-unsaved.png'),animations:'disabled'});
  await words.fill(saved);
  assert.equal(await unsaved.isVisible(),false);
  // The maximum of a refused order is corrected. Every other button sends the corrected one.
  await other.click();
  await said('เงินที่เหลือไม่พอ').waitFor();
  await budget.fill('20');
  refused=false;
  await drawer.getByLabel('ระดับการคิดเขียนบท',{exact:true}).selectOption('medium');
  await drawer.getByRole('button',{name:'เขียนบทใหม่ด้วยสมองที่เลือก',exact:true}).click();
  await until(()=>sent().length>1,'the order with another brain');
  assert.deepEqual(sent().map(b=>[b.creative.max_usd,b.creative.writing_brain?.reasoning,b.target_seconds]),[[300,undefined,120],[20,'medium',undefined]]);
  await answered(page);
  // This button saves before it orders. The words are saved, also when the order is refused.
  const style=drawer.getByRole('button',{name:'ให้ AI ประเมินสไตล์ใหม่',exact:true});
  refused=true;await show();
  await words.fill(saved+' แล้วตื่น');
  assert.equal(await unsaved.isVisible(),true);
  await style.click();
  await drawer.locator('.err').getByText('เงินที่เหลือไม่พอ',{exact:true}).last().waitFor();
  assert.equal(sent()[0].script[0].text,saved+' แล้วตื่น');
  assert.equal(await unsaved.isVisible(),false);
  refused=false;await show();
  await budget.fill('25');
  await style.click();
  await until(()=>sent().length>1,'the order for another style');
  assert.deepEqual([sent()[0].settings.max_usd,sent()[1].creative.max_usd,sent()[1].creative.mode],[25,25,'auto']);
  await answered(page);
  // Without the list of models no brain can be checked. The page names the button that asks for the list again.
  down=true;await show();
  await budget.fill('30');
  await other.click();
  await said('โหลดรายชื่อโมเดลไม่ได้ กด “อัปเดตโมเดล” แล้วลองอีกครั้ง').waitFor();
  assert.deepEqual(sent(),[]);
  down=false;
  await drawer.getByRole('button',{name:'อัปเดตโมเดล',exact:true}).click();
  await drawer.getByLabel('ระดับการคิดเขียนบท',{exact:true}).locator('option[value=medium]:enabled').waitFor({state:'attached'});
  await other.click();
  await until(()=>sent().length,'the order after the list came');
  assert.equal(sent()[0].creative.max_usd,30);
});

// Three styles of the catalog. The last one draws charts and cannot carry a painted world.
const styles=[['firefly-pointillism','จุดแสง','แสง'],['rubber-hose','การ์ตูนยุคแรก','การ์ตูน'],['dataviz','กราฟ','ข้อมูล']].map(([id,name,category])=>({id,name,category}));
const englishLine='มีบรรทัดภาษาอังกฤษตัวเล็กใต้คำพูด',moreScenes='ฉากถี่กว่าแบบปกติ ค่าวาดภาพจึงอาจสูงขึ้น';
test('Lemo can tell a short story in one world: the form says what it is, limits styles and scenes, and goes along with the order',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const state=newState({status:{...status,clip_lengths:clipLengths,parallax:true,creative:{enabled:true,styles,story_forms:storyForms(styles)}}});
    const {page,context}=await open(browser,{width,height,state});
    const composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true});
    const engine=by('Rendering engine'),form=by('รูปแบบเรื่อง'),english=by(englishLine),style=by('สไตล์ Lemo'),presenter=by('ใช้ตัวละครหลักเดียวกันทุกฉาก');
    const panel=composer.locator('.chars').filter({has:page.getByLabel('ความยาวคลิป',{exact:true})}),length=async()=>(await panel.locator('.hint').innerText()).split('\n');
    await ready(page);
    assert.equal(await form.isVisible(),false,'Classic has no such form');
    await engine.selectOption('lemo');
    assert.deepEqual(await texts(form),['เล่าแบบปกติ','เรื่องสั้นในโลกเดียว']);
    assert.equal(await form.inputValue(),'','A clip stays as it was until the owner chooses');
    assert.equal(await english.isVisible(),false);
    await by('การเลือกสไตล์').selectOption('manual');
    await style.selectOption('dataviz');
    await presenter.check();
    await form.selectOption('one_world');
    await composer.getByText(/^เล่าหัวข้อเป็นเรื่องสั้นที่เกิดในสถานที่เดียว/).waitFor();
    assert.deepEqual(await texts(style),['จุดแสง','การ์ตูนยุคแรก']);
    assert.equal(await english.isChecked(),true);
    assert.deepEqual(await length(),['คลิปจบราว 45–75 วินาที · 7–11 ฉาก',moreScenes]);
    // Its people come from the story. The owner's own choice waits for the next clip.
    assert.deepEqual([await off(presenter),await presenter.isChecked()],[true,true]);
    await composer.getByText('เรื่องสั้นในโลกเดียวใช้ตัวละครตามเนื้อเรื่อง จึงเลือกตัวละครหลักเดียวกันทุกฉากไม่ได้',{exact:true}).waitFor();
    await noOverflow(page);
    if(output)await composer.screenshot({path:path.join(output,name+'-story-form.png'),animations:'disabled'});
    await by('ความยาวคลิป').selectOption('30');
    assert.deepEqual(await length(),['คลิปจบราว 24–36 วินาที · 4–5 ฉาก'],'as many scenes as any short clip');
    await form.selectOption('');
    assert.deepEqual([await texts(style),await style.inputValue()],[['จุดแสง','การ์ตูนยุคแรก','กราฟ'],'dataviz'],'The style that waited is back');
    assert.deepEqual([await off(presenter),await english.isVisible()],[false,false]);
    await form.selectOption('one_world');
    await english.uncheck();
    for(const other of ['classic','parallax_25d']){await engine.selectOption(other);assert.deepEqual([await form.isVisible(),await english.isVisible(),await off(presenter)],[false,false,false],other);}
    // The tab is drawn anew when the owner comes back to it.
    await page.evaluate(()=>{document.querySelector('.composer').dataset.before='yes';return load();});
    await page.locator('.composer:not([data-before])').waitFor();
    await ready(page);
    await engine.selectOption('lemo');
    assert.deepEqual([await form.inputValue(),await english.isChecked()],['one_world',false]);
    const sent=await start(page,state);
    assert.deepEqual([sent.creative.engine,sent.creative.story_form,sent.creative.english_line,sent.recurring_character],['lemo','one_world',false,false]);
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
});
test('An order of any other clip says nothing about story forms, and a server without them offers none',async({browser,state})=>{
  state.status={...status,clip_lengths:clipLengths,creative:{enabled:true,styles,story_forms:storyForms(styles)}};
  const {page}=await open(browser,{state});
  await ready(page);
  await page.getByLabel('Rendering engine',{exact:true}).selectOption('lemo');
  await page.getByLabel('รูปแบบเรื่อง',{exact:true}).selectOption('one_world');
  await page.getByLabel('Rendering engine',{exact:true}).selectOption('classic');
  assert.deepEqual((await start(page,state)).creative,{engine:'classic',tts_model:'eleven_v4',sfx_model:'eleven_text_to_sound_v3',mode:'auto'});
  const old=newState({status:{...status,creative:{enabled:true,styles}}}),second=await open(browser,{state:old});
  await ready(second.page);
  await second.page.getByLabel('Rendering engine',{exact:true}).selectOption('lemo');
  assert.equal(await second.page.getByLabel('รูปแบบเรื่อง',{exact:true}).count(),0);
  const {creative}=await start(second.page,old);
  assert.ok(!('story_form' in creative)&&!('english_line' in creative));
  assert.deepEqual(old.errors,[]);
  await second.context.close();
});

const worldDraft=()=>{
  const story=structuredClone(require('../../lemo-worker/tests/fixtures/one-world.json')),[selected,...alternatives]=story.creative.candidates.map(c=>({...c,score:.8})),draft=lemoDraft();
  story.creative.scenes[3].rest=.8;
  return {...draft,topic:'ผ้าพันคอของยาย',note:'',draft:{title_th:'ผ้าพันคอของยาย',script:story.script},storyboard:{script:story.script,creative:story.creative},target_seconds:60,estimated_seconds:44,length_notice:null,
    creative:{...draft.creative,settings:{...draft.creative.settings,story_form:'one_world'},selection:{selected,alternatives,plan:story.creative,low_confidence:false}},story_forms:storyForms(styles)};
};
const readyPage=async(browser,state,size={width:390,height:844})=>{
  const {page,context}=await open(browser,{...size,state});
  await ready(page);
  await page.evaluate(id=>openDraft(id),draftId);
  return {page,context,drawer:page.locator('.drawer')};
};
test('A Lemo draft starts again as a short story in one world, and back again',async({browser,state})=>{
  const draft=state.draft={...lemoDraft(),recurring_character:true,story_forms:storyForms(styles)};
  Object.assign(draft.creative.settings,{mode:'manual',manual_style:'dataviz',locked:true});
  const {page,drawer}=await readyPage(browser,state),change=drawer.locator('details.length-change'),by=label=>change.getByLabel(label,{exact:true}),hint=async()=>(await change.locator('.clip-length .hint').innerText()).split('\n');
  assert.equal(await change.locator('summary').innerText(),'สั่งเขียนใหม่ด้วยความยาวหรือรูปแบบเรื่องอื่น');
  await change.locator('summary').click();
  const form=by('รูปแบบเรื่อง'),length=by('ความยาวคลิป'),order=change.getByRole('button',{name:'เขียนใหม่ตามที่เลือก',exact:true}),rewrites=()=>state.requests.filter(r=>r.path.endsWith('/rewrite')).map(r=>r.body);
  const style='แนวภาพที่เลือกไว้ใช้กับรูปแบบนี้ไม่ได้ AI จะเลือกแนวภาพที่เหมาะกับเรื่องให้',people='รูปแบบนี้ใช้ตัวละครตามเนื้อเรื่อง ไม่ใช้ตัวละครหลักเดียวกันทุกฉาก';
  assert.deepEqual([await form.inputValue(),await off(order)],['',true]);
  assert.match((await hint())[0],/· 9–11 ฉาก$/);
  await form.selectOption('one_world');
  assert.deepEqual([(await hint())[0].split(' · ')[1],(await hint())[1]],['11–14 ฉาก',moreScenes]);
  await change.getByText(style,{exact:true}).waitFor();await change.getByText(people,{exact:true}).waitFor();
  await noOverflow(page);
  assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  if(output)await change.screenshot({path:path.join(output,'mobile-story-form-rewrite.png'),animations:'disabled'});
  await heldOrder(state,()=>order.click(),[form,length,order],change.getByText('เงินที่เหลือไม่พอ',{exact:true}));
  await order.click();
  await until(()=>rewrites().length,'rewrite request');
  const {settings}=draft.creative;
  assert.deepEqual(rewrites(),[{note:'เล่าแบบตลก',creative:{...settings,story_form:'one_world',mode:'auto',locked:false},recurring_character:false}]);
  await answered(page);
});
test('A short story in one world is written again in the usual form, with another length in the same order',async({browser,state})=>{
  const draft=state.draft=worldDraft();
  Object.assign(draft.creative.settings,{mode:'manual',manual_style:'rubber-hose'});
  const {page,drawer}=await readyPage(browser,state),change=drawer.locator('details.length-change'),by=label=>change.getByLabel(label,{exact:true});
  await drawer.getByText('Lemo Creative Motion · เรื่องสั้นในโลกเดียว · คลิปยาวราว 44 วินาที',{exact:true}).waitFor();
  await change.locator('summary').click();
  const form=by('รูปแบบเรื่อง'),order=change.getByRole('button',{name:'เขียนใหม่ตามที่เลือก',exact:true}),rewrites=()=>state.requests.filter(r=>r.path.endsWith('/rewrite')).map(r=>r.body);
  assert.deepEqual([await form.inputValue(),await off(order)],['one_world',true]);
  await form.selectOption('');
  assert.equal(await change.locator('.clip-length .hint').innerText(),'คลิปจบราว 45–75 วินาที · 6–8 ฉาก');
  await by('ความยาวคลิป').selectOption('30');
  await order.click();
  await until(()=>rewrites().length,'rewrite request');
  // Every style fits the usual form, so the chosen one stays.
  assert.deepEqual(rewrites(),[{note:'',creative:{...draft.creative.settings,story_form:null},target_seconds:30}]);
  await answered(page);
});
test('The draft of a short story shows its world, words and silences, and saves what the owner changes in them',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const state=newState({draft:worldDraft(),answer:(method,p)=>p==='/app/api/creative/capabilities'?[{styles}]:undefined});
    const {context,drawer}=await readyPage(browser,state,{width,height});
    await drawer.getByText('ปรับบท สไตล์ และรายละเอียดฉาก รวมถึงวงเงินผลิต',{exact:true}).click();
    const by=label=>drawer.getByLabel(label,{exact:true}),world=drawer.getByRole('region',{name:'โลกของเรื่อง',exact:true}),says=(box,text)=>box.getByText(text,{exact:true}).waitFor();
    assert.deepEqual((await texts(by('สไตล์หลัก'))).map(t=>t.split(' · ')[0]),['จุดแสง','การ์ตูนยุคแรก'].concat(styles.some(s=>s.id===state.draft.creative.selection.selected.id)?[]:[state.draft.creative.selection.selected.id]));
    await says(world,'แสงและเวลา: บ่ายฤดูใบไม้ร่วง → คืนฝนตก → คืนสุดท้าย ฟ้าเปิด → เช้าหิมะแรก');
    await says(world,'สิ่งที่เปลี่ยนไปตามเรื่อง: ไหมที่เหลือ (มีตัวนับที่มุมภาพ)');
    await says(world,'ประโยคที่กลับมา: “อีกแถวเดียวก็พอ” · ชื่อของแนวคิด: “เวลาที่ถักให้กัน”');
    await says(world,'เสียงบรรยากาศ · ฉาก 1–7');
    // One place for the whole clip, and Studio moves the camera: the scenes have no fields of their own for either.
    assert.equal(await by('กล้อง s2').count()+await by('สถานที่ s2').count(),0);
    const scene=n=>drawer.locator('section.chars').filter({has:drawer.page().getByRole('heading',{name:'ฉาก '+n,exact:true})});
    await says(scene(2),'กล้อง: ประตูไม้ กระเป๋าเดินทางของหลานวางอยู่ข้างประตู → มือยายกับไม้นิตและผ้าพันคอบนตัก → เข้าใกล้');
    await says(scene(4),'เงียบทุกเสียงที่คำว่า “สักคำ” 0.8 วินาที · พูดจบแล้วภาพเดินต่อ 0.8 วินาที');
    const words=scene(2).locator('.written button');
    assert.deepEqual(await words.evaluateAll(n=>n.map(b=>[b.className,b.textContent])),[['say','หลานจะไปเรียนไกลบ้าน'],['say','ยายเลยเริ่มถัก'],['say','แล้วบอกตัวเองว่า'],['key','อีกแถวเดียวก็พอพิมพ์ทีละตัว']]);
    await words.nth(1).click();
    await by('ระดับของคำ s2').selectOption('punch');await by('ลูกเล่นของคำ s2').selectOption('stamp');
    assert.deepEqual(await words.nth(1).evaluate(b=>[b.className,b.textContent,b.getAttribute('aria-pressed')]),['punch','ยายเลยเริ่มถักประทับตรา','true']);
    const changed=scene(2).getByText('คำที่แก้ใหม่จะขึ้นเป็นตัวสีขาวธรรมดา คำที่ยังอยู่ในบทใช้สีและลูกเล่นเดิม',{exact:true}),line=by('บทฉาก s2'),saved=await line.inputValue();
    assert.equal(await changed.isVisible(),false);
    await line.fill(saved.replace('ไกลบ้าน','ต่างเมือง'));
    assert.equal(await changed.isVisible(),true);
    await noOverflow(drawer.page());
    assert.ok(await drawer.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
    if(output){await world.screenshot({path:path.join(output,name+'-story-world.png'),animations:'disabled'});await scene(2).screenshot({path:path.join(output,name+'-story-scene.png'),animations:'disabled'});}
    // A box that was emptied is named, and nothing is sent.
    await by('เสียงบรรยากาศ room').fill('rain');
    await drawer.getByRole('button',{name:'บันทึกการแก้ไข',exact:true}).click();
    await drawer.getByText('กรุณาเขียน “เสียงบรรยากาศ · ฉาก 1–7” อย่างน้อย 8 ตัวอักษร',{exact:true}).waitFor();
    assert.ok(!state.requests.some(r=>r.method==='PATCH'));
    await by('สถานที่ของเรื่อง').fill('ห้องนั่งเล่นของยายริมแม่น้ำ');
    await by('เสียงบรรยากาศ room').fill('quiet river house, water under the floor');
    await world.getByLabel(englishLine,{exact:true}).uncheck();
    await drawer.getByRole('button',{name:'บันทึกการแก้ไข',exact:true}).click();
    await until(()=>state.requests.some(r=>r.method==='PATCH'),'saving');
    const {settings,plan,script}=state.requests.find(r=>r.method==='PATCH').body,expected=worldDraft().storyboard.creative;
    expected.world.place='ห้องนั่งเล่นของยายริมแม่น้ำ';expected.world.beds[0].prompt='quiet river house, water under the floor';
    Object.assign(expected.scenes[1].lettering[1],{level:'punch',trick:'stamp'});
    assert.deepEqual(plan,expected);
    assert.deepEqual([settings.story_form,settings.english_line,script[1].text],['one_world',false,saved.replace('ไกลบ้าน','ต่างเมือง')]);
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
});
test('What is weak in a short story is read above its approval, and a silence without its word is not promised',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const draft=worldDraft(),line=draft.storyboard.script[3],notes=['ฉาก 4 มีจังหวะที่ผูกกับ “สักคำ” ซึ่งไม่มีในบท ช่วงเงียบตรงนั้นจะไม่เกิด','ไม่มีภาพใกล้เลย ทุกฉากมองจากไกลเท่ากัน'];
    line.text=line.text.replace('สักคำ','เลย');
    const state=newState({draft:{...draft,story_notes:notes}}),{context,drawer}=await readyPage(browser,state,{width,height});
    const told=drawer.getByRole('region',{name:'จุดที่ควรดูก่อนยืนยันผลิต',exact:true}),approval=drawer.getByRole('region',{name:'ยืนยันการผลิต Lemo',exact:true});
    await told.waitFor();await approval.waitFor();
    assert.deepEqual(await told.getByRole('listitem').allInnerTexts(),notes);
    assert.ok((await told.boundingBox()).y<(await approval.boundingBox()).y,'They are read before the press');
    await noOverflow(drawer.page());
    if(output)await drawer.screenshot({path:path.join(output,name+'-story-notes.png'),animations:'disabled'});
    await drawer.getByText('ปรับบท สไตล์ และรายละเอียดฉาก รวมถึงวงเงินผลิต',{exact:true}).click();
    await drawer.getByText('พูดจบแล้วภาพเดินต่อ 0.8 วินาที',{exact:true}).waitFor();
    assert.equal(await drawer.getByText('เงียบทุกเสียงที่คำว่า “สักคำ”').count(),0);
    await drawer.getByText('เงียบทุกเสียงที่คำว่า “เส้นเดียว” 0.7 วินาที',{exact:true}).waitFor();
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
  for(const story_notes of [[],undefined]){
    const state=newState({draft:{...worldDraft(),story_notes}}),{context,drawer}=await readyPage(browser,state);
    await drawer.getByRole('region',{name:'ยืนยันการผลิต Lemo',exact:true}).waitFor();
    assert.equal(await drawer.getByText('จุดที่ควรดูก่อนยืนยันผลิต').count(),0);
    await context.close();
  }
});
test('A finished short story says what redrawing one scene can change, and a draft on the way names its form',async({browser,state})=>{
  const redraw='ทุกฉากใช้โลกเดียวกัน วาดฉากเดียวใหม่เปลี่ยนได้เฉพาะคนและเหตุการณ์ในฉากนั้น ถ้าต้องการเปลี่ยนสถานที่ทั้งเรื่อง ให้สั่งวาดฉากใหม่เพื่อเปิดเวอร์ชันใหม่ แล้วแก้กรอบนี้ในเวอร์ชันนั้น';
  const every='แก้สถานที่ สิ่งที่เล่าเรื่อง หรือแนวภาพแล้ว ทุกฉากจะวาดใหม่ในเวอร์ชันนี้';
  const job='00000000-0000-4000-8000-0000000000d1',edit='ปรับบท สไตล์ และรายละเอียดฉาก รวมถึงวงเงินผลิต';
  const show=async(title,change=()=>{})=>{
    change(state.draft=worldDraft());
    const {drawer}=await readyPage(browser,state);
    if(title)await drawer.getByText(title,{exact:true}).click();
    return {drawer,world:drawer.getByRole('region',{name:'โลกของเรื่อง',exact:true})};
  };
  const first=await show(edit);
  await first.world.waitFor();
  for(const text of [redraw,every])assert.equal(await first.world.getByText(text,{exact:true}).count(),0,'Nothing is drawn yet');
  const version=await show(edit,draft=>{draft.creative.reference_job=job;});
  await version.world.getByText(every,{exact:true}).waitFor();
  const finished=await show('ดูบทและรายละเอียดฉาก หรือสั่งวาดฉากใหม่',draft=>Object.assign(draft,{status:'approved',job_id:job}));
  await finished.world.getByText(redraw,{exact:true}).waitFor();
  assert.deepEqual([await off(finished.drawer.getByLabel('สถานที่ของเรื่อง',{exact:true})),await off(finished.drawer.locator('.written button').first())],[true,true]);
  const {drawer}=await show('',draft=>Object.assign(draft,{status:'writing',draft:null,log:[]}));
  await drawer.getByText('ความยาวคลิป: 1 นาที · รูปแบบเรื่อง: เรื่องสั้นในโลกเดียว',{exact:true}).waitFor();
});

// People from photos (only names and colours here), and the finished short stories in which they played.
const people=[['p1','ลุงชัย'],['p2','ป้าแก้ว'],['p3','น้องฟ้า']].map(([id,name])=>({id,name,look:{},thumb:null,has_backdrop:false,has_photo:id!=='p3'}));
const episodes=[
  {id:'e3',number:12,title:'ลุงชัยกับร่มคันสุดท้าย',made_at:'2026-12-31T05:00:00Z',people:['p1'],redrawn:[],counted:['ลุงชัย']},
  {id:'e2',number:null,title:'ตลาดเช้าวันฝนตก',made_at:'2026-12-20T05:00:00Z',people:['p2','p1'],redrawn:[],counted:[]},
  {id:'e1',number:7,title:'ป้าแก้วกลับบ้าน',made_at:'2026-12-01T05:00:00Z',people:['p2'],redrawn:[],counted:[]}];
const goOn='เล่าต่อจากตอนก่อน',fresh='เริ่มเรื่องใหม่ · วาดจากรูป',remembers='สมองเขียนบทรู้ว่าตอนนั้นเกิดอะไรขึ้น แล้วเล่าเรื่องใหม่ต่อจากนั้น';
const withPeople=(more={})=>newState({status:{...status,clip_lengths:clipLengths,parallax:true,creative:{enabled:true,styles,story_forms:storyForms(styles)}},
  answer:(method,p)=>p==='/app/api/studio/characters'?[{characters:people,episodes,...more}]:undefined});
const choosePeople=async(page,...ids)=>{for(const {id,name} of people){const card=page.getByRole('checkbox',{name:new RegExp('^'+name)});if((await card.getAttribute('aria-checked')==='true')!==ids.includes(id))await card.locator('b').click();}};
test('The next short story of a person from a photo goes on with the earlier clip, and says so before the order',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const state=withPeople(),{page,context}=await open(browser,{width,height,state});
    const composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true}),mode=by('โหมดการเล่าเรื่อง'),engine=by('Rendering engine'),form=by('รูปแบบเรื่อง'),from=by(goOn),photos=by('ใช้ตัวละครจากรูปในเรื่องทั่วไป');
    const says=async(...lines)=>assert.deepEqual(await composer.locator('.hint',{hasText:lines[0]}).locator('div').allInnerTexts(),lines),clips=async()=>(await texts(from)).map(t=>t.replace(/ · \d.*$/,''));
    await ready(page);
    await photos.check();await choosePeople(page,'p1');
    assert.equal(await from.isVisible(),false,'Classic draws people in another way');
    await engine.selectOption('lemo');
    assert.equal(await from.isVisible(),false,'nor does any other form go on');
    await form.selectOption('one_world');
    // The newest clip with this person is chosen: the next clip has the same one. The owner can start anew.
    assert.deepEqual(await clips(),[fresh,'EP012 · ลุงชัยกับร่มคันสุดท้าย','ตลาดเช้าวันฝนตก']);
    assert.equal(await from.inputValue(),'e3');
    await says('ใช้ตัวละคร “ลุงชัย” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม',remembers);
    if(output)await composer.locator('.chars').filter({has:page.getByLabel(goOn,{exact:true})}).screenshot({path:path.join(output,name+'-story-goes-on.png'),animations:'disabled'});
    await noOverflow(page);
    // Two people: the clip with both of them. Who was not there is drawn from the photo.
    await choosePeople(page,'p1','p2');
    assert.deepEqual([await clips(),await from.inputValue()],[[fresh,'EP012 · ลุงชัยกับร่มคันสุดท้าย','ตลาดเช้าวันฝนตก','EP007 · ป้าแก้วกลับบ้าน'],'e2']);
    await says('ใช้ตัวละคร “ป้าแก้ว” และ “ลุงชัย” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม',remembers);
    assert.match((await texts(from))[1],/ · 31 ธ\.ค\. 69$/,'When this part of the story was made');
    await from.selectOption('e1');
    await says('ใช้ตัวละคร “ป้าแก้ว” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม','“ลุงชัย” วาดจากรูป เพราะไม่ได้อยู่ในตอนนั้น',remembers);
    // A style of one's own counts for the whole picture.
    await by('การเลือกสไตล์').selectOption('manual');
    await composer.getByText('ใช้ตัวละคร “ป้าแก้ว” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตาและเสื้อผ้าเหมือนเดิม แต่วาดด้วยสไตล์ที่คุณเลือก',{exact:true}).waitFor();
    await by('การเลือกสไตล์').selectOption('auto');
    await choosePeople(page,'p3');
    assert.equal(await from.isVisible(),false,'Nobody has met this person yet');
    await choosePeople(page,'p1','p2');
    assert.equal(await from.inputValue(),'e1','What the owner chose counts while it is offered');
    for(const other of ['classic','parallax_25d']){await engine.selectOption(other);assert.equal(await from.isVisible(),false,other);}
    await engine.selectOption('lemo');
    await photos.uncheck();assert.equal(await from.isVisible(),false);await photos.check();
    // The tab is drawn anew when the owner comes back to it.
    await page.evaluate(()=>{document.querySelector('.composer').dataset.before='yes';return load();});
    await page.locator('.composer:not([data-before])').waitFor();
    await ready(page);
    await engine.selectOption('lemo');await photos.check();
    assert.equal(await from.inputValue(),'e1');
    const sent=await start(page,state,'ป้าแก้วทำขนม');
    assert.deepEqual([sent.continues,sent.topic,[...sent.characters].sort()],['e1','ป้าแก้วทำขนม',['p1','p2']]);assert.ok(!('anew' in sent));
    // The order after it begins without that choice.
    await page.getByRole('dialog').getByRole('button',{name:'ปิด'}).click();
    await ready(page);
    await engine.selectOption('lemo');await photos.check();
    assert.equal(await from.inputValue(),'e2');
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
});
test('In the series about a name the next clip about the same person does not ask the count again',async({browser,state})=>{
  Object.assign(state,withPeople());
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true});
  await ready(page);
  await by('โหมดการเล่าเรื่อง').selectOption('name_story');
  await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  await choosePeople(page,'p1');
  const from=by(goOn),hero=by('ชื่อตัวเอก'),story=by('เรื่องที่จะเล่าต่อ'),start=controls(page).start,order=async()=>{
    const before=drafts(state).length;
    await start.click();await until(()=>drafts(state).length>before,'order');await page.locator('.drawer').waitFor();
    const {topic,continues,story_mode}=drafts(state).at(-1).body;
    await page.getByRole('dialog').getByRole('button',{name:'ปิด'}).click();await ready(page);await by('Rendering engine').selectOption('lemo');
    return [story_mode,topic,continues];
  };
  await composer.getByText(remembers+' โดยไม่ถามจำนวนคนชื่อนี้ซ้ำ',{exact:true}).waitFor();
  assert.equal(await composer.getByText(/^เปิดด้วย “คนชื่อ/).count(),0,'So nothing promises that question');
  // The chosen person is the hero also when the field for the name is empty, and the field says so.
  assert.equal(await hero.getAttribute('placeholder'),'ลุงชัย (จากตอนก่อน)');
  await story.fill('ไปหาหมอฟัน');
  assert.deepEqual(await order(),['name_story','คนชื่อ ลุงชัย ตอนต่อไป: ไปหาหมอฟัน','e3']);
  assert.deepEqual(await order(),['name_story','คนชื่อ ลุงชัย ตอนต่อไป','e3'],'The writer finds the next story');
  await story.fill('ไปหาหมอฟัน');await from.selectOption('new');
  await composer.getByText('วาดตัวละครจากรูปใหม่ หน้าตาจึงอาจไม่เหมือนคลิปก่อน',{exact:true}).waitFor();
  assert.match(await hero.getAttribute('placeholder'),/^เช่น .*ว่างไว้ให้ AI เลือกชื่อ/);
  assert.deepEqual(await order(),['name_story','ไปหาหมอฟัน',undefined],'A new story is ordered as before');
  // Another name begins another story, though the card of the last clip is still ticked.
  await hero.fill('แบงค์');await story.fill('ลืมกระเป๋าเงิน');
  assert.equal(await from.inputValue(),'new');
  await from.selectOption('e3');
  await composer.getByText('ช่องชื่อตัวเอกเขียนว่า “แบงค์” แต่ตอนนั้นใช้ชื่อ “ลุงชัย” ถ้าเป็นคนเดียวกัน ให้พิมพ์ชื่อเดียวกัน',{exact:true}).waitFor();
  await from.selectOption('new');
  assert.deepEqual(await order(),['name_story','คนชื่อ แบงค์ ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: ลืมกระเป๋าเงิน',undefined]);
  await hero.fill('ลุงชัย');
  assert.equal(await from.inputValue(),'e3','The name of the person goes on again');
  assert.deepEqual(await order(),['name_story','คนชื่อ ลุงชัย ตอนต่อไป','e3']);
});
test('The series asks for a name that no earlier clip has counted, and the main person of that clip is the hero',async({browser,state})=>{
  Object.assign(state,withPeople());
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true});
  await ready(page);
  await by('โหมดการเล่าเรื่อง').selectOption('name_story');await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  // ลุงชัย was uploaded and ticked first. That clip was the story of ป้าแก้ว.
  await choosePeople(page,'p1','p2');
  assert.equal(await by(goOn).inputValue(),'e2');
  assert.equal(await by('ชื่อตัวเอก').getAttribute('placeholder'),'ป้าแก้ว (จากตอนก่อน)');
  await composer.getByText(remembers+' โดยเปิดด้วยคำถามจำนวนคนชื่อ “ป้าแก้ว” เพราะตอนนั้นไม่ได้ถาม',{exact:true}).waitFor();
  await composer.getByText('เล่าตอนต่อไปของ “ป้าแก้ว” โดยเปิดด้วย “คนชื่อ ป้าแก้ว ในประเทศไทย มีกี่คน” เพราะตอนนั้นไม่ได้ถามชื่อนี้',{exact:true}).waitFor();
  await by('เรื่องที่จะเล่าต่อ').fill('ไปหาหมอฟัน');await controls(page).start.click();await page.locator('.drawer').waitFor();
  const sent=drafts(state)[0].body;
  assert.deepEqual([sent.topic,sent.continues,sent.characters],['คนชื่อ ป้าแก้ว ในประเทศไทย มีกี่คน แล้วต่อด้วยเรื่อง: ไปหาหมอฟัน','e2',['p1','p2']]);
  // Another hero in a story that goes on was not counted either. A name may be as long as that of a person from a photo.
  await page.getByRole('dialog').getByRole('button',{name:'ปิด'}).click();await ready(page);await by('Rendering engine').selectOption('lemo');
  await by('ชื่อตัวเอก').fill('แบงค์');await by(goOn).selectOption('e3');
  await composer.getByText(remembers+' โดยเปิดด้วยคำถามจำนวนคนชื่อ “แบงค์” เพราะตอนนั้นไม่ได้ถาม',{exact:true}).waitFor();
  assert.equal(await by('ชื่อตัวเอก').getAttribute('maxlength'),'20');
  await by('Rendering engine').selectOption('classic');assert.equal(await by('ชื่อตัวเอก').getAttribute('maxlength'),'14','The cover of Classic has no room for more');
});
test('The series goes on with the name by which it called the person from the photo',async({browser,state})=>{
  // The photo is ลุงชัย, and that clip asked how many people are called ชัย. The part before it had asked for มะลิ, who is in no photo.
  // e2 was told outside the series, and e1 was about somebody from no photo.
  const counted=['ชัย','ลุงชัย','มะลิ'];
  Object.assign(state,withPeople({episodes:[{...episodes[0],people:['p1','p2'],hero:{name:'ชัย',photo:'ลุงชัย'},counted},episodes[1],{...episodes[2],people:['p2','p1'],hero:{name:'แบงค์'},counted:['แบงค์']},
    {...episodes[2],id:'e0',hero:{name:'ชัย',photo:'ลุงชัย'},counted}]}));
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true}),hero=by('ชื่อตัวเอก'),from=by(goOn),named=()=>hero.getAttribute('placeholder');
  const again=()=>composer.getByText(remembers+' โดยไม่ถามจำนวนคนชื่อนี้ซ้ำ',{exact:true}).isVisible(),asks=name=>composer.getByText(`${remembers} โดยเปิดด้วยคำถามจำนวนคนชื่อ “${name}” เพราะตอนนั้นไม่ได้ถาม`,{exact:true}).isVisible();
  const advice=composer.getByText(/^ช่องชื่อตัวเอกเขียนว่า/);
  await ready(page);
  await by('โหมดการเล่าเรื่อง').selectOption('name_story');await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  await choosePeople(page,'p1');
  assert.deepEqual([await from.inputValue(),await named(),await again()],['e3','ชัย (จากตอนก่อน)',true]);
  // Both names mean this person.
  for(const name of ['ชัย','ลุงชัย']){await hero.fill(name);assert.deepEqual([await from.inputValue(),await again(),await advice.count()],['e3',true,0],name);}
  // So does a longer one. Nobody asked for its number.
  await hero.fill('คุณลุงชัย');assert.deepEqual([await from.inputValue(),await asks('คุณลุงชัย'),await advice.count()],['e3',true,0]);
  await hero.fill('มะลิ');assert.deepEqual([await from.inputValue(),await again(),await advice.count()],['e3',true,0]);
  // Nobody can tell whether another uncle is the same person: that begins another story, like the name of somebody else.
  for(const name of ['พี่ชัย','ชัยวัฒน์','แบงค์']){await hero.fill(name);assert.equal(await from.inputValue(),name==='แบงค์'?'e1':'new',name);}
  await hero.fill('พี่ชัย');await from.selectOption('e3');
  await composer.getByText('ช่องชื่อตัวเอกเขียนว่า “พี่ชัย” แต่ตอนนั้นใช้ชื่อ “ชัย” ถ้าเป็นคนเดียวกัน ให้พิมพ์ชื่อเดียวกัน',{exact:true}).waitFor();
  await hero.fill('แบงค์');
  await composer.getByText('ช่องชื่อตัวเอกเขียนว่า “แบงค์” แต่ตอนนั้นใช้ชื่อ “ชัย” ถ้าเป็นคนเดียวกัน ให้พิมพ์ชื่อเดียวกัน',{exact:true}).waitFor();
  // A story outside the series called nobody, and the name of the series is the end of the name of the photo.
  await hero.fill('ชัย');await from.selectOption('e2');
  assert.deepEqual([await asks('ชัย'),await advice.count()],[true,0]);
  await hero.fill('');assert.equal(await named(),'ลุงชัย (จากตอนก่อน)');
  // Without the person from the photo the story is about somebody else who was there.
  await choosePeople(page,'p2');await from.selectOption('e3');
  assert.deepEqual([await named(),await asks('ป้าแก้ว')],['ป้าแก้ว (จากตอนก่อน)',true]);
  // A hero in no photo stays the hero, whoever is chosen.
  for(const who of ['p2','p1']){await choosePeople(page,who);await from.selectOption('e1');assert.deepEqual([await named(),await again()],['แบงค์ (จากตอนก่อน)',true],who);}
  // ชัย was the hero of e0, and its plan forgot to draw this person. The next story is still about ชัย.
  await choosePeople(page,'p1','p2');await from.selectOption('e0');assert.deepEqual([await named(),await again()],['ชัย (จากตอนก่อน)',true]);
  await from.selectOption('e3');await controls(page).start.click();await page.locator('.drawer').waitFor();
  const sent=drafts(state)[0].body;assert.deepEqual([sent.topic,sent.continues],['คนชื่อ ชัย ตอนต่อไป','e3']);
});
test('A name of the series that fits another photo as well does not change the main person',async({browser})=>{
  // That clip called one of them by another name. Since then there is a photo of somebody whom this name fits as well or better.
  const chai={...people[0],id:'p4',name:'ชัย'};
  for(const [name,who,other] of [['ชัย',people[0],chai],['คุณลุงชัย',chai,people[0]]]){
    const state=withPeople({characters:[chai,...people],episodes:[{...episodes[0],people:[who.id],hero:{name,photo:who.name},counted:[name,who.name]}]});
    const {page,context}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true}),named=()=>by('ชื่อตัวเอก').getAttribute('placeholder');
    const tick=person=>page.getByRole('checkbox',{name:new RegExp('^'+person.name)}).locator('b').click();
    await ready(page);
    await by('โหมดการเล่าเรื่อง').selectOption('name_story');await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
    await tick(who);assert.equal(await named(),name+' (จากตอนก่อน)');
    await tick(other);assert.equal(await named(),who.name+' (จากตอนก่อน)');
    await composer.getByText(`“${other.name}” วาดจากรูป เพราะไม่ได้อยู่ในตอนนั้น`,{exact:true}).waitFor();
    await controls(page).start.click();await page.locator('.drawer').waitFor();
    const sent=drafts(state)[0].body;assert.deepEqual([sent.topic,sent.continues],[`คนชื่อ ${who.name} ตอนต่อไป`,'e3']);
    await context.close();
  }
});
test('Two cards with one name are one person in the texts',async({browser})=>{
  // The second card has another photo than that clip. The one that is chosen first counts. Nobody else has this name in other letters.
  for(const [name,again] of [['ลุงชัย','ลุงชัย'],['Mali','MALI']]){
    const state=withPeople({characters:[{...people[0],name},...people.slice(1),{...people[0],id:'p5',name:again}],episodes:[{...episodes[0],people:['p1','p5'],redrawn:['p5']}]});
    const {page,context}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true}),cards=page.getByRole('checkbox',{name:new RegExp('^'+name,'i')});
    await ready(page);
    await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');await by('ใช้ตัวละครจากรูปในเรื่องทั่วไป').check();
    for(const [order,line] of [[[0,1],`ใช้ตัวละคร “${name}” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม`],[[1,0],`“${again}” วาดจากรูปใหม่ เพราะเปลี่ยนรูปหลังจากตอนนั้น`]]){
      for(const n of order)await cards.nth(n).locator('b').click();
      assert.deepEqual(await composer.locator('.story-before .hint div').allInnerTexts(),[line,remembers]);
      for(const n of order)await cards.nth(n).locator('b').click();
    }
    await context.close();
  }
});
test('An example of the telling is out of date when other people change the topic of the series',async({browser})=>{
  const state=withPeople({episodes:[{...episodes[0],people:['p1','p2'],hero:{name:'ชัย',photo:'ลุงชัย'},counted:['ชัย','ลุงชัย']}]}),known=state.answer;
  state.status.ai_suggestions=true;
  state.answer=(method,p,body)=>p.includes('/narration-previews')?[{status:'done',model:'gpt-6.2-sol',narration_style:'auto',source_characters:0,example:{text:'ชัยเปิดประตูออกไปอีกครั้ง',notes:[]}}]:known(method,p,body);
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true});
  await ready(page);
  await by('โหมดการเล่าเรื่อง').selectOption('name_story');await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  await choosePeople(page,'p1');
  await page.evaluate(()=>{for(const box of document.querySelectorAll('.composer details'))box.open=true;});
  await composer.getByRole('button',{name:'ดูตัวอย่างการเล่า',exact:true}).click();
  const example=composer.getByText('ชัยเปิดประตูออกไปอีกครั้ง',{exact:true}),old=composer.getByText('คุณเปลี่ยนข้อมูลหรือสไตล์แล้ว กดดูตัวอย่างใหม่เพื่อให้ตรงกับตัวเลือกปัจจุบัน',{exact:true});
  await example.waitFor();
  await choosePeople(page,'p2');await old.waitFor();assert.equal(await example.count(),0);
  await choosePeople(page,'p1');await example.waitFor();assert.equal(await old.count(),0);
});
test('The owner can have a face drawn from the photo again and go on with the same story',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const state=withPeople(),{page,context}=await open(browser,{width,height,state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true});
    const again=by('วาดหน้าใหม่ตามรูป (ถ้าตอนนั้นวาดไม่เหมือน)'),lines=()=>composer.locator('.story-before .hint div').allInnerTexts(),from=by(goOn);
    const begin=async()=>{await ready(page);await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');await by('ใช้ตัวละครจากรูปในเรื่องทั่วไป').check();};
    await begin();await choosePeople(page,'p1');
    assert.equal(await again.isChecked(),false);
    await again.check();
    assert.deepEqual(await lines(),['“ลุงชัย” วาดใหม่ตามรูป ตามที่คุณเลือก สไตล์ภาพเหมือนตอนนั้น',remembers]);
    await by('การเลือกสไตล์').selectOption('manual');
    assert.deepEqual(await lines(),['“ลุงชัย” วาดใหม่ตามรูป ตามที่คุณเลือก',remembers]);
    await by('การเลือกสไตล์').selectOption('auto');
    await again.uncheck();assert.equal(await again.isChecked(),false,'The owner can take it back');
    assert.deepEqual(await lines(),['ใช้ตัวละคร “ลุงชัย” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม',remembers]);
    await again.check();
    if(output)await composer.locator('.story-before').screenshot({path:path.join(output,name+'-story-anew.png'),animations:'disabled'});
    await noOverflow(page);
    // It is about the drawing in that clip and no other one.
    await from.selectOption('e2');assert.equal(await again.isChecked(),false);
    await from.selectOption('new');assert.equal(await again.isVisible(),false);
    await from.selectOption('e3');await again.check();
    await page.evaluate(()=>{document.querySelector('.composer').dataset.before='yes';return load();});await page.locator('.composer:not([data-before])').waitFor();
    await begin();assert.equal(await again.isChecked(),true,'The tab keeps it, like the clip');
    const sent=await start(page,state,'ลุงชัยทำขนม');
    assert.deepEqual([sent.continues,sent.anew],['e3',true]);
    await page.getByRole('dialog').getByRole('button',{name:'ปิด'}).click();
    await begin();assert.equal(await again.isChecked(),false,'The next order begins without it');
    assert.deepEqual(state.errors,[]);await context.close();
  }
});
test('Who has another photo since the earlier clip, or only a small one, can be seen before the order',async({browser,state})=>{
  Object.assign(state,withPeople({episodes:[{...episodes[1],redrawn:['p2']},{...episodes[0],redrawn:['p1']},episodes[2]]}));
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true});
  await ready(page);
  await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  await by('ใช้ตัวละครจากรูปในเรื่องทั่วไป').check();await choosePeople(page,'p1','p2');
  const lines=()=>composer.locator('.story-before .hint div').allInnerTexts();
  assert.deepEqual(await lines(),['ใช้ตัวละคร “ลุงชัย” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม','“ป้าแก้ว” วาดจากรูปใหม่ เพราะเปลี่ยนรูปหลังจากตอนนั้น',remembers]);
  await choosePeople(page,'p1');await by(goOn).selectOption('e3');
  assert.deepEqual(await lines(),['“ลุงชัย” วาดจากรูปใหม่ เพราะเปลี่ยนรูปหลังจากตอนนั้น',remembers]);
  assert.equal(await by('วาดหน้าใหม่ตามรูป (ถ้าตอนนั้นวาดไม่เหมือน)').isVisible(),false,'That happens anyway');
  assert.deepEqual(await composer.locator('.char b').allInnerTexts(),['ลุงชัย','ป้าแก้ว','น้องฟ้า · มีแค่รูปย่อ']);
  // A photo that is replaced on this page counts at once.
  await choosePeople(page,'p2');await by(goOn).selectOption('e1');
  assert.deepEqual(await lines(),['ใช้ตัวละคร “ป้าแก้ว” ที่วาดไว้ในตอนนั้น เพื่อให้หน้าตา เสื้อผ้า และสไตล์ภาพเหมือนเดิม',remembers]);
  const known=state.answer;let replaced=false;
  state.answer=(method,p,body)=>{
    if(method==='PUT'&&p==='/app/api/studio/characters/p2/reference'){replaced=true;return [{character:{...people[1],has_photo:undefined}}];}
    return replaced&&p==='/app/api/studio/characters'?[{characters:people,episodes:[{...episodes[2],redrawn:['p2']}]}]:known(method,p,body);
  };
  const chooser=page.waitForEvent('filechooser');
  await page.getByRole('checkbox',{name:/^ป้าแก้ว/}).getByRole('button',{name:'อัปเดตรูป'}).click();
  await (await chooser).setFiles({name:'other.png',mimeType:'image/png',buffer:await page.screenshot({clip:{x:0,y:0,width:48,height:48}})});
  await page.getByRole('button',{name:'อัปเดตรูปอ้างอิง',exact:true}).click();
  await until(async()=>(await lines())[0]==='“ป้าแก้ว” วาดจากรูปใหม่ เพราะเปลี่ยนรูปหลังจากตอนนั้น','the new photo in the note');
});
test('Somebody who is uploaded again finds the earlier clip at once',async({browser,state})=>{
  Object.assign(state,withPeople({characters:[people[1]],episodes:[]}));
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true}),known=state.answer,back={...people[0],id:'p9'};
  await ready(page);
  await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');await by('ใช้ตัวละครจากรูปในเรื่องทั่วไป').check();
  state.answer=(method,p,body)=>p!=='/app/api/studio/characters'?known(method,p,body):method==='POST'?[{character:{...back,has_photo:undefined}},201]:[{characters:[back,people[1]],episodes:[{...episodes[0],people:['p9'],redrawn:['p9']}]}];
  const chooser=page.waitForEvent('filechooser');
  await page.getByRole('button',{name:'+ อัปโหลดรูปเป็นตัวละคร'}).click();
  await (await chooser).setFiles({name:'again.png',mimeType:'image/png',buffer:await page.screenshot({clip:{x:0,y:0,width:48,height:48}})});
  await page.getByLabel('ชื่อตัวละคร',{exact:true}).fill('ลุงชัย');await page.getByRole('button',{name:'สร้างตัวละคร',exact:true}).click();
  await until(async()=>await by(goOn).isVisible()&&await by(goOn).inputValue()==='e3','the earlier clip');
  assert.deepEqual(await composer.locator('.story-before .hint div').allInnerTexts(),['“ลุงชัย” วาดจากรูปใหม่ เพราะเปลี่ยนรูปหลังจากตอนนั้น',remembers]);
});
test('A photo is sent once, also when the people are drawn again while it is analysed',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const state=withPeople(),{page,context}=await open(browser,{width,height,state}),known=state.answer,sent=()=>state.requests.filter(r=>r.method==='POST'&&r.path==='/app/api/studio/characters');
    const form=page.locator('.charnew'),buttons=()=>form.getByRole('button').evaluateAll(all=>all.map(b=>[b.textContent,b.disabled])),busy=[['กำลังวิเคราะห์รูป…',true],['ยกเลิก',true]];
    const other=page.getByRole('checkbox',{name:/^ป้าแก้ว/}).getByRole('button',{name:'อัปเดตรูป'});
    let answer;state.answer=(method,p,body)=>method==='POST'&&p==='/app/api/studio/characters'?new Promise(done=>{answer=done;}):known(method,p,body);
    const press=async()=>{const before=sent().length;await form.getByRole('button',{name:'สร้างตัวละคร',exact:true}).click();await until(()=>sent().length>before,'the photo');};
    const begin=async()=>{await ready(page);await page.getByLabel('ใช้ตัวละครจากรูปในเรื่องทั่วไป',{exact:true}).check();};
    await begin();
    const chooser=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'+ อัปโหลดรูปเป็นตัวละคร'}).click();
    await (await chooser).setFiles({name:'new.png',mimeType:'image/png',buffer:await page.screenshot({clip:{x:0,y:0,width:48,height:48}})});
    await page.getByLabel('ชื่อตัวละคร',{exact:true}).fill('ตาโต');await press();
    await choosePeople(page,'p1');assert.deepEqual([await buttons(),await off(other),await off(page.getByLabel('ชื่อตัวละคร',{exact:true}))],[busy,true,true],'Somebody else is ticked meanwhile');
    if(output)await page.locator('.composer .chars').filter({has:form}).screenshot({path:path.join(output,name+'-photo-analysed.png'),animations:'disabled'});
    await page.evaluate(()=>{document.querySelector('.composer').dataset.before='yes';return load();});await page.locator('.composer:not([data-before])').waitFor();
    await begin();assert.deepEqual(await buttons(),busy,'The tab was drawn anew');
    // What went wrong is read where the owner looks now, and everything can be sent again.
    answer([{error:'ไม่เห็นคนในรูป ลองรูปที่เห็นหน้าและลำตัวชัดๆ'},422]);
    await page.getByRole('alert').getByText('ไม่เห็นคนในรูป ลองรูปที่เห็นหน้าและลำตัวชัดๆ',{exact:true}).waitFor();
    assert.deepEqual([await buttons(),await off(other),await page.getByLabel('ชื่อตัวละคร',{exact:true}).inputValue()],[[['สร้างตัวละคร',false],['ยกเลิก',false]],false,'ตาโต']);
    await press();assert.equal(await page.getByText('ไม่เห็นคนในรูป ลองรูปที่เห็นหน้าและลำตัวชัดๆ',{exact:true}).count(),0);
    await choosePeople(page,'p2');
    const made={...people[0],id:'p9',name:'ตาโต'};state.answer=(method,p,body)=>p==='/app/api/studio/characters'?[{characters:[made,...people],episodes}]:known(method,p,body);
    answer([{character:made},201]);
    await form.waitFor({state:'detached'});
    assert.deepEqual([sent().map(r=>r.body.name),await page.getByRole('checkbox',{name:/^(ตาโต|ป้าแก้ว)/}).evaluateAll(all=>all.map(c=>c.getAttribute('aria-checked')))],[['ตาโต','ตาโต'],['true','true']]);
    // The next photo is another order.
    await other.click({trial:true});await page.getByRole('button',{name:'+ อัปโหลดรูปเป็นตัวละคร'}).waitFor();
    assert.deepEqual(state.errors,[]);await context.close();
  }
});
test('People who are not used, and a name from the series, leave a story of any topic alone',async({browser,state})=>{
  Object.assign(state,withPeople());
  const {page}=await open(browser,{state}),composer=page.locator('.composer'),by=label=>composer.getByLabel(label,{exact:true}),from=by(goOn),mode=by('โหมดการเล่าเรื่อง'),photos=by('ใช้ตัวละครจากรูปในเรื่องทั่วไป');
  await ready(page);
  await mode.selectOption('name_story');await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  await choosePeople(page,'p1','p2');
  await by('ชื่อตัวเอก').fill('แบงค์');assert.equal(await from.inputValue(),'new');
  // The name belongs to the series. Here it is hidden and counts for nothing.
  await mode.selectOption('general');await photos.check();
  assert.equal(await from.inputValue(),'e2');
  // The people stay chosen for the next time, but this story is not about them.
  await photos.uncheck();
  const sent=await start(page,state,'ตลาดน้ำยามเช้า');
  assert.deepEqual([sent.characters,sent.continues,sent.anew],[[],undefined,undefined]);
});
test('A server that knows no earlier clips gets the order as before',async({browser,state})=>{
  Object.assign(state,withPeople({episodes:undefined,characters:people.map(({has_photo,...person})=>person)}));
  const {page}=await open(browser,{state}),by=label=>page.locator('.composer').getByLabel(label,{exact:true});
  await ready(page);
  await by('Rendering engine').selectOption('lemo');await by('รูปแบบเรื่อง').selectOption('one_world');
  await by('ใช้ตัวละครจากรูปในเรื่องทั่วไป').check();await choosePeople(page,'p1');
  assert.equal(await by(goOn).isVisible(),false);
  assert.equal(await page.getByText(/มีแค่รูปย่อ$/).count(),0);
  assert.ok(!('continues' in await start(page,state)));
});
test('A draft says with which clip it goes on and who is drawn from the photo again',async({browser,state})=>{
  const show=async continues=>{state.draft={...worldDraft(),continues};return (await readyPage(browser,state)).drawer;};
  await (await show({title:'ลุงชัยกับร่มคันสุดท้าย',number:12,redrawn:[]})).getByText('เล่าต่อจาก EP012 “ลุงชัยกับร่มคันสุดท้าย” · ใช้ตัวละครที่วาดไว้ในตอนนั้น',{exact:true}).waitFor();
  await (await show({title:'ตลาดเช้าวันฝนตก',number:null,redrawn:['ป้าแก้ว']})).getByText('เล่าต่อจาก “ตลาดเช้าวันฝนตก” · “ป้าแก้ว” วาดจากรูปใหม่ เพราะรูปหรือคลิปนั้นเปลี่ยนไปหรือถูกลบแล้ว',{exact:true}).waitFor();
  await (await show({title:'ลุงชัยกับร่มคันสุดท้าย',number:12,redrawn:['ลุงชัย'],anew:true})).getByText('เล่าต่อจาก EP012 “ลุงชัยกับร่มคันสุดท้าย” · “ลุงชัย” วาดใหม่ตามรูป ตามที่คุณเลือก',{exact:true}).waitFor();
  // Also while the script is being written.
  state.draft={...worldDraft(),status:'writing',draft:null,log:[],continues:{title:'ลุงชัยกับร่มคันสุดท้าย',number:12,redrawn:[]}};
  await (await readyPage(browser,state)).drawer.getByText('เล่าต่อจาก EP012 “ลุงชัยกับร่มคันสุดท้าย” · ใช้ตัวละครที่วาดไว้ในตอนนั้น',{exact:true}).waitFor();
  // And while the clip is made.
  state.draft={...worldDraft(),status:'approved',job_id:'00000000-0000-4000-8000-00000000000c',continues:{title:'ลุงชัยกับร่มคันสุดท้าย',number:12,redrawn:[]}};
  const {drawer}=await readyPage(browser,state);
  await drawer.getByRole('region',{name:'ติดตามงาน Lemo',exact:true}).waitFor();
  await drawer.getByText('เล่าต่อจาก EP012 “ลุงชัยกับร่มคันสุดท้าย” · ใช้ตัวละครที่วาดไว้ในตอนนั้น',{exact:true}).waitFor();
});

test('A rewrite in another form says that the story begins anew',async({browser,state})=>{
  const before={title:'ลุงชัยกับร่มคันสุดท้าย',number:12,redrawn:[]},line='รูปแบบนี้เล่าต่อจากตอนก่อนไม่ได้ ร่างใหม่จะเป็นเรื่องใหม่ และวาดตัวละครจากรูป';
  const rewrite=async continues=>{
    state.draft={...worldDraft(),continues};const {drawer}=await readyPage(browser,state);
    await drawer.getByText('สั่งเขียนใหม่ด้วยความยาวหรือรูปแบบเรื่องอื่น',{exact:true}).click();
    const form=drawer.locator('.length-change').getByLabel('รูปแบบเรื่อง',{exact:true}),shown=()=>drawer.getByText(line,{exact:true}).isVisible();
    assert.equal(await shown(),false);await form.selectOption('');const usual=await shown();
    await form.selectOption('one_world');assert.equal(await shown(),false);return usual;
  };
  assert.deepEqual([await rewrite(before),await rewrite(undefined)],[true,false]);
});

test('The list of drafts names a length that is not one minute',async({browser})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['mobile',390,844]]){
    const row=(id,topic,target_seconds)=>({id,topic,target_seconds,status:'ready',created_at:'2026-12-29T03:00:00Z'});
    const state=newState({answer:(method,p)=>method==='GET'&&p==='/app/api/studio/drafts'?[{drafts:[row('d1','แสงบนผิวน้ำ',120),row('d2','เงาในน้ำ',60),row('d3','ร่างเดิม',undefined)]}]:undefined});
    const {page,context}=await open(browser,{width,height,state});
    await ready(page);
    assert.deepEqual(await page.locator('.draft b').allInnerTexts(),['[2 นาที] แสงบนผิวน้ำ','เงาในน้ำ','ร่างเดิม']);
    await noOverflow(page);
    assert.deepEqual(state.errors,[]);
    await context.close();
  }
});

test('Desktop, tablet and mobile layouts do not overflow in linked or separate mode',async({browser,state})=>{
  for(const [name,width,height] of [['desktop',1440,1000],['tablet',820,1180],['mobile',390,844]]){
    const run=newState();
    const {page}=await open(browser,{width,height,state:run});
    const c=await ready(page);
    const tops=async()=>c.box.locator('.lemo-brain').evaluateAll(n=>n.map(x=>Math.round(x.getBoundingClientRect().top)));
    await noOverflow(page);
    if(output)await capture(page,browser,name+'-linked.png');
    await c.mode.selectOption('separate');
    await c.writer.provider.selectOption('anthropic');await c.writer.level.selectOption('high');
    await c.drawer.provider.selectOption('gemini');
    await noOverflow(page);
    const [first,second]=await tops();
    if(name!=='tablet')assert.equal(first===second,name==='desktop',name+' panel rows '+first+'/'+second);
    if(output)await capture(page,browser,name+'-separate.png');
    assert.deepEqual(run.errors,[]);
    for(const context of run.contexts)await context.close();
  }
});

(async()=>{
  if(output)fs.mkdirSync(output,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,args:['--no-sandbox']});
  let failed=0;
  try{
    for(const {name,fn} of tests){
      const state=newState();
      try{await fn({browser,state});assert.deepEqual(state.errors,[]);console.log('PASS '+name);}
      catch(e){failed++;console.error('FAIL '+name+'\n',e);}
      finally{for(const context of state.contexts)await context.close();}
    }
  }finally{await browser.close();}
  console.log((tests.length-failed)+'/'+tests.length+' passed');
  if(failed)process.exit(1);
})();
