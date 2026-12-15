const {chromium,webkit,devices}=require('playwright-core');const fs=require('fs'),http=require('http'),assert=require('assert/strict');
const root=require('path').resolve(__dirname,'../..');const fixture=JSON.parse(fs.readFileSync(root+'/lemo-worker/tests/fixtures/dream.json'));const plan=fixture.creative;
const styles=JSON.parse(fs.readFileSync(root+'/api/src/lemo-styles.json'));
const previews=JSON.parse(fs.readFileSync(root+'/api/src/lemo-style-previews.json'));
const weights={relevance:.3,storytelling:.25,emotion:.15,characters:.1,continuity:.1,feasibility:.1};
const ranked=plan.candidates.map(c=>({...c,score:Object.entries(weights).reduce((a,[k,v])=>a+c.scores[k]*v,0)})).sort((a,b)=>b.score-a.score);
const settings={version:1,engine:'lemo',mode:'auto',locked:false,tts_model:'eleven_v4',sfx_model:'eleven_text_to_sound_v3',max_usd:10,weights};
const incidentTitle='คนชื่อแว่นในไทยมีกี่คน แล้วกี่คนใส่แว่น?';
const d={id:'10000000-0000-0000-0000-000000000888',status:'ready',topic:incidentTitle,story_mode:'general',draft:{title_th:incidentTitle,script:fixture.script},storyboard:{script:fixture.script,creative:plan},creative:{engine:'lemo',settings,selection:{selected:ranked[0],alternatives:ranked.slice(1),plan,low_confidence:false}},model:'gpt-6.1-sol',usage:{input_tokens:0,output_tokens:0},source_text:'Mock source fixture'};
const calls=[], errors=[];
const output=process.env.LEMO_UI_OUTPUT||'/tmp/lemo-ui';
const jobId='10000000-0000-0000-0000-000000000889';
let revision=1, jobStatus='FAILED',repairReview=false,phase='failed',jobReads=0,failNextRead=false;
let cancelledChecks=0;
const phases={
  cancelled:{title:'ยกเลิกแล้ว',detail:'ตรวจไฟล์จากคำขอเดิม',terminal:true,action:'inspect',progress:0},
  checking:{title:'กำลังตรวจไฟล์ของงานที่ยกเลิก',detail:'กำลังเทียบไฟล์กับคำขอ executor เดิม',terminal:false,action:'wait',progress:null},
  recovered:{title:'ยกเลิกแล้ว · รอยืนยันใบราคาซ่อม',detail:'กู้ไฟล์ได้ 1 ฉาก (cover) · ตรวจใบราคางานที่เหลือเพื่อซ่อมต่อ',terminal:true,action:'approve',progress:1/8},
  failed:{title:'พบข้อผิดพลาด',detail:'ฉาก cover หยุดตอนเริ่มเรนเดอร์ หน้าแสดงฉากยังไม่พร้อมสร้างเฟรม ตรวจผลคำขอเดิมก่อนซ่อม',scene:'cover',terminal:true,action:'inspect',progress:0},
  awaiting_approval:{title:'รอยืนยันใบราคาซ่อม',detail:'ต้องเขียนฉาก cover ใหม่และเรนเดอร์เฉพาะงานที่เหลือ',scene:'cover',terminal:true,action:'approve',progress:0},
  queued:{title:'รอคิว',detail:'ยืนยันใบราคาแล้ว รอ worker รับงาน',terminal:false,action:'wait',progress:null},
  repairing:{title:'เริ่มซ่อมฉาก',detail:'กำลังโหลด source และเสียงเดิม',scene:'cover',terminal:false,action:'wait',progress:null},
  rendering:{title:'กำลังเรนเดอร์',detail:'กำลังสร้างเฟรมของฉาก cover',scene:'cover',terminal:false,action:'wait',progress:3/8},
  composing:{title:'กำลังประกอบคลิป',detail:'กำลังรวมภาพกับเสียงเดิม',terminal:false,action:'wait',progress:null},
  complete:{title:'เสร็จแล้ว',detail:'มีไฟล์คลิปพร้อมใช้งาน',terminal:true,action:'none',progress:1}
};
const projection=()=>({phase,...phases[phase],total_scenes:8,completed_scenes:['complete','composing'].includes(phase)?8:phase==='rendering'?3:phase==='recovered'?1:0,pending_costs:21});

let removed=false;
const hybrid=process.env.HF_SMOKE==='1';
const extra=hybrid?{hyperframes:{renderer:'hybrid',feature:'lemo',version:'0.10.45',effect:'data',segments:['s1'],reason:'นำสายตาสู่ข้อมูล'},
  hf_cost:{license_usd:0,estimate_usd:.002,fx:34}}:{};
const quote=()=>({...extra,
  writing_brain:d.creative.settings.writing_brain,scene_brain:d.creative.settings.scene_brain,
  revision:'mock-revision-'+revision,quote_hash:'mock-quote-'+revision,
  items:['planning','style','coding','narration','sfx','music','compute','other'].map((category,i)=>({
    category,quantity:[0,0,8,100,2,0,1,0][i],estimated_usd:[0,0,null,null,null,0,null,0][i]})),
  unknown:['coding','narration','sfx','compute'],known_total_usd:0,planning_usage:{input_tokens:0,output_tokens:0},
  lemo_approval:{available:true,max_usd:d.creative.settings.max_usd,
    allocations:Object.fromEntries(['coding','narration','sfx','compute'].map(category=>[category,d.creative.settings.max_usd/4])),
    unknown_ack_required:true,style_ack_required:false},
  gates:{enabled:true,blockers:[]}
});
fs.mkdirSync(output,{recursive:true});
const server=http.createServer((req,res)=>{const path=req.url.split('?')[0];res.setHeader('Content-Type',path.endsWith('.js')?'application/javascript':'text/html; charset=utf-8');const file={'/app/text-video.js':'text-video-ui.js','/app/ugc.js':'ugc-ui.js','/app/social-captions.js':'social-caption-ui.js','/app/trend-search.js':'trend-search-ui.js'}[path]||'ui.html';res.end(fs.readFileSync(root+'/api/src/'+file));});
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=process.env.LEMO_UI_WEBKIT==='1'?await webkit.launch():await chromium.launch({executablePath:process.env.LEMO_CHROMIUM||'/usr/bin/chromium',args:['--no-sandbox']});
try{const page=await browser.newPage(process.env.LEMO_UI_MOBILE==='1'?devices['iPhone 13']:{viewport:{width:1440,height:1100},deviceScaleFactor:1});page.on('pageerror',e=>errors.push(e.message));
await page.route('**/app/api/**',async route=>{const req=route.request(),path=new URL(req.url()).pathname;let data={};
if(['POST','PATCH'].includes(req.method())){
  if(req.headers()['x-motion-ui']!=='1')return route.fulfill({status:400,json:{error:'bad request'}});
  calls.push({method:req.method(),path,body:req.postData()?req.postDataJSON():null});
}
if(path.endsWith('/scene-models')){
  const full=['low','medium','high','xhigh','max'];
  const models={'gpt-6.1-sol':full,'gpt-6.3-astra':full,'gpt-5.1':full.slice(0,3)};
  const levels={...models};if(removed)delete levels['gpt-6.3-astra'];
  data={openai:{status:'ready',models:Object.keys(levels),levels,writing:{status:'ready',levels:models}},
    gemini:{status:'unset',models:[],levels:{}},
    anthropic:{status:'ready',models:['claude-sonnet-4-6'],levels:{'claude-sonnet-4-6':['low','medium','high','max']}}};
}
else if(path.endsWith('/me'))data={ui_enabled:true,authed:true};
else if(path.endsWith('/studio/status'))data={llm:true,web_search:true,models:[{id:'gpt-6.1-sol',label:'GPT-6.1 Sol'}],model:'gpt-6.1-sol',reasoning_levels:['medium'],reasoning:'medium',formats:{},daily_limit:100,drafts_today:0,max_credits:6000,creative:{enabled:true,development:false,styles,...(hybrid?{hyperframes:{lemo:true,version:'0.10.45'}}:{})}};
else if(path==='/app/api/studio/drafts'&&req.method()==='POST'){const {model,reasoning,creative}=req.postDataJSON();
  Object.assign(d,{model,reasoning});Object.assign(d.creative.settings,creative);data={id:d.id};}
else if(path==='/app/api/studio/drafts')data={drafts:[]};
else if(path.startsWith('/app/api/studio/drafts/'))data=d;
else if(path.endsWith('/studio/characters'))data={characters:[]};
else if(path==='/app/api/working')data={jobs:[{id:jobId,title:d.topic,kind:'lemo',draft_id:d.id,status:jobStatus,stage:'RENDERING',tracking:projection()}],drafts:[]};
else if(path.endsWith('/episodes'))data={episodes:[],counts:{ready:0,used:0,working:0}};
else if(path.endsWith('/studio/styles'))data={styles:[]};
else if(path.endsWith('/studio/music-default'))data={available:false,candidates:[]};
else if(path.endsWith('/estimate'))data=quote();
else if(path==='/app/api/creative/'+d.id&&req.method()==='PATCH'){
  const edit=req.postDataJSON();
  d.creative.settings=edit.settings;d.creative.selection.plan=edit.plan;d.storyboard.script=edit.script;
  revision++;data={ok:true};
}
else if(path==='/app/api/creative/'+d.id+'/approve'){
  d.status='submitted';d.job_id=jobId;d.job_status=jobStatus;data={id:jobId};
}
else if(path==='/app/api/creative/jobs/'+jobId){
  jobReads++;
  if(failNextRead){failNextRead=false;return route.fulfill({status:503,json:{error:'บริการสถานะยังไม่พร้อม'}});}
  data={id:jobId,tracking:projection(),status:jobStatus,stage_results:repairReview?{LEMO_RECOVERY:{state:'awaiting_approval',revision:'mock-repair',pricing:{within_cap:true,price_hash:'mock-rate',items:[]},message:'ตรวจงานเดิมแล้ว',quote:{
    allocations:{compute:.3,coding:0},max_usd:.3,brain:{provider:'openai',model:'gpt-6.1-sol'},reused:[],render:['cover'],write:['cover'],replaces:{cover:'old'},sources:{},rewrite_sources:{cover:{source_key:'saved'}}}}}:{},stage:'RENDERING',progress:.25,assets:[],calls:[],error:jobStatus==='FAILED'?'AmbiguousCall at cover':null};
  if(hybrid)data.rendering={...extra,pending:1,known_usd:null,repairs:0,by_category:{compute:null},qa:'pending'};
  if(phase==='checking')data.stage_results={LEMO_RECOVERY:{state:'inspect',cancellation_id:'cancelled-fixture'}};
  if(phase==='recovered'){
    const report=data.stage_results.LEMO_RECOVERY;
    Object.assign(report,{checked_at:'2026-12-11T10:00:00Z',cancellation_id:'cancelled-fixture',recovered_scenes:['cover']});
    Object.assign(report.quote,{reused:['cover'],write:['cta'],render:['cta'],replaces:{},rewrite_sources:{}});
  }
}
else if(path==='/app/api/creative/jobs/'+jobId+'/inspect'&&jobStatus==='CANCELLED'){
  cancelledChecks++;phase='checking';repairReview=false;data={ok:true,id:jobId};
}
else if(path==='/app/api/creative/jobs/'+jobId+'/inspect'){repairReview=true;phase='awaiting_approval';data={ok:true,id:jobId};}
else if(path==='/app/api/creative/jobs/'+jobId+'/approve-repair'){
  repairReview=false;phase='queued';jobStatus=d.job_status='NEW';failNextRead=true;
  // The backend committed the approval. Simulate losing the acknowledgement and then one status read.
  return route.abort('failed');
}
else if(path==='/app/api/creative/capabilities')data={styles:styles.map(style=>({...style,preview:previews[style.id]}))};
else if(path.startsWith('/app/api/creative/'))data={ok:true};
await route.fulfill({json:data});});
await page.goto('http://127.0.0.1:'+server.address().port+'/app/');await page.getByLabel('Rendering engine').waitFor();assert.equal(await page.getByLabel('โมเดลเสียง',{exact:true}).inputValue(),'eleven_v4');
await page.getByLabel('Rendering engine').selectOption('lemo');
if(hybrid){
  await page.getByText('ขั้นสูง · ตัวเรนเดอร์',{exact:true}).click();
  await page.getByLabel('ตัวเรนเดอร์',{exact:true}).selectOption('hybrid');
}
const createBrain=page.getByLabel('ผู้ให้บริการเขียนฉาก',{exact:true});
await createBrain.locator('option[value=gemini]:disabled').waitFor({state:'attached'});
const pair=page.locator('.composer .lemo-pair');
const linkMode=pair.getByLabel('การใช้โมเดล Lemo');
const writer=pair.getByLabel('โมเดลเขียนบท',{exact:true});
const writerLevel=pair.getByLabel('ระดับการคิดเขียนบท');
const drawLevel=pair.getByLabel('ระดับการคิดเขียนฉาก');
assert.equal(await linkMode.inputValue(),'linked');
await writer.selectOption('gpt-6.3-astra');
assert.equal(await writerLevel.inputValue(),'medium');assert.equal(await drawLevel.inputValue(),'xhigh');
await writer.selectOption('gpt-5.1');
assert.equal(await drawLevel.inputValue(),'high');
await writer.selectOption('gpt-6.3-astra');
assert.equal(await drawLevel.inputValue(),'xhigh');
const panels=await pair.locator('.lemo-brain').evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().top));
assert.equal(panels[0]===panels[1],process.env.LEMO_UI_MOBILE!=='1');
assert.match(await pair.locator('.lemo-picked:visible').innerText(),/gpt-6.3-astra/);
const capture=async name=>{
  await pair.evaluate(n=>n.scrollIntoView({block:'start',behavior:'instant'}));
  await pair.screenshot({path:output+'/'+name+'.png'});
};
await capture('linked');
await drawLevel.selectOption('max');
await writer.selectOption('gpt-5.1');
assert.equal(await drawLevel.locator('option[value=max]:enabled').count(),0);
assert.match(await pair.innerText(),/ไม่รองรับระดับ max/);
await writer.selectOption('gpt-6.3-astra');
removed=true;await pair.getByText('อัปเดตโมเดล').click();
await pair.getByText(/สมองวาดฉาก · gpt-6.3-astra ใช้ไม่ได้/).waitFor();
removed=false;await pair.getByText('อัปเดตโมเดล').click();
await pair.getByText(/สมองวาดฉาก · gpt-6.3-astra ใช้ไม่ได้/).waitFor({state:'hidden'});
assert.equal(await writer.inputValue(),'gpt-6.3-astra');
await linkMode.selectOption('separate');
await createBrain.selectOption('anthropic');assert.equal(await page.getByLabel('โมเดลเขียนฉาก',{exact:true}).inputValue(),'claude-sonnet-4-6');
await drawLevel.selectOption('max');
await capture('separate');
assert.ok(await pair.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
const mode=page.getByLabel('การเลือกสไตล์');
assert.equal(await mode.inputValue(),'auto');
await mode.selectOption('manual');
const picker=page.getByLabel('สไตล์ Lemo',{exact:true});
assert.equal(await picker.locator('option').count(),99);
assert.equal(await picker.locator('optgroup').count(),15);
await picker.selectOption('glass-product');await page.getByLabel('หัวข้อเรื่อง',{exact:true}).fill(incidentTitle);
await page.screenshot({path:(process.env.LEMO_UI_OUTPUT||'/tmp/lemo-ui')+'/create-engine.png',fullPage:true});
await page.getByRole('button',{name:'เริ่มค้นและเขียน',exact:true}).click();
const production=page.getByLabel('ยืนยันการผลิต Lemo',{exact:true});
const confirm=production.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true});
await confirm.waitFor();
assert.ok(await confirm.isEnabled());
assert.equal(await production.locator('input:visible,select:visible,textarea:visible').count(),0);
const narration=page.getByLabel('บทฉาก s1',{exact:true});
assert.equal(await narration.isVisible(),false);
assert.match(await production.innerText(),/\$10\.00 · ฿340\.00/);
if(hybrid){
  assert.equal(calls[0].body.creative.hf_mode,'hybrid');
  assert.match(await production.innerText(),/HyperFrames 0\.10\.45/);
}
assert.equal(calls.length,1);
assert.deepEqual(calls[0].body.characters,[]);assert.deepEqual(calls[0].body.creative.scene_brain,{provider:'anthropic',model:'claude-sonnet-4-6',reasoning:'max'});
assert.deepEqual(calls[0].body.creative.writing_brain,{provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'});
assert.equal(calls[0].body.creative.brain_mode,'separate');
assert.match(await production.innerText(),/Claude \/ claude-sonnet-4-6 \/ max/);
assert.match(await production.innerText(),/OpenAI \/ gpt-6.3-astra \/ medium/);
assert.equal(calls[0].body.creative.engine,'lemo');
assert.equal(calls[0].body.creative.manual_style,'glass-product');
await page.screenshot({path:output+'/ready-to-produce.png'});
const stored=structuredClone(d.creative.settings);
// The linked choice has become writer-only while the draft was closed.
d.creative.settings.brain_mode='linked';
d.creative.settings.scene_brain={...stored.writing_brain,reasoning:'high'};
removed=true;
await page.reload();
await confirm.waitFor();
const drawerPair=page.locator('#drawer, [role=dialog]').last().locator('.lemo-pair');
await drawerPair.getByText(/สมองวาดฉาก · gpt-6.3-astra ใช้ไม่ได้/).waitFor({state:'attached'});
await confirm.click();
await drawerPair.getByText(/สมองวาดฉาก · gpt-6.3-astra ใช้ไม่ได้/).waitFor();
assert.equal(await drawerPair.getByLabel('การใช้โมเดล Lemo').inputValue(),'linked');
assert.equal(calls.length,1);
removed=false;
delete d.creative.settings.writing_brain;delete d.creative.settings.brain_mode;
d.creative.settings.scene_brain={provider:'openai',model:d.model};
await page.reload();
await confirm.waitFor();
assert.match(await production.innerText(),/OpenAI \/ gpt-6.3-astra \/ medium/);
d.creative.settings=stored;
await page.reload();
await confirm.waitFor();
assert.equal(calls.length,1);
assert.match(await production.innerText(),/Claude \/ claude-sonnet-4-6 \/ max/);

await page.locator('summary').filter({hasText:'ปรับบท สไตล์ และรายละเอียดฉาก'}).click();
assert.equal(await narration.inputValue(),fixture.script[0].text);
const reviewPair=page.locator('#drawer, [role=dialog]').last().locator('.lemo-pair');
assert.equal(await reviewPair.getByLabel('ระดับการคิดเขียนฉาก').inputValue(),'max');
assert.equal(await reviewPair.getByLabel('โมเดลเขียนบท').inputValue(),'gpt-6.3-astra');
await page.getByLabel('เปลี่ยนฉาก s1').selectOption('dissolve');
assert.ok(await confirm.isDisabled());
await page.locator('#drawer, [role=dialog]').last().getByLabel('ผู้ให้บริการเขียนฉาก',{exact:true}).selectOption('openai');
const reviewPicker=page.getByLabel('สไตล์หลัก',{exact:true}),reviewMode=page.getByLabel('การเลือกสไตล์ตอนตรวจบท');
assert.equal(await reviewPicker.locator('option').count(),99);
assert.equal(await reviewPicker.locator('optgroup').count(),15);
await reviewPicker.selectOption('glass-product');assert.equal(await reviewMode.inputValue(),'manual');
await reviewMode.selectOption('auto');assert.equal(await reviewPicker.inputValue(),ranked[0].id);
const edited='ลองสังเกตสิ่งที่เกิดขึ้นตอนหลับ';
await narration.fill(edited);assert.ok(await confirm.isDisabled());
const budget=page.getByRole('spinbutton',{name:'วงเงินผลิตสูงสุด (USD)',exact:true});
const save=page.getByRole('button',{name:'บันทึกการแก้ไข',exact:true});
assert.equal(await budget.inputValue(),'10');
for(const amount of ['0','1001']){
  await budget.fill(amount);await save.click();
  assert.ok(await page.getByRole('alert').filter({hasText:'กรอกวงเงินผลิตมากกว่า 0'}).isVisible());
  assert.equal(calls.filter(call=>call.method==='PATCH').length,0);
  assert.ok(await confirm.isDisabled());
}
await budget.fill('8');
await page.screenshot({path:output+'/storyboard.png'});
await Promise.all([
  page.waitForResponse(r=>r.url().endsWith('/estimate')&&r.status()===200),
  save.click(),
]);
assert.equal(calls.filter(c=>c.method==='PATCH').length,1);
assert.equal(calls.find(c=>c.method==='PATCH').body.settings.max_usd,8);
assert.equal(d.storyboard.script[0].text,edited);assert.equal(d.creative.selection.plan.scenes[0].transition,'dissolve');
await production.getByText('วงเงินผลิตสูงสุด $8.00 · ฿272.00',{exact:true}).waitFor();
assert.match(await production.innerText(),/วงเงินผลิตสูงสุด \$8\.00 · ฿272\.00/);
assert.ok(await confirm.isEnabled());
await page.locator('summary').filter({hasText:'รายละเอียดค่าใช้จ่าย'}).click();
assert.ok(await production.getByRole('table').isVisible());
await page.screenshot({path:output+'/cost-review.png'});

const approvePath='/app/api/creative/'+d.id+'/approve';
await confirm.evaluate(button=>{button.click();button.click();});
const retry=page.getByRole('button',{name:'ซ่อมต่อจากจุดที่บันทึกไว้',exact:true});
await retry.waitFor();
assert.deepEqual(calls.filter(c=>c.path===approvePath),[{
  method:'POST',path:approvePath,body:{confirm:true,revision:'mock-revision-2',quote_hash:'mock-quote-2'}
}]);
const tracker=page.getByLabel('ติดตามงาน Lemo',{exact:true});
if(hybrid)await tracker.getByText('Hybrid · HyperFrames 0.10.45',{exact:true}).waitFor();
const heading=tracker.locator('.lemo-status h3'),meter=tracker.getByRole('progressbar');
assert.equal(await heading.textContent(),phases.failed.title);
assert.equal(await page.getByText('ส่งเข้าคิวผลิตแล้ว',{exact:true}).count(),0);
assert.match(await tracker.innerText(),/ฉาก cover หยุดตอนเริ่มเรนเดอร์/);
assert.match(await tracker.innerText(),/ยังไม่ทราบยอดเรียกเก็บจริง 21 คำขอ/);
assert.doesNotMatch(await tracker.innerText(),/ราคาที่ยังรอยืนยัน|RENDERING|NEW/);
await page.screenshot({path:output+'/repair-failed.png'});
await retry.evaluate(btn=>{btn.click();btn.click();});
const confirmRepair=page.getByRole('button',{name:'ยืนยันวงเงินและซ่อมงานที่เหลือ'});
await confirmRepair.waitFor();assert.equal(calls.filter(c=>c.path.endsWith('/inspect')).length,1);
assert.equal(calls.filter(c=>c.path.endsWith('/approve-repair')).length,0);
const refreshJob=tracker.getByRole('button',{name:'ตรวจสถานะอีกครั้ง'});
const quoteDetails=tracker.locator('details').filter({hasText:'เปลี่ยนสมองหรือเขียนฉากที่หยุดแล้วใหม่'});
await quoteDetails.locator('summary').click();
assert.ok(await tracker.getByText(/ต้องเขียนฉาก cover ใหม่จากโค้ดที่บันทึกไว้/).isVisible());
assert.equal(await quoteDetails.getByRole('checkbox').count(),0);
const beforeManual=jobReads;
await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/jobs/'+jobId) && new URL(r.url()).searchParams.get('view')==='tracking'),refreshJob.evaluate(btn=>{btn.click();btn.click();})]);
assert.equal(jobReads,beforeManual+1);
assert.ok(await quoteDetails.evaluate(el=>el.open),'polling closed the quote being edited');
await quoteDetails.locator('summary').click();
await confirmRepair.evaluate(btn=>{btn.click();btn.click();});
await tracker.getByRole('alert').filter({hasText:'บริการสถานะยังไม่พร้อม'}).waitFor();
assert.ok(await confirmRepair.isDisabled());
await refreshJob.evaluate(btn=>{btn.click();btn.click();});
await tracker.getByRole('heading',{name:phases.queued.title}).waitFor();
assert.equal(await meter.getAttribute('aria-valuenow'),null);
assert.ok(await meter.evaluate(el=>el.classList.contains('pending')));
assert.doesNotMatch(await tracker.innerText(),/RENDERING|NEW/);
const bounds=await meter.evaluate(el=>({height:el.clientHeight,width:el.clientWidth,container:el.closest('section').clientWidth}));
assert.ok(bounds.height>=14&&bounds.width>=bounds.container*.95,JSON.stringify(bounds));
await page.screenshot({path:output+'/repair-queued.png'});
assert.equal(new URL(page.url()).hash,'#lemo-job='+d.id);
const beforeReload=jobReads;
phase='repairing';jobStatus=d.job_status='RENDERING';
await page.reload();
await tracker.getByRole('heading',{name:phases.repairing.title}).waitFor();
assert.ok(jobReads>beforeReload);
phase='rendering';
await tracker.getByRole('heading',{name:phases.rendering.title}).waitFor({timeout:10000});
assert.equal(await meter.getAttribute('aria-valuenow'),'38');
assert.ok(await tracker.getByText('เรนเดอร์แล้ว 3/8 ฉาก',{exact:true}).isVisible());
assert.ok(await tracker.getByText('กำลังสร้างเฟรมของฉาก cover',{exact:true}).isVisible());
await page.screenshot({path:output+'/repair-rendering.png'});
failNextRead=true;await refreshJob.click();
await tracker.getByRole('alert').filter({hasText:'บริการสถานะยังไม่พร้อม'}).waitFor();
assert.equal(await heading.textContent(),phases.rendering.title);
phase='composing';
await tracker.getByRole('heading',{name:phases.composing.title}).waitFor({timeout:10000});
phase='complete';jobStatus=d.job_status='READY_TO_POST';await refreshJob.click();
await tracker.getByRole('heading',{name:phases.complete.title}).waitFor();
assert.equal(await meter.getAttribute('aria-valuenow'),'100');
await page.getByRole('dialog').getByRole('button',{name:'ปิด',exact:true}).click();
assert.equal(new URL(page.url()).hash,'');
await page.evaluate(()=>localStorage.setItem('ms.view','working'));
phase='rendering';jobStatus='RENDERING';await page.reload();
const row=page.locator('.job').filter({hasText:d.topic});
await row.getByText(phases.rendering.title,{exact:true}).waitFor();
assert.equal(await row.getByRole('progressbar').getAttribute('aria-valuenow'),'38');
assert.ok(!(await row.innerText()).includes('RENDERING'));
await row.getByRole('button',{name:'ดูความคืบหน้าและงานซ่อม'}).click();
await tracker.getByRole('heading',{name:phases.rendering.title}).waitFor();
assert.equal(calls.filter(c=>c.path.endsWith('/approve-repair')).length,1);
assert.equal(calls.filter(c=>c.path.endsWith('/inspect')).length,1);
assert.equal(calls.filter(c=>c.path.endsWith('/retry')).length,0);

jobStatus=d.job_status='CANCELLED';phase='cancelled';repairReview=false;
await page.reload();
await heading.filter({hasText:'ยกเลิกแล้ว'}).waitFor();
for(let attempt=1;attempt<=2;attempt++){
  await tracker.getByRole('button',{name:'ตรวจสถานะอีกครั้ง'}).evaluate(btn=>{btn.click();btn.click();});
  await tracker.getByRole('button',{name:'กำลังตรวจ…'}).waitFor();
  await heading.filter({hasText:phases.checking.title}).waitFor();
  assert.equal(cancelledChecks,attempt);
  if(attempt===1){
    await page.reload();
    await heading.filter({hasText:phases.checking.title}).waitFor();
    assert.equal(cancelledChecks,1,'opening the draft submitted a second inspection');
  }
  repairReview=true;phase='recovered';
  await heading.filter({hasText:phases.recovered.title}).waitFor({timeout:10000});
  await tracker.getByRole('status').filter({hasText:/ตรวจไฟล์ล่าสุด.*กู้ไฟล์ได้ 1 ฉาก/}).waitFor();
  assert.equal(await meter.getAttribute('aria-valuenow'),'13');
  assert.ok(await tracker.getByText('เรนเดอร์แล้ว 1/8 ฉาก',{exact:true}).isVisible());
}
await page.reload();
await heading.filter({hasText:phases.recovered.title}).waitFor();
await tracker.getByRole('status').filter({hasText:/กู้ไฟล์ได้ 1 ฉาก/}).waitFor();
assert.equal(cancelledChecks,2);
assert.equal(calls.filter(c=>c.path.endsWith('/approve-repair')).length,1);
await page.screenshot({path:output+'/cancelled-recovered.png'});
assert.equal(errors.length,0,errors.join('\n'));
console.log(JSON.stringify({passed:true,requests:calls.length,productionApprovals:1,repairApprovals:1,jobRetries:1,paid_provider_calls:0,screenshots:output}));
}finally{await browser.close();server.close();}})().catch(e=>{console.error(e);process.exitCode=1;server.close();});
