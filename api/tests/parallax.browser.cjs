// Local Chromium, no provider/production network. Exercises the real /app document and lazy script.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const read=name=>fs.readFileSync(path.resolve(__dirname,'../src',name),'utf8');
const origin='https://studio.test',id='00000000-0000-4000-8000-000000000001';
const output=process.env.PARALLAX_UI_OUTPUT||'/tmp/parallax-ui';
fs.mkdirSync(output,{recursive:true});
require('tsx/cjs');
const {sampleRow}=require('./parallax-sample.ts');
const {quoteCosts,completedCosts}=require('../src/clip-costs.ts');
const {Board,makeBoard,ParallaxSettings,styles,cameras,transitions,effects}=require('../src/parallax-board.ts');
const {lengthOptions}=require('../src/clip-length.ts');
const caps={enabled:true,production:true,styles,cameras,transitions,effects,fps60:false};
const levels={'gpt-6.3-astra':['low','medium','high','xhigh','max']};
const status={llm:true,web_search:true,provider:'openai',model:'gpt-6.3-astra',models:[{id:'gpt-6.3-astra',label:'Astra',drawing_default:'xhigh',drawing_levels:levels['gpt-6.3-astra']}],
  reasoning:'medium',reasoning_levels:['low','medium','high'],daily_limit:20,drafts_today:0,max_credits:4500,creative:{enabled:true,styles:[]},
  clip_lengths:lengthOptions({max_input_tokens:1200000,max_turns:48,max_credits:4500,max_output_tokens:{}})};
const sample=sampleRow();
const {topic}=sample;
const draft={id,title:topic,topic,draft:sample.draft,creative:{engine:'lemo'},parallax:true,status:'ready',created_at:'2026-12-11T12:00:00Z'};
function board(settings){
  return makeBoard({...sample,parallax:{settings:ParallaxSettings.parse(settings)}});
}
const job={id:'j1',status:'RUNNING',stage:'layers',progress:.41,counts:{main:{done:5,total:6},layers:{done:12,total:24}},scene_id:'s04',reserved_usd:.8,actual_usd:null,max_usd:10,
  assets:[{kind:'main',scene_id:'s02',url:'/app/api/parallax/'+id+'/asset/1'},
    {kind:'composite',scene_id:'s02',url:'/app/api/parallax/'+id+'/asset/2'},
    {kind:'main',scene_id:'s02',url:'https://external.test/blocked.png'}]};
const quote={available:true,items:[{category:'main',units:6,usd:2.3,model:'Fixture model'},{category:'layers',units:24,usd:4.2}],scene_usd:{s01:1.2},estimated_usd:6.5,max_usd:10,previous_usd:0};
async function test(browser,mobile){
  const size=mobile?{width:390,height:844}:{width:1440,height:1100};
  const name=mobile?'mobile':'desktop';
  const page=await browser.newPage({viewport:size,reducedMotion:'reduce'});
  const events=[],errors=[],unexpected=[];
  let feature=false,opened=false,state=null,abortApproval=false;
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>d.accept());
  page.setDefaultTimeout(5500);
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname,post=req.method()==='POST';
    if(url.origin!==origin)return route.abort();
    if(p==='/app')return route.fulfill({contentType:'text/html',body:read('ui.html')});
    const file={'/app/text-video.js':'text-video-ui.js','/app/ugc.js':'ugc-ui.js','/app/social-captions.js':'social-caption-ui.js','/app/trend-search.js':'trend-search-ui.js','/app/parallax.js':'parallax-ui.js'}[p];
    if(file)return route.fulfill({contentType:'application/javascript',body:read(file)});
    const data=req.postDataJSON();
    if(post)events.push({p,data});
    const response=json=>route.fulfill({json});
    if(p.startsWith('/app/api/parallax/'+id+'/asset/')){
      const png=events.find(x=>x.p.endsWith('/reference')).data.data_url;
      return route.fulfill({contentType:'image/png',body:Buffer.from(png.split(',')[1],'base64')});
    }
    if(p.endsWith('/me'))return response({ui_enabled:true,authed:true});
    if(p.endsWith('/studio/status'))return response({...status,parallax:feature});
    if(p.endsWith('/studio/drafts')){
      if(!post)return response({drafts:opened?[draft]:[]});
      opened=true;state={board:board(data.parallax),job:null,revision:'r1',quote,costs:quoteCosts(sample,{resolution:'2K',items:[
        ...quote.items.map(l=>({...l,model:'gemini-nano-banana-3'})),{category:'painting',model:sample.model,units:6}]})};
      return response({id});
    }
    if(p.endsWith('/studio/drafts/'+id))return response(draft);
    if(p.endsWith('/creative/scene-models'))return response({openai:{status:'ready',levels,writing:{status:'ready',levels}}});
    if(p==='/app/api/parallax')return response({...caps,production:!mobile,reason:mobile?'ตรวจสิทธิ์โมเดลก่อนการผลิต':''});
    if(p==='/app/api/parallax/reference')return response({sha256:'a'.repeat(64)});
    if(p.startsWith('/app/api/parallax/'+id)){
      if(p.endsWith('/approve')){
        state.job=structuredClone(job);
        if(abortApproval)return route.abort();
      }
      if(p.endsWith('/save')){state.board=Board.parse(data.board);state.revision='r2';state.job=null;}
      if(p.endsWith('/repair')){state.revision='r3';state.job=null;}
      if(p.endsWith('/cancel'))state.job.status='CANCELLED';
      if(p.endsWith('/resume'))state.job.status='RUNNING';
      if(p.endsWith('/settle')){state.job=null;state.revision='r6';}
      return response(state);
    }
    if(post)unexpected.push(p);
    return response({});
  });
  const by=name=>page.getByLabel(name,{exact:true});
  const btn=name=>page.getByRole('button',{name,exact:true});
  const click=name=>btn(name).click();
  const noOverflow=async()=>assert.ok(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.px-panel,.drawer')].every(n=>n.scrollWidth<=n.clientWidth+1)));
  const engine=by('Rendering engine');
  try{
    await page.goto(origin+'/app');
    await engine.waitFor();
    assert.equal(await engine.locator('option[value=parallax_25d]').count(),0);
    feature=true;
    await page.reload();
    await engine.waitFor();
    assert.deepEqual(await engine.locator('option').evaluateAll(nodes=>nodes.map(n=>n.value)),['classic','lemo','parallax_25d']);
    await engine.selectOption('parallax_25d');
    await by('สไตล์ภาพ Parallax').waitFor();
    assert.equal(await by('สไตล์ภาพ Parallax').locator('option').count(),9);
    assert.equal(await by('ความยาวเป้าหมาย').inputValue(),'60');
    assert.equal(await by('จำนวนเลเยอร์ต่อฉาก').inputValue(),'auto');
    assert.equal(await by('จำนวนเลเยอร์ต่อฉาก').locator('option').count(),11);
    await by('จำนวนเลเยอร์ต่อฉาก').selectOption('12');
    assert.match(await page.locator('.px-metrics').innerText(),/144 เลเยอร์/);
    await by('จำนวนเลเยอร์ต่อฉาก').selectOption('auto');
    assert.match(await page.locator('.px-metrics').innerText(),/12 ฉาก · 48 เลเยอร์/);
    assert.equal(await by('ระดับการคิดเขียนฉาก').inputValue(),'xhigh');
    await noOverflow();
    if(mobile){
      await page.getByText(/ตรวจสิทธิ์โมเดลก่อนการผลิต/).waitFor();
      // Capture the full panel without the fixed bottom navigation in the middle of the screenshot.
      await page.setViewportSize({...size,height:3200});
    }
    const panel=page.locator('.composer .chars').filter({has:engine});
    await panel.evaluate(node=>node.scrollIntoView({block:'start',behavior:'instant'}));
    await panel.screenshot({path:path.join(output,name+'.png')});
    if(mobile)await page.setViewportSize(size);
    await engine.selectOption('lemo');
    assert.equal(await by('สไตล์ภาพ Parallax').isVisible(),false);
    await by('ความยาวคลิป').selectOption('180');
    await engine.selectOption('parallax_25d');
    assert.equal(await by('ความยาวคลิป').isVisible(),false,'Parallax has its own target length');
    await by('ความยาวเป้าหมาย').selectOption('30');
    assert.deepEqual(await by('จำนวนฉาก').locator('option').evaluateAll(nodes=>nodes.map(n=>n.value)),['auto','5','6','7','8']);
    await by('จำนวนฉาก').selectOption('6');await by('จำนวนเลเยอร์ต่อฉาก').selectOption('4');
    await by('จำนวนเลเยอร์ต่อฉาก').selectOption('auto');
    await by('หัวข้อเรื่อง').fill(topic);
    await click('เริ่มค้นและวางสตอรีบอร์ด');
    assert.equal(events.length,0);
    await by('อนุมัติเฉพาะการค้นและเขียนบท').check();
    await by('สไตล์ภาพ Parallax').selectOption('custom');
    await click('เริ่มค้นและวางสตอรีบอร์ด');assert.equal(events.length,0);
    await by('แนวภาพที่ต้องการ').fill('แสงอุ่นยามเช้า');
    await page.getByText('ภาพอ้างอิงและการตั้งค่าขั้นสูง',{exact:true}).click();
    assert.deepEqual(await by('เฟรมต่อวินาที').locator('option').allTextContents(),['30 fps']);
    await by('อัปโหลดภาพอ้างอิง').setInputFiles({name:'style.png',mimeType:'image/png',buffer:await page.screenshot({clip:{x:0,y:0,width:48,height:48}})});
    await page.getByText('แนบภาพอ้างอิงแล้ว',{exact:true}).waitFor();
    await by('ระดับการคิดเขียนฉาก').selectOption('max');
    await click('เริ่มค้นและวางสตอรีบอร์ด');
    await by('บทพากย์ s01').waitFor();
    const creation=events.find(e=>e.p.endsWith('/studio/drafts')).data;
    assert.equal(creation.parallax_planning_approved,true);assert.equal(creation.auto_produce,false);assert.equal('target_seconds' in creation,false);
    assert.equal(creation.parallax.scene_brain.reasoning,'max');assert.equal(creation.parallax.writing_brain.reasoning,'medium');
    assert.equal(creation.parallax.reference,'a'.repeat(64));assert.equal(creation.parallax.scene_count,6);
    assert.equal(creation.parallax.resolution,'2K');
    assert.equal(new URL(page.url()).hash,'#parallax-job='+id);
    await noOverflow();
    await page.locator('.toast').waitFor({state:'hidden'});
    await page.locator('.drawer').screenshot({path:path.join(output,name+'-review.png')});
    const approve=page.getByRole('button',{name:/^อนุมัติผลิต/});
    const prices=page.locator('.clip-cost');
    assert.ok(await prices.isVisible());
    assert.ok((await prices.innerText()).includes('$0.3024 · ฿10.28'));
    assert.ok((await prices.innerText()).includes('Text to Image'));
    assert.ok((await prices.innerText()).includes('LLM'));
    assert.ok((await prices.innerText()).includes('$1 = ฿34'));
    await prices.screenshot({path:path.join(output,name+'-cost.png')});
    assert.ok(await approve.isDisabled());
    await by('บทพากย์ s01').fill('จะเป็นอย่างไร ถ้าเก็บแสงดาวไว้ได้');
    assert.equal(await approve.isVisible(),false);
    await page.locator('[data-scene=s01] summary').first().click();
    await by('กล้อง s01').selectOption('hold');
    const layerSelect=by('จำนวนเลเยอร์ s01'),baseCount=await layerSelect.inputValue();
    await layerSelect.selectOption('12');
    assert.ok((await page.locator('[data-scene=s01] .px-data').innerText()).includes('Hero Shot'));
    await click('บันทึกและขอราคาใหม่');
    await page.getByText(/ระบุวัตถุอย่างน้อย 3 ตัวอักษร/).waitFor();
    assert.equal(events.filter(e=>e.p.endsWith('/save')).length,0);
    await by('เลเยอร์ 11 · โปร่งใส s01').fill('ต้นสน');
    await layerSelect.selectOption(baseCount);
    await layerSelect.selectOption('12');
    assert.equal(await by('เลเยอร์ 11 · โปร่งใส s01').inputValue(),'ต้นสน');
    await layerSelect.selectOption(baseCount);
    await page.locator('[data-scene=s01] summary').last().click();
    assert.match(await page.locator('[data-scene=s01] .px-data').innerText(),/ตั้งกล้องนิ่ง/);
    await by('รูปแบบข้อความ s01').selectOption('fact');
    await by('ข้อความบนภาพ s01').fill('แสงดาว');
    await by('จังหวะคำครั้งที่ s01').fill('1');
    await click('บันทึกและขอราคาใหม่');
    await by('ยืนยันวงเงินผลิต').waitFor();
    assert.equal(events.at(-1).data.board.scenes[0].camera,'hold');
    assert.equal(events.at(-1).data.revision,'r1');
    assert.equal(events.at(-1).data.board.scenes[0].keyword_occurrence,0);
    assert.deepEqual(events.at(-1).data.board.scenes[0].overlay,{kind:'fact',text:'แสงดาว'});
    await by('ยืนยันวงเงินผลิต').check();
    await approve.evaluate(n=>{n.click();n.click();});
    await by('ความคืบหน้าการผลิต').waitFor();
    assert.equal(events.filter(e=>e.p.endsWith('/approve')).length,1);
    assert.deepEqual(events.at(-1).data,{revision:'r2',confirm:true});
    assert.equal(await by('ความคืบหน้าการผลิต').getAttribute('value'),'0.41');
    assert.equal(await by('บทพากย์ s01').isDisabled(),true);
    assert.match(await by('ความคืบหน้างาน').innerText(),/12 \/ 24/);
    assert.equal(await page.locator('.px-assets img').count(),2);
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('.px-assets img')).every(i=>i.naturalWidth===48));
    const card=await page.evaluate(({job,id})=>{
      const card=mkCard('test');
      patchJob(card,{...job,kind:'lemo_director',draft_id:id});
      return [card.mode,card.fill.style.width,card.bar.getAttribute('aria-valuenow'),card.who.textContent,card.act.childElementCount];
    },{job,id});
    assert.deepEqual(card,['parallax','41%','41','แยกเลเยอร์',1]);
    await page.reload();await by('ความคืบหน้าการผลิต').waitFor();
    await page.locator('.drawer').screenshot({path:path.join(output,name+'-progress.png')});
    assert.equal(events.filter(e=>e.p.endsWith('/approve')).length,1);
    await click('ยกเลิกงาน');await click('ทำต่อในวงเงินเดิม');
    await btn('ยกเลิกงาน').waitFor();
    state.job.status='RECONCILIATION';await click('ตรวจสถานะอีกครั้ง');
    await page.getByText('ต้องตรวจผลคำขอเดิม',{exact:true}).first().waitFor();
    assert.equal(await btn('ตรวจราคาซ่อม').count(),0);assert.equal(await btn('ทำต่อในวงเงินเดิม').count(),0);
    state.job.status='FAILED';await click('ตรวจสถานะอีกครั้ง');
    await by('ส่วนที่ต้องซ่อม s04').selectOption('l2');
    await page.locator('[data-scene=s04]').getByRole('button',{name:'ตรวจราคาซ่อม'}).click();
    await by('ยืนยันวงเงินผลิต').waitFor();
    assert.deepEqual(events.at(-1).data,{revision:'r2',scene_id:'s04',asset:'l2'});
    assert.equal(events.filter(e=>e.p.endsWith('/approve')).length,1);
    abortApproval=true;await by('ยืนยันวงเงินผลิต').check();await approve.click();
    await page.locator('.px-notice').getByRole('button',{name:'ตรวจสถานะอีกครั้ง'}).click();
    await by('ความคืบหน้าการผลิต').waitFor();
    assert.equal(events.filter(e=>e.p.endsWith('/approve')).length,2);
    state.job.status='RATE_LIMITED';
    await click('ตรวจสถานะอีกครั้ง');
    await btn('ทำต่อในวงเงินเดิม').waitFor();
    assert.equal(await btn('ยกเลิกงาน').count(),0);
    state.costs=completedCosts({...sample,engine:'parallax_25d',calls:[
      {category:'images',call_key:'main:s01:xxx',status:'complete',actual_usd:'0.12',model:'gemini-nano-banana-3',usage:{outputs:1}},
      {category:'narration',call_key:'audio:s01',status:'complete',actual_usd:null,model:'eleven_v4',usage:{units:670}}]});
    state.job.status='READY_TO_POST';
    state.job.progress=1;
    state.job.folder_url='https://drive.google.com/drive/folders/fixture';
    await click('ตรวจสถานะอีกครั้ง');
    await page.getByRole('link',{name:/เปิดไฟล์ที่ส่งมอบ/}).waitFor();
    assert.ok((await prices.innerText()).includes('ต้นทุนต่อคลิป'));
    assert.ok((await prices.innerText()).includes('$0.12 · ฿4.08'));
    await prices.screenshot({path:path.join(output,name+'-done-cost.png')});
    assert.equal(await btn('ทำต่อในวงเงินเดิม').count(),0);
    assert.equal(await by('ความคืบหน้าการผลิต').getAttribute('value'),'1');
    state.job=null;state.revision='r4';state.quote={...quote,confirm:['music_rights']};abortApproval=false;
    await page.reload();
    const rights=page.locator('.px-consent');
    await rights.waitFor();
    assert.match(await rights.innerText(),/ยังไม่ได้ยืนยันสิทธิ์ใช้เพลง/);
    assert.equal(await rights.evaluate(n=>getComputedStyle(n).borderTopColor),await page.evaluate(()=>{
      const probe=document.createElement('span');probe.style.color='var(--bad)';document.body.append(probe);
      const color=getComputedStyle(probe).color;probe.remove();return color;}));
    await rights.screenshot({path:path.join(output,name+'-music-rights.png')});
    await by('ยืนยันวงเงินผลิต').check();
    assert.ok(await approve.isDisabled());
    await by('ยืนยันสิทธิ์ใช้เพลง').check();
    assert.equal(await approve.isDisabled(),false);
    await by('ยืนยันสิทธิ์ใช้เพลง').uncheck();
    assert.ok(await approve.isDisabled());
    await by('ยืนยันสิทธิ์ใช้เพลง').check();
    await approve.click();
    await by('ความคืบหน้าการผลิต').waitFor();
    assert.deepEqual(events.at(-1).data,{revision:'r4',confirm:true,music_rights:true});
    state.job=null;state.revision='r5';
    state.quote={...quote,max_usd:10,estimated_usd:32.8905,required_usd:32.8905,available:false,
      reason:'วงเงินไม่พอ · เพดาน $10.00 แต่แผนนี้ต้องใช้ $32.90 เพิ่มเพดานหรือลดจำนวนเลเยอร์'};
    await page.reload();
    const raise=btn('ปรับเพดานเป็น $33.00 แล้วขอราคาใหม่');
    await raise.waitFor();
    assert.equal(await approve.count(),0);
    await page.locator('.px-budget').screenshot({path:path.join(output,name+'-budget.png')});
    const saves=events.length;
    await raise.click();
    for(let i=0;i<50&&events.length===saves;i++)await page.waitForTimeout(100);
    assert.equal(events.at(-1).p.endsWith('/save'),true);
    assert.equal(events.at(-1).data.revision,'r5');
    assert.equal(events.at(-1).data.board.settings.max_usd,33);
    const lost='5c1d597e-5e26-4db7-af25-dc34ad2f5a68';
    state.quote={...quote};
    state.job={...structuredClone(job),status:'RECONCILIATION',stage:'MAIN',scene_id:'s01',
      error:'main · ImageProviderError · response_too_large · รอตรวจผลคำขอเดิม '+lost,
      unresolved:[{id:lost,item:'main:s01',category:'images',reserved_usd:.31,error:'ImageProviderError'}]};
    await page.reload();
    const settle=btn('ปิดคำขอเดิมและขอใบราคาใหม่');
    await settle.waitFor();
    assert.ok(await settle.isDisabled());
    assert.match(await page.locator('.px-settle').innerText(),/ภาพหลัก · ฉาก s01[\s\S]*\$0\.31/);
    await page.locator('.px-settle').screenshot({path:path.join(output,name+'-settle.png')});
    await by('ยอมรับยอดคำขอเดิม ภาพหลัก · ฉาก s01').check();
    const before=events.length;
    await settle.click();
    for(let i=0;i<50&&events.length===before;i++)await page.waitForTimeout(100);
    assert.equal(events.at(-1).p.endsWith('/settle'),true);
    assert.deepEqual(events.at(-1).data,{job_id:job.id,call_id:lost,confirm:true});
    state.revision='r7';
    state.job={...structuredClone(job),status:'FAILED',stage:'visual_qa',scene_id:'s01',assets:[],
      error:'visual_qa · ValueError · composite misalignment or missing content: MAE 21.407, changed area 16.4%, most in l3 62%'};
    await page.reload();
    const picker=by('ส่วนที่ต้องซ่อม s01');
    await picker.waitFor();
    assert.equal(await picker.inputValue(),'l3');
    const advice=page.locator('[data-scene="s01"] .px-warning',{hasText:'ภาพซ้อนไม่ตรงภาพหลัก'});
    assert.match(await advice.innerText(),/เลเยอร์ 3 มากที่สุด 62%/);
    await advice.screenshot({path:path.join(output,name+'-layer-qa.png')});
    assert.equal(await by('ส่วนที่ต้องซ่อม s02').inputValue(),'render');
    state.job=null;state.quote={...quote,estimated_usd:null,available:false,reason:'ยังไม่ได้ยืนยันเพดานค่าใช้จ่าย'};
    await page.reload();
    await page.getByText('ยังไม่ได้ยืนยันเพดานค่าใช้จ่าย',{exact:true}).waitFor();
    assert.equal(await approve.count(),0);
    assert.equal(await by('ยืนยันวงเงินผลิต').count(),0);
    await noOverflow();assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
    console.log('PASS',name,'configuration, board, budget, durability, repair, approval response loss');
  }catch(error){console.error(errors);console.error((await page.locator('body').innerText()).slice(-900));throw error;}
  finally{await page.close();}
}
async function trial(browser){
  const page=await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(5000);
  let requests=0,paidRefusal=false;
  const quote={imageModel:'gemini-nano-banana-3',voiceModel:'eleven_v4',text:'ทดสอบ',maxUsd:1.47};
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname;
    if(url.origin!==origin)return route.abort();
    if(p==='/app')return route.fulfill({contentType:'text/html',body:read('ui.html')});
    if(p==='/app/parallax.js')return route.fulfill({contentType:'application/javascript',body:read('parallax-ui.js')});
    if(p.endsWith('/me'))return route.fulfill({json:{ui_enabled:true,authed:true}});
    if(p.endsWith('/parallax-trial')){
      if(req.method()==='POST'){
        const submissions=[{confirm:true,revision:'trial'},{confirm:true,revision:'recover',resume:'images-402'},
          {confirm:true,revision:'corrected',resume:'images-400'}];
        assert.deepEqual(req.postDataJSON(),submissions[requests]);
        requests++;
        return route.fulfill({json:{id}});
      }
      if(paidRefusal){
        const done=requests===3,legacy=requests===2;
        return route.fulfill({json:{job:{quote:requests>1?{...quote,reuse:true,correction:done,maxUsd:1.46}:quote,status:done?'TRIAL_DONE':'FAILED',
          result:done?{video:{ok:true,size:[1080,1920],duration:4.7,frames:141,fps:30,integrated_lufs:-14}}:{errors:{main:legacy?'http_400':'http_402'}}},
          calls:[],media:[],retry:done?null:legacy?{revision:'corrected',resume:'images-400',maxUsd:1.46}:{revision:'recover',resume:'images-402',maxUsd:1.46}}});
      }
      const refused={call_key:'voice:refused:'+id,status:'reconciled',actual_usd:'0',model:'eleven_v4'};
      return route.fulfill({json:requests?{job:{quote,status:'FAILED',result:{errors:{decompose:'timeout'}}},calls:[refused],media:[]}:{revision:'trial',quote}});
    }
    return route.abort();
  });
  await page.goto(origin+'/app#parallax-trial');
  const send=page.getByRole('button',{name:'ทดสอบภาพและเสียงจริง'});
  await send.waitFor();
  assert.ok(await send.isDisabled());
  await page.getByRole('button',{name:'ตรวจสถานะอีกครั้ง'}).click();
  await page.getByRole('checkbox').check();
  assert.equal(requests,0);
  await send.click();
  await page.getByText('ทดสอบได้ไม่ครบ').waitFor();
  await page.reload();
  await page.getByText(/ไม่ผ่าน · timeout/).waitFor();
  await page.getByText('พากย์ภาษาไทย · eleven_v4',{exact:true}).waitFor();
  assert.equal(await send.count(),0);
  assert.equal(requests,1);
  paidRefusal=true;
  await page.reload();
  const recover=page.getByRole('button',{name:'ลองสร้างภาพอีกครั้ง ใช้เสียงเดิม'});
  await recover.waitFor();
  assert.ok(await recover.isDisabled());
  await page.getByRole('checkbox',{name:'ยืนยันการลองใหม่เฉพาะภาพ'}).check();
  assert.equal(requests,1);
  await recover.click();
  await page.getByText(/แก้รูปแบบคำขอภาพแล้ว/).waitFor();
  await page.reload();
  await page.getByText(/Google ไม่รับคำขอภาพ/).waitFor();
  assert.equal(requests,2);
  assert.ok(await recover.isDisabled());
  assert.equal(await send.count(),0);
  await page.getByRole('checkbox',{name:'ยืนยันการลองใหม่เฉพาะภาพ'}).check();
  await recover.click();
  await page.getByText('ประกอบและตรวจคลิปแล้ว').waitFor();
  await page.reload();
  await page.getByText(/ไม่มีคำขอพากย์ใหม่/).waitFor();
  assert.equal(await recover.count(),0);
  assert.equal(requests,3);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.close();
  console.log('Private trial on mobile: approval, refresh, failure and reload passed');
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/chromium',args:['--no-sandbox']});
  try{await trial(browser);await test(browser,false);await test(browser,true);}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
