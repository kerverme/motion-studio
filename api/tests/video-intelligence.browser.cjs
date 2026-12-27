// Browser regressions exercise the served Studio scripts using local provider fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { firefox } = require('playwright');
const src = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8');
const html = src('ui.html');
const app = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const cfg = {
  brains: ['gpt-6.2-sol'], default_brain: 'gpt-6.2-sol', reasoning_levels: ['high'],
  default_reasoning: 'high', narration_styles: [{id:'auto',label:'อัตโนมัติ'}],
  durations: [60,90,120], model_catalog: {}, openai_configured: true, usd_to_thb: 33, fx_source:'ECB', fx_date:'2026-11-23',
  voice_usd_per_1000_characters:0.08,voice_model:'eleven_v4',eleven_pricing:{usd_per_1000_characters:0.15,source:'https://elevenlabs.io/pricing/api'}, models:[{id:'legacy',label:'Legacy',resolutions:['720p']}],
};
const spec = {endpoint_id:'fal-ai/test',resolution:'720p',duration:5,edited_duration:4,quantity:1,
  prompt:'A leaf opening.',original_prompt:'A leaf opens',rank:1,reason:'Supports plant motion',audio:false,prompt_mode:'optimized'};
const shot = {id:'leaf',narration:'ใบไม้คลี่ออก',end_frame:'a green leaf in frame',visual_prompt:'Closeup of a real leaf gradually unfolding.',direction:{camera:'wide shot',actions:[]},production:spec};
const row = {id:'plan-test',status:'ready',request:{topic:'ใบไม้',duration:60,model:'gpt-6.2-sol',reasoning:'high',budget_usd:5,routing_mode:'best_value',engine_version:2},revision:1,plan:{title:'ใบไม้',visual_bible:'Green',synopsis:'เรื่องของใบไม้',shots:[shot],sources:[]}};
const arena = {refreshing:false,categories:[{category:'text-to-video',models:[
  {rank:1,name:'Available',elo:1020,provider:'Provider',fal:{available:true,category:'text-to-video',endpoint_id:'fal-ai/test',resolutions:['720p','1080p'],durations:[5,10],audio:true,pricing_description:'Official billing documentation for multiple resolutions.',price:{unit_price:0.07,currency:'USD',unit:'second'}}},
  {rank:2,name:'Unmapped',elo:null,fal:null}],stale:true,error:'snapshot retained',last_success_at:'2026-11-20T00:00:00Z'}]};
const guideModel=(name,more)=>({endpoint_id:'fal-ai/'+name.toLowerCase().replaceAll(' ','-'),name,category:'text-to-video',source_url:'https://fal.ai/models/x/api',version:'v1',unread:false,guide:null,last:null,...more});
const lookup=(n,status,paid,reason=null)=>({id:'00000000-0000-4000-8000-00000000000'+n,at:'2026-12-20T05:00:00Z',status,paid,reason});
const guides={maximum_usd:1.05,usual_usd:0.0412,blocked:null,models:[
  guideModel('Kling Known',{guide:{found_at:'2026-12-10T05:00:00Z',passages:3,outdated:true},last:lookup(1,'ready','yes')}),
  guideModel('Kling Empty',{last:lookup(2,'ready','yes','ไม่พบคำแนะนำของรุ่นนี้ในเว็บของผู้ผลิต')}),
  guideModel('Kling Lost',{last:lookup(3,'unknown','maybe','ส่งคำขอแล้ว แต่ไม่ได้รับคำตอบ')}),
  guideModel('Kling New'),
  guideModel('Kling Unread',{version:null,unread:true})]};
(async()=>{
 const browser=await firefox.launch({headless:true,env:{...process.env,MOZ_DISABLE_CONTENT_SANDBOX:'1'}});
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>r.request().isNavigationRequest()?r.fulfill({contentType:'text/html',body:'<!doctype html><html><body></body></html>'}):r.abort());
  await page.goto('https://studio.test/');
  await page.setContent('<!doctype html><style>'+html.match(/<style>([\s\S]*?)<\/style>/)[1]+'</style><div id="root"></div>');
  await page.addScriptTag({content:app.slice(0,app.lastIndexOf('\nstart();'))});
  await page.addScriptTag({content:src('text-video-ui.js')});
  await page.evaluate(({cfg,arena,row,guides})=>{
    // The card of the guides asks again after three seconds.
    const later=setTimeout;window.setTimeout=(f,ms,...args)=>later(f,ms===3000?50:ms,...args);
    window.calls=[];window.row=row;window.fixtureArena=arena;window.fixtureGuides=guides;
    api=async(path,opts={})=>{
      const body=opts.body?JSON.parse(opts.body):null;calls.push({path,method:opts.method||'GET',body,key:opts.headers?.['idempotency-key']});
      if(path.endsWith('/arena/refresh')){fixtureArena.categories[0].stale=false;fixtureArena.categories[0].error=null;fixtureArena.categories[0].registry_partial=true;fixtureArena.categories[0].models[0].video_to_video_error='Source video metadata timed out';fixtureArena.categories[0].models[1].fal_error='Model schema temporarily unavailable';return fixtureArena;}
      if(path.endsWith('/arena'))return fixtureArena;
      if(path.endsWith('/video-intelligence/guides')&&opts.method==='POST')return window.pressed(body);
      if(path.endsWith('/video-intelligence/guides')){const answer=structuredClone(fixtureGuides);await window.reading;return answer;}
      if(path.endsWith('/plans')&&opts.method==='POST')return {id:row.id};
      if(path.endsWith('/plans'))return {plans:[row]};
      if(path.endsWith('/plan-test')&&opts.method==='PATCH'){row.revision++;row.plan=body.plan;return structuredClone(row);}
      if(path.endsWith('/plan-test'))return structuredClone(row);
      if(path.endsWith('/quote')){
        const s=row.plan.shots[0],p=s.production;
        return {id:'quote-'+row.revision,revision:row.revision,expires_at:new Date(Date.now()+90000).toISOString(),fal_usd:.40,eleven_usd:.02,qa_usd:.03,total_usd:.45,total_thb:14.85,usd_to_thb:33,remaining_budget_usd:4.55,
          generated_seconds:p.duration,edited_seconds:p.edited_duration,
          fal:[{scene_id:s.id,endpoint_id:p.endpoint_id,generation_seconds:p.duration,edited_seconds:p.edited_duration,resolution:p.resolution,estimated_usd:.4,quantity:1,payload:{prompt:p.prompt}}]};
      }
      if(path.endsWith('/produce')){await new Promise(r=>setTimeout(r,80));row.status='producing';row.job_status='NEW';row.job_id='job';return {job_id:'job'};}
      if(path.includes('/history'))return window.historyFixture||{job:{status:'NEW',stage:'Generating videos',created_at:new Date().toISOString()},events:[],scenes:[]};
      throw Error('Unmocked '+path);
    };
    frame();renderTextVideo(cfg,[row]);
  },{cfg,arena,row,guides});
  const label=(s)=>page.getByLabel(s,{exact:true});
  const btn=(name)=>page.getByRole('button',{name,exact:true});
  assert.equal(await label('ความละเอียดที่ต้องการ').inputValue(),'720p');
  assert.equal(await label('งบผลิต USD').inputValue(),'5');
  assert.equal(await label('วิธีเลือกโมเดล').inputValue(),'best_value');
  await label('หัวข้อ Text to Video').fill('ใบไม้ทำงานอย่างไร');
  await page.getByText(/snapshot retained/).waitFor();
  await label('วิธีเลือกโมเดล').selectOption('manual');
  assert.equal(await label('เลือกโมเดลด้วยตัวเอง').locator('option',{hasText:'Unmapped'}).evaluate(el=>el.disabled),true);
  assert.equal(await label('เลือกโมเดลด้วยตัวเอง').locator('option',{hasText:'Available'}).evaluate(el=>el.disabled),true);
  await btn('รีเฟรชอันดับ').click();
  await page.waitForFunction(()=>calls.some(x=>x.path.endsWith('/arena/refresh')));
  await page.getByText(/อันดับ Arena อัปเดตแล้ว แต่ยังตรวจข้อมูล fal.ai ของบางรุ่นไม่ได้/).waitFor();
  await page.getByText('Unmapped',{exact:true}).click();
  await page.getByText(/Model schema temporarily unavailable/).waitFor();
  assert.ok(await btn('เลือก Unmapped').isDisabled());
  await page.getByText('Available',{exact:true}).click();
  await page.getByText(/Source video metadata timed out/).waitFor();
  assert.ok(await btn('เลือก Available').isEnabled());
  const tariff=page.getByText('Official billing documentation for multiple resolutions.');
  assert.equal(await tariff.isVisible(),false);await page.getByText('รายละเอียดราคาจาก fal.ai',{exact:true}).click();assert.ok(await tariff.isVisible());
  await btn('เลือก Available').click();
  assert.equal(await label('เลือกโมเดลด้วยตัวเอง').inputValue(),'fal-ai/test');
  console.log('PASS Partial fal metadata failure retains live ranks, shows per-route causes and leaves verified routes selectable');
  assert.equal(await label('หัวข้อ Text to Video').inputValue(),'ใบไม้ทำงานอย่างไร');
  assert.equal(await label('เลือกโมเดลด้วยตัวเอง').inputValue(),'fal-ai/test');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  console.log('PASS Arena availability, default budget/resolution, cache warning and forced refresh preserve mobile form');
  const card=page.getByLabel('คู่มือของโมเดลวิดีโอ',{exact:true}),tick=name=>card.getByRole('checkbox',{name}),consent=tick('ยอมรับค่าใช้จ่ายค้นคู่มือ');
  const go=n=>card.getByRole('button',{name:'ค้นคู่มือ '+n+' รุ่น',exact:true}),posts=()=>page.evaluate(()=>calls.filter(c=>c.path.endsWith('/guides')&&c.method==='POST').map(c=>c.body));
  await card.getByText('มีคู่มือแล้ว 1 จาก 5 รุ่น').waitFor();
  // Only the model that was never looked up is chosen. What was tried before says why it has no guide and whether that was paid.
  assert.deepEqual([await tick(/New/).isChecked(),await tick(/Empty/).isChecked(),await tick(/Lost/).isChecked()],[true,false,false]);
  assert.match(await card.textContent(),/ไม่พบคำแนะนำของรุ่นนี้ในเว็บของผู้ผลิต · คิดเงินแล้ว/);
  assert.match(await card.locator('.tv-guide .err').textContent(),/ส่งคำขอแล้ว แต่ไม่ได้รับคำตอบ · อาจถูกคิดเงินไปแล้ว ถ้าค้นใหม่อาจจ่ายซ้ำ/);
  assert.ok(await tick(/Unread/).isDisabled());await card.getByText('อ่านข้อมูลของรุ่นนี้จาก fal.ai ไม่ได้ ระบบจะลองใหม่เอง').waitFor();
  assert.equal(await tick(/Known/).isVisible(),false);
  await card.getByText('มีคู่มือแล้ว · 1 รุ่น').click();
  await card.getByText(/ระบบยังใช้คู่มือเดิมอยู่/).waitFor();assert.equal(await tick(/Known/).isChecked(),false);
  assert.match(await card.textContent(),/ค้น 1 รุ่น จ่ายไม่เกิน \$1\.05 · ฿35\.70 \(ที่ผ่านมาเฉลี่ยรุ่นละไม่เกิน \$0\.05 · ฿1\.70\)/);
  await card.getByText('ยังไม่ได้ยืนยันค่าใช้จ่าย · ').waitFor();assert.ok(await go(1).isDisabled());
  await consent.check();await card.getByText('ยืนยันค่าใช้จ่ายแล้ว · ').waitFor();assert.ok(await go(1).isEnabled());
  await consent.uncheck();await card.getByText('ยังไม่ได้ยืนยันค่าใช้จ่าย · ').waitFor();assert.ok(await go(1).isDisabled());await consent.check();
  await page.evaluate(()=>Object.assign(fixtureGuides.models[3],{endpoint_id:'fal-ai/kling-newer',name:'Kling Newer'}));
  await btn('รีเฟรชอันดับ').click();await tick(/Newer/).waitFor();
  assert.deepEqual([await tick(/Newer/).isChecked(),await consent.isChecked()],[true,false],'another model for the same amount is confirmed again');
  await consent.check();await tick(/Empty/).check();
  assert.equal(await consent.isChecked(),false,'another amount is confirmed again');assert.ok(await go(2).isDisabled());
  assert.match(await card.textContent(),/ค้น 2 รุ่น จ่ายไม่เกิน \$2\.10 · ฿71\.40/);
  await tick('เลือกทั้ง 3 รุ่น').check();assert.ok(await go(3).isDisabled());
  await tick('เลือกทั้ง 3 รุ่น').uncheck();assert.ok(await card.getByRole('button',{name:'เลือกรุ่นที่จะค้นคู่มือ'}).isDisabled());
  await tick(/New/).check();await tick(/Empty/).check();
  assert.deepEqual(await posts(),[],'nothing is sent before the press');
  // An answer that left the service before the press arrives after it.
  await page.evaluate(()=>{
    window.reading=new Promise(r=>{window.arrive=r;});
    window.pressed=async body=>{
      await new Promise(r=>setTimeout(r,80));
      for(const {endpoint_id} of body.lookups)fixtureGuides.models.find(m=>m.endpoint_id===endpoint_id).last={id:'00000000-0000-4000-8000-00000000000'+calls.length%10,at:new Date().toISOString(),status:'running',paid:'maybe',reason:null};
      if(window.answerLost)throw TypeError('NetworkError');
      return structuredClone(fixtureGuides);
    };
  });
  const reads=await page.evaluate(()=>calls.filter(c=>c.path.endsWith('/guides')).length);
  await btn('รีเฟรชอันดับ').click();await page.waitForFunction(n=>calls.filter(c=>c.path.endsWith('/guides')).length>n,reads);
  await consent.check();await go(2).evaluate(el=>{el.click();el.click();});
  const running=n=>card.getByText('กำลังค้น '+n+' รุ่น · ปิดหน้านี้ได้ ระบบทำต่อเอง');
  await running(2).waitFor();await page.evaluate(()=>{arrive();window.reading=null;return new Promise(r=>setTimeout(r,50));});
  assert.ok(await running(2).isVisible());
  assert.deepEqual(await posts(),[{lookups:[{endpoint_id:'fal-ai/kling-empty',after:guides.models[1].last.id},{endpoint_id:'fal-ai/kling-newer',after:null}],maximum_usd:2.1,accept_cost:true}]);
  assert.equal(await consent.count(),0);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const finish=()=>page.evaluate(()=>{for(const m of fixtureGuides.models.filter(m=>m.last?.status==='running')){m.last.status='ready';m.guide={found_at:m.last.at,passages:2,outdated:false};}});
  await finish();await card.getByText('มีคู่มือแล้ว 3 จาก 5 รุ่น').waitFor();
  // A press on an old picture is refused. One whose answer is lost is not repeated, and the page finds out what became of it.
  await page.evaluate(()=>{window.accept=pressed;window.pressed=async()=>{throw Object.assign(Error('มีการค้นใหม่กว่าที่หน้านี้แสดง'),{status:409});};});
  await tick(/Lost/).check();await consent.check();await go(1).click();
  await card.getByText('มีการค้นใหม่กว่าที่หน้านี้แสดง').waitFor();assert.equal(await consent.isChecked(),false);assert.ok(await go(1).isDisabled());
  await page.evaluate(()=>{window.pressed=accept;window.answerLost=true;window.reading={then:(_,no)=>no(Error('HTTP 502'))};});
  await consent.check();await go(1).click();
  await card.getByText(/ยังไม่แน่ใจว่าคำสั่งนี้ถูกบันทึกหรือไม่/).waitFor();await card.getByText(/โหลดสถานะคู่มือไม่สำเร็จ · HTTP 502/).waitFor();
  await page.evaluate(()=>{window.reading=null;});await running(1).waitFor();
  assert.equal((await posts()).length,3);await finish();await card.getByText('มีคู่มือแล้ว 4 จาก 5 รุ่น').waitFor();
  // fal is asked again with the next check of the leaderboard, so until then there is nothing to choose or to wait for.
  assert.equal(await card.getByRole('button').count(),0);
  const asked=()=>page.evaluate(()=>new Promise(r=>setTimeout(()=>r(calls.filter(c=>c.path.endsWith('/guides')).length),250))),once=await asked();
  assert.equal(await asked(),once);
  await page.evaluate(()=>Object.assign(fixtureGuides.models[4],{version:null,unread:false}));
  await btn('รีเฟรชอันดับ').click();await card.getByText('รออ่านข้อมูลของรุ่นนี้จาก fal.ai').waitFor();
  await page.evaluate(()=>Object.assign(fixtureGuides.models[4],{version:'v1',guide:fixtureGuides.models[0].guide}));
  await card.getByText('มีคู่มือครบทุกรุ่นแล้ว ไม่ต้องทำอะไร').waitFor();
  console.log('PASS Model guides: only new models are chosen, every amount has its own red tick, a double press sends one request, and a lost answer is not repeated');
  await btn('ให้สมองวางบทและแบ่งช็อต').click();
  await btn('ตรวจแผนและอนุมัติ').waitFor();
  assert.ok(await label('ราคา ElevenLabs USD ต่อ 1000 ตัวอักษร').evaluate(el=>el.readOnly));
  assert.equal(await label('ราคา ElevenLabs USD ต่อ 1000 ตัวอักษร').inputValue(),'0.08');
  assert.equal(await page.getByRole('link',{name:'ดูราคาต้นทาง ElevenLabs'}).getAttribute('href'),'https://elevenlabs.io/pricing/api');
  const creation=await page.evaluate(()=>calls.find(x=>x.path.endsWith('/plans')&&x.method==='POST'));
  assert.equal(creation.body.engine_version,2);assert.equal(creation.body.manual_endpoint,'fal-ai/test');assert.ok(creation.key);
  assert.equal(await page.evaluate(()=>calls.filter(x=>x.path.endsWith('/produce')).length),0);
  await label('พรอมป์ที่จะส่งฉาก 1').fill('A single green leaf unfolding in soft sunlight');
  assert.equal(await btn('ตรวจแผนและอนุมัติ').count(),0);
  await page.getByText('กำกับภาพและการส่งต่อฉาก',{exact:true}).click();
  await page.locator('summary',{hasText:'แก้รายละเอียดกำกับฉาก 1'}).click();
  await label('แก้รายละเอียดกำกับฉาก 1').fill('{');
  await page.getByText(/มี JSON ไม่สมบูรณ์/).waitFor();
  assert.equal(await btn('ตรวจแผนและอนุมัติ').count(),0);
  await label('แก้รายละเอียดกำกับฉาก 1').fill('{"camera":"tracking left","actions":[]}');
  await label('ความยาวที่สร้างฉาก 1').selectOption('10');
  await btn('ตรวจแผนและอนุมัติ').click();
  const dialog=page.locator('dialog[open]');
  await dialog.waitFor();assert.match(await dialog.textContent(),/green leaf unfolding/);
  assert.match(await dialog.textContent(),/fal-ai\/test/);assert.match(await dialog.textContent(),/10 วินาที/);
  await dialog.getByRole('button',{name:'เปลี่ยนโมเดล'}).click();
  await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
  assert.equal(await label('โมเดลฉาก 1').evaluate(el=>el===document.activeElement),true);
  await btn('ตรวจแผนและอนุมัติ').click();
  await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
  assert.equal(await page.locator('.drawer').count(),1);
  await btn('ตรวจแผนและอนุมัติ').click();
  await dialog.getByRole('button',{name:'อนุมัติและส่งผลิต'}).evaluate(el=>{el.click();el.click();});
  await page.waitForFunction(()=>calls.some(x=>x.path.includes('/history?job_id=')));
  const approve=await page.evaluate(()=>calls.filter(x=>x.path.endsWith('/produce')));
  assert.equal(approve.length,1);assert.deepEqual(approve[0].body,{approved:true,quote_id:'quote-2',revision:2,confirmation:'CONFIRM quote-2'});
  assert.equal(await page.evaluate(()=>calls.filter(x=>x.method==='PATCH').length),1);
  assert.equal(await page.evaluate(()=>row.plan.shots[0].direction.camera),'tracking left');
  console.log('PASS Edits reprice, review matches saved payload, Cancel/Change Model are free, double-click sends one approval');
  await page.evaluate(()=>{
    window.historyFixture={job:{status:'NEW',stage:'ตรวจคุณภาพ'},events:[{message:'provider completed'}],scenes:[{id:'sample',scene_id:'leaf',model_name:'Available',endpoint_id:'fal-ai/test',status:'completed',estimated_usd:.4,actual_usd:null,
      quality:{method:'sampled_frames',scores:{scene_logic:88},issues:['Missing prop'],recommendations:['Show the leaf'],revised_prompt:'Keep leaf visible'}}]};
  });
  await btn('อัปเดตสถานะ').click();await page.getByText('leaf · Available · completed').click();
  assert.match(await page.locator('.tv-history[open]').textContent(),/ยังไม่ได้ตรวจการเคลื่อนไหว/);
  await label('ให้คะแนนฉาก leaf').selectOption('4');
  await page.waitForFunction(()=>calls.some(x=>x.path.endsWith('/rating')&&x.body.rating===4));
  console.log('PASS Scene history surfaces inspection scope, recommendations and persists owner rating');
  await page.evaluate(()=>{
    const before=api;api=async(path,opts={})=>{
      if(path.endsWith('/revision')){
        calls.push({path,key:opts.headers['idempotency-key']});
        row.status='ready';row.job_id=null;row.job_status=null;
        return {id:row.id,scene_id:'leaf',quality:{recommendations:['Maintain leaf identity'],revised_prompt:'Keep the leaf visible at frame one'}};
      }
      return before(path,opts);
    };
  });
  await btn('สร้างแผนแก้ฉาก').click();await btn('ใช้พรอมป์ที่แนะนำ').click();
  await btn('ตรวจแผนและอนุมัติ').waitFor();
  assert.equal(await label('รูปแบบพรอมป์ฉาก 1').inputValue(),'manual');
  assert.equal(await page.evaluate(()=>row.plan.shots[0].production.prompt),'Keep the leaf visible at frame one');
  assert.equal(await page.evaluate(()=>calls.filter(x=>x.path.endsWith('/produce')).length),1);
  assert.ok(await page.evaluate(()=>calls.find(x=>x.path.endsWith('/revision')).key));
  console.log('PASS QA revision applies a suggested prompt to an editable draft, reprices without paid retries');
  await page.evaluate(()=>{
    document.querySelector('.drawer .d-top button').click();
    delete row.request.engine_version;row.status='ready';row.job_status=null;row.job_id=null;row.request.video_model='legacy';row.request.resolution='720p';row.quote=null;openTextVideo(row.id);
  });
  await btn('ตรวจราคาก่อนผลิต').waitFor();
  assert.equal(await label('โมเดลวิดีโอ fal.ai').inputValue(),'legacy');
  assert.equal(await label('ราคา ElevenLabs USD ต่อ 1000 ตัวอักษร').evaluate(el=>el.readOnly),false);
  console.log('PASS Historical v1 plan retains its legacy editor and approval controls');
  await page.evaluate(()=>{
    document.querySelector('.drawer .d-top button').click();
    TV_CONFIG.voice_usd_per_1000_characters=null;
    row.request.engine_version=2;row.plan.shots[0].production.audio=true;
    window.nativeQuoteStart=calls.filter(c=>c.path.endsWith('/quote')).length;openTextVideo(row.id);
  });
  await btn('ตรวจแผนและอนุมัติ').waitFor();
  assert.equal(await label('ราคา ElevenLabs USD ต่อ 1000 ตัวอักษร').inputValue(),'');
  assert.equal(await page.evaluate(()=>calls.filter(c=>c.path.endsWith('/quote')).length-nativeQuoteStart),1);
  assert.equal(await page.evaluate(()=>Object.hasOwn(calls.filter(c=>c.path.endsWith('/quote')).at(-1).body,'eleven_usd_per_1000_characters')),false);
  console.log('PASS Native-only plan obtains a quote with no verified ElevenLabs rate and no client-supplied price');
  await page.evaluate(()=>{
    document.querySelector('.drawer .d-top button').click();
    row.plan.shots[0].production.audio=false;row.plan.shots[0].production.sfx=null;
    row.plan.shots[0].direction.audio='No sound effects, quiet narration only.';row.plan.shots[0].direction.sound_effect={kind:'none'};openTextVideo(row.id);
  });
  const soundDetails=page.getByText('เสียงประกอบ ElevenLabs (ไม่บังคับ)',{exact:true});
  await soundDetails.click();
  const sound=label('เสียงประกอบฉาก 1'),seconds=label('ความยาวเสียงประกอบฉาก 1');
  assert.equal(await sound.inputValue(),'');assert.doesNotMatch(await sound.getAttribute('placeholder'),/quiet narration|No sound effects/);
  assert.equal(await btn('ใช้เสียงที่ผู้กำกับแนะนำ').count(),0);
  await sound.fill('A single wooden knock');await seconds.fill('1.5');
  await page.waitForFunction(()=>row.plan.shots[0].production.sfx?.text==='A single wooden knock');
  await page.evaluate(()=>{document.querySelector('.drawer .d-top button').click();openTextVideo(row.id);});
  await soundDetails.click();assert.equal(await sound.inputValue(),'A single wooden knock');
  await btn('ลบเสียงประกอบ').click();await page.waitForFunction(()=>row.plan.shots[0].production.sfx===null);
  await page.evaluate(()=>{document.querySelector('.drawer .d-top button').click();openTextVideo(row.id);});
  await soundDetails.click();assert.equal(await sound.inputValue(),'');assert.equal(await seconds.inputValue(),'');
  assert.equal(await page.evaluate(()=>calls.filter(x=>x.path.endsWith('/produce')).length),1);
  console.log('PASS Silent direction stays silent; explicit positive SFX edits and removal persist without generation');
  assert.deepEqual(errors,[]);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
