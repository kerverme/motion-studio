// Run with Playwright's Firefox, or set CHROME_BIN to a local Chromium executable.
// Every API is mocked: these tests never generate provider media or submit a real job.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const driver=process.env.CHROME_BIN?require('playwright-core').chromium:require('playwright').firefox;
const html=fs.readFileSync(path.join(__dirname,'../src/ui.html'),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];new vm.Script(script);
const code=script.slice(0,script.lastIndexOf('\nstart();'));
const fixture={id:'classic-test',status:'ready',model:'gpt-6.1-sol',reasoning:'high',draft:{title_th:'คนชื่อกร ใครจ่ายบิล?'},storyboard:{script:[{id:'one',text:'คนชื่อกร กินข้าวด้วยกัน'}]},creative:{engine:'classic',settings:{mode:'auto',locked:false,max_usd:3},selection:{selected:{id:'rubber-hose',score:.9,reasons:['เหมาะกับเรื่อง'],confidence:.9},alternatives:[],low_confidence:false,plan:{identity:{palette:['#123456','#abcdef'],direction:'การ์ตูนเรื่องเดียวกัน'},scenes:[{seg:'one',objective:'เปิดเรื่อง',composition:'สามคนนั่งโต๊ะ',camera:'ภาพกว้าง',location:'ร้านอาหาร',characters:['กร'],events:[{action:'ยกมือ'}],sound:{decision:'effects',reason:'เสียงบิล',cues:[{id:'tap',word:'กร',duration:.5,prompt:'short tap'}]}}]}}}};
const quote={revision:'revision-1',quote_hash:'quote-1',known_total_usd:0,unknown:['narration','sfx','compute'],planning_usage:{input_tokens:20,output_tokens:10},items:[{category:'planning',quantity:0,estimated_usd:0},{category:'narration',quantity:670,estimated_usd:null},{category:'sfx',quantity:4.5,estimated_usd:null},{category:'compute',quantity:1,estimated_usd:null}],classic_approval:{available:true,max_usd:3,allocations:{narration:1,sfx:1,compute:1},unknown_ack_required:true,style_ack_required:false}};
const shot=(page,name,options)=>process.env.PLANNER_SCREENSHOT_DIR&&page.screenshot({path:path.join(process.env.PLANNER_SCREENSHOT_DIR,name),...options});
(async()=>{
 const browser=await driver.launch({executablePath:process.env.CHROME_BIN,headless:true,env:{...process.env,MOZ_DISABLE_CONTENT_SANDBOX:'1'}}),results=[];
 async function test(name,fn){const context=await browser.newContext({viewport:{width:1200,height:900}});await context.route('**/*',r=>r.request().isNavigationRequest()?r.fulfill({contentType:'text/html',body:'<!doctype html><html><body></body></html>'}):r.abort());const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));try{await page.goto('https://studio.test/');await page.setContent('<!doctype html><html><head><style>'+html.match(/<style>([\s\S]*?)<\/style>/)[1]+'</style></head><body><div id="root"></div><div id="test-target"></div></body></html>');await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../src/trend-search-ui.js'),'utf8')});await page.addScriptTag({content:code});await page.evaluate(({fixture,quote})=>{window.fixture=fixture;window.quote=quote;window.calls=[];window.opened=[];window.estimateCount=0;window.approvalCount=0;api=async(path,opts={})=>{calls.push({path,method:opts.method||'GET',body:opts.body?JSON.parse(opts.body):undefined});if(path.endsWith('/estimate')){estimateCount++;return structuredClone(quote);}if(path.endsWith('/approve')){approvalCount++;return {id:'one-job'};}if(path.endsWith('/capabilities'))return {styles:[]};return {};};window.openStudioDraft=openDraft;openDraft=id=>opened.push(id);load=async()=>{};}, {fixture,quote});await fn(page);assert.deepEqual(errors,[]);results.push(name);console.log('PASS '+name);}finally{await context.close();}}
 try{
 await test('Owner price cards convert before rounding, retain zero and show pending lines separately',async p=>{
  await p.setViewportSize({width:390,height:844});
  const result=await p.evaluate(async()=>{
    const target=document.getElementById('test-target');
    const costs={usd:.0336,estimated_usd:.0336,actual_usd:0,recorded_usd:0,next_usd:.0336,partial:true,lines:[
      {phase:'recorded',category:'classic',model:'test',basis:'actual',usd:0,units:200,unit:'โทเค็น'},
      {phase:'next',category:'narration',model:'eleven_v4',basis:'estimate',usd:.0336,units:420,unit:'ตัวอักษร'},
      {phase:'next',category:'compute',basis:'unknown',usd:null,units:1,unit:'งาน'}]};
    quote.costs=costs;
    await classicCostDialog(target,'classic-test');
    const report=target.querySelector('.clip-cost');
    return [report.innerText,clipCostShort(costs).innerText,
      report.compareDocumentPosition(target.querySelector('.btn.primary'))&Node.DOCUMENT_POSITION_FOLLOWING,
      clipMoney(.005),clipMoney(null)];
  });
  assert.ok(result[0].includes('$0.0336 · ฿1.14'));
  assert.ok(result[0].includes('ยืนยันแล้ว $0.00 · ฿0.00'));
  assert.ok(result[0].includes('ยังไม่รวมในยอด'));
  assert.ok(result[1].includes('ต้นทุนบางส่วน ≈ $0.0336 · ฿1.14'));
  assert.ok(result[2]);assert.equal(result[3],'$0.005 · ฿0.17');assert.equal(result[4],'รอราคา');
 });
 await test('Classic review distinguishes chosen max from writer and keeps legacy defaults',async p=>{
  await p.evaluate(()=>{fixture.creative.drawing_reasoning='max';return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});});
  const summary=p.locator('#test-target .lemo-summary');
  assert.match(await summary.innerText(),/สมองเขียนบท.*?reasoning high.*?สมองวาดฉาก.*?reasoning max/s);
  await p.evaluate(()=>{delete fixture.creative.drawing_reasoning;return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});});
  assert.match(await summary.innerText(),/สมองวาดฉาก.*?reasoning high/s);
 });
 await test('Classic review names the movement of every scene that has one',async p=>{
  const details=p.locator('#test-target details').filter({hasText:'อ่านบทและรายละเอียด'});
  const open=()=>p.evaluate(()=>creativeDraftView(document.getElementById('test-target'),fixture,async()=>{}));
  await open();await details.locator('summary').click();
  assert.ok(!(await details.innerText()).includes('การเคลื่อนไหว'),'a draft from before the movements shows no empty line');
  // JSON gives every object a "constructor": a scene of that name has no movement either.
  await p.evaluate(()=>{fixture.movements={};fixture.storyboard.script[0].id='constructor';});await open();await details.locator('summary').click();
  assert.ok(!(await details.innerText()).includes('การเคลื่อนไหว'));
  await p.evaluate(()=>{fixture.storyboard.script[0].id='one';fixture.movements={one:'ปีน ไต่ขึ้น'};});
  for(const width of [1200,390]){
    await p.setViewportSize({width,height:844});
    await open();await details.locator('summary').click();
    assert.ok(await details.getByText('การเคลื่อนไหว: ปีน ไต่ขึ้น',{exact:true}).isVisible());
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot(p,'classic-movements-'+width+'.png',{fullPage:true});
  }
 });
 await test('A draft without a style plan names its movements beside the lines',async p=>{
  const line=await p.evaluate(async()=>{
    const {creative,...old}=fixture,draft={title_th:'ปีนเขา',captions:{},script:[{id:'one',beat:'hook',text:'ปีนต่อไป'},{id:'two',beat:'info',text:'พักก่อน'},{id:'constructor',beat:'cta',text:'แล้วคุณล่ะ'}],scenes:[]};
    api=async()=>({...old,topic:'ปีนเขา',log:[],draft,movements:{one:'ปีน ไต่ขึ้น'}});
    (window.openStudioDraft||openDraft)('classic-test');
  }).then(()=>p.locator('.segc'));
  await line.first().waitFor();
  assert.deepEqual(await line.evaluateAll(all=>all.map(x=>/การเคลื่อนไหว: .*/.exec(x.innerText)?.[0]??'')),['การเคลื่อนไหว: ปีน ไต่ขึ้น','','']);
 });
 await test('Lemo recomputes new model defaults, preserves explicit choices and restores review and repair',async p=>{
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(async()=>{
    const full=['low','medium','high','xhigh','max'];
    const levels={astra:full,other:['low','medium','high']};
    api=async()=>({openai:{status:'ready',levels,drawing_defaults:{astra:'xhigh',other:'high'},writing:{status:'ready',levels}},
      gemini:{status:'ready',levels:{pro:['auto'],neon:['low','high','xhigh','auto']},drawing_defaults:{pro:'auto',neon:'xhigh'}}});
    window.mount=async options=>{
      const pair=lemoBrains({writing:{provider:'openai',model:'astra',reasoning:'medium'},drawing:{provider:'openai'},...options});
      document.querySelector('#test-target').replaceChildren(pair.node);window.pair=pair;await pair.load();
    };
    await mount({});
  });
  const combo=name=>p.getByRole('combobox',{name,exact:true});
  const drawing=combo('ระดับการคิดเขียนฉาก'),writer=combo('ระดับการคิดเขียนบท');
  assert.equal(await drawing.inputValue(),'xhigh');
  await combo('โมเดลเขียนบท').selectOption('other');
  assert.equal(await drawing.inputValue(),'high');
  await combo('โมเดลเขียนบท').selectOption('astra');
  assert.equal(await drawing.inputValue(),'xhigh');
  assert.equal(await writer.inputValue(),'medium');
  await combo('การใช้โมเดล Lemo').selectOption('separate');
  await combo('ผู้ให้บริการเขียนฉาก').selectOption('gemini');
  assert.equal(await drawing.inputValue(),'auto');
  await combo('โมเดลเขียนฉาก').selectOption('neon');
  assert.equal(await drawing.inputValue(),'xhigh');
  await drawing.selectOption('low');
  await p.evaluate(()=>pair.load(true));
  assert.equal(await drawing.inputValue(),'low');
  await combo('การใช้โมเดล Lemo').selectOption('linked');
  assert.equal(await drawing.inputValue(),'xhigh');
  await combo('การใช้โมเดล Lemo').selectOption('separate');
  assert.equal(await drawing.inputValue(),'low');
  for(const mode of ['review','repair']){
    await p.evaluate(mode=>mount({[mode]:true,drawing:{provider:'openai',model:'astra',reasoning:'high'}}),mode);
    assert.equal(await drawing.inputValue(),'high');
  }
 });
 await test('A Lemo repair quote names unusable answers and warns about drawing requests that got none',async p=>{
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(()=>{
    const repair={brain:{provider:'anthropic',model:'claude-opus-5-6',reasoning:'xhigh'},write:['party','scope'],render:['party','scope'],reused:['cover'],
      replaces:{},sources:{},allocations:{coding:.5,compute:.6},max_usd:1.1,lost:['second-call'],
      spent:{party:{call_id:'first-call',reason:'Claude ใช้ครบ 40,000 โทเค็นก่อนเขียนฉากจบ'},scope:{call_id:'second-call'}}};
    api=async()=>({status:'FAILED',tracking:{phase:'awaiting_approval',title:'รอยืนยันใบราคาซ่อม',detail:'ตรวจไฟล์เดิมแล้ว',action:'approve',terminal:true,completed_scenes:1,total_scenes:3,pending_costs:1},
      stage_results:{LEMO_RECOVERY:{state:'awaiting_approval',revision:'r1',quote:repair,pricing:{within_cap:true,price_hash:'p1',items:[]}}}});
    const box=h('section',{class:'chars'});document.querySelector('#test-target').append(box);lemoJobTracker(box,{job_id:'lemo-job',reasoning:'high'},()=>{});
  });
  const panel=p.locator('.lemo-recovery');
  await panel.getByText('คำตอบเดิมของฉาก party ใช้ไม่ได้ · Claude ใช้ครบ 40,000 โทเค็นก่อนเขียนฉากจบ',{exact:true}).waitFor();
  assert.match(await panel.locator('.warn').textContent(),/1 คำขอไม่ได้รับคำตอบ.*อาจคิดเงินไปแล้ว/);
  assert.equal(await panel.getByText(/คำตอบเดิมของฉาก scope/).count(),0);
  assert.ok(await panel.getByRole('button',{name:'ยืนยันวงเงินและซ่อมงานที่เหลือ',exact:true}).isEnabled());
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot(p,'lemo-repair-quote.png');
 });
 // A clip that stopped in the voice step. `quote` is there when ElevenLabs may have billed a request without giving its audio.
 const stoppedVoice=(p,engine,error,quote,status='FAILED')=>p.evaluate(({engine,error,quote,status})=>{
  const job={status,error,voice_quote:quote,stage:'GENERATING_AUDIO',progress:.05,stage_results:{},assets:[]};
  window.posts=[];
  api=async(path,opts={})=>{
    if(opts.method==='POST'){posts.push([path.split('/').pop(),opts.body?JSON.parse(opts.body):null]);Object.assign(job,{status:'NEW',error:null,voice_quote:null});return {id:'voice-job',status:'NEW'};}
    const failed=job.status==='FAILED';
    return {...job,tracking:{phase:failed?'failed':'queued',title:failed?'ทำเสียงยังไม่สำเร็จ':'รอคิว',detail:failed?error:'รอ worker รับงานผลิต',
      action:!failed?'wait':quote?'approve_voice':'retry',terminal:failed,completed_scenes:0,total_scenes:8,progress:null,pending_costs:quote?1:0}};
  };
  const box=document.querySelector('#test-target');
  if(engine==='lemo'){const production=h('section',{class:'chars'});box.replaceChildren(production);lemoJobTracker(production,{job_id:'voice-job'},()=>{});}
  else{const draft={...fixture,status:'submitted',job_id:'voice-job'},show=()=>classicDraftView(box,draft,show);return show();}
 },{engine,error,quote,status});
 await test('A voice request that may have been billed shows its price before either engine asks again',async p=>{
  await p.setViewportSize({width:390,height:844});
  const reason='ElevenLabs ไม่ได้ส่งผลคำขอทำเสียงนี้กลับมา (รอคำตอบเกินเวลา) · อาจทำเสียงและคิดเงินไปแล้ว';
  for(const engine of ['lemo','classic']){
    await stoppedVoice(p,engine,reason,{revision:'a'.repeat(64),requests:1,max_usd:.0421,estimated_usd:.0061});
    const target=p.locator('#test-target'),accept=target.getByRole('button',{name:'ยืนยันวงเงินและขอเสียงใหม่',exact:true});
    await accept.waitFor();
    assert.ok(await target.getByText(reason,{exact:true}).isVisible());
    const text=await target.innerText();
    assert.match(text,/ขอเสียงใหม่ 1 คำขอ[\s\S]*อาจเป็นการจ่ายซ้ำ[\s\S]*ใช้ไฟล์เดิม[\s\S]*ประมาณการ ≈ \$0\.0061 · ฿0\.21[\s\S]*วงเงินเพิ่มสูงสุด \$0\.0421 · ฿1\.43/);
    assert.equal(await target.getByRole('button',{name:/ทำต่อจาก|ซ่อมต่อจาก|ตรวจคำขอเดิม/}).count(),0,'no button may ask again without the price');
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot(p,'voice-quote-'+engine+'.png');
    await accept.evaluate(b=>{b.click();b.click();});
    await accept.waitFor({state:'detached'});
    assert.deepEqual(await p.evaluate(()=>posts),[['approve-voice',{revision:'a'.repeat(64),confirm:true}]]);
  }
  // Music has no usual price before its length is known. The limit alone is still enough to decide.
  await stoppedVoice(p,'lemo',reason,{revision:'a'.repeat(64),requests:1,max_usd:.0421,estimated_usd:null});
  await p.locator('#test-target').getByText('วงเงินเพิ่มสูงสุด $0.0421 · ฿1.43',{exact:true}).waitFor();
  assert.equal(await p.locator('#test-target').getByText(/ประมาณการ|รอราคา/).count(),0);
 });
 await test('A refused voice request shows the reason of ElevenLabs and one free button',async p=>{
  await p.setViewportSize({width:390,height:844});
  const reason='ElevenLabs ไม่รับคำขอทำเสียงนี้ (HTTP 401: This request exceeds your quota of 10000.) · ยังไม่ได้ทำเสียงนี้ · เติมเครดิต ElevenLabs แล้วทำต่อได้';
  for(const [engine,name] of [['lemo','ทำต่อจากจุดที่บันทึกไว้'],['classic','ทำต่อจากส่วนที่บันทึกไว้']]){
    await stoppedVoice(p,engine,reason,null);
    const target=p.locator('#test-target'),resume=target.getByRole('button',{name,exact:true});
    await resume.waitFor();
    assert.ok(await target.getByText(reason,{exact:true}).isVisible());
    assert.equal(await target.getByText(/วงเงินเพิ่มสูงสุด/).count(),0);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot(p,'voice-refused-'+engine+'.png');
    await resume.click();
    await resume.waitFor({state:'detached'});
    assert.deepEqual(await p.evaluate(()=>posts),[['retry',null]]);
  }
 });
 await test('The working list says what a Classic clip that stopped or waits in the voice step needs',async p=>{
  const seen=await p.evaluate(async()=>{
    const job={id:'j1',kind:'episode',draft_id:'draft-7',status:'FAILED',stage:'GENERATING_AUDIO',error:'ElevenLabs หยุด',attempts:1,max_attempts:3,events:[],title:'คลิป',created_at:new Date(),updated_at:new Date()};
    const sent=[];api=async path=>{sent.push(path);return {ok:true};};load=()=>{};
    const look=async change=>{
      const card=mkCard('j1');patchJob(card,{...job,...change});const text=card.who.textContent+card.sub.textContent,button=card.act.querySelector('button');
      sent.length=opened.length=0;button?.click();await new Promise(done=>setTimeout(done));
      return {text,button:button?.textContent,sent:[...sent],opened:[...opened]};
    };
    return [await look({open_voice:true}),await look({open_voice:false}),await look({status:'GENERATING_AUDIO'}),await look({voice_unsaved:true})];
  });
  const [priced,free,waits,unsaved]=seen;
  // A new request may be a second payment, so only the clip with its price panel can start it.
  assert.deepEqual([priced.button,priced.sent,priced.opened],['ดูราคาขอเสียงใหม่',[],['draft-7']]);
  assert.match(priced.text,/ดูราคาและยืนยันก่อนขอเสียงใหม่/);assert.doesNotMatch(priced.text,/ทำต่อจากขั้นที่ค้าง|ลองใหม่เอง/);
  assert.deepEqual([free.button,free.sent,free.opened],['ทำต่อจากขั้นที่ค้าง',['/app/api/jobs/j1/retry'],[]]);
  // A clip that stopped before every part was saved at once may have to order its voice again.
  assert.match(free.text,/กด "ทำต่อจากขั้นที่ค้าง" ได้.*เสียงที่บันทึกไว้แล้วไม่คิดเงินซ้ำ/);assert.doesNotMatch(free.text,/ไม่เสียเครดิตเสียงซ้ำ/);
  assert.equal(waits.button,undefined);assert.match(waits.text,/ElevenLabs หยุด · ระบบจะลองใหม่เอง/);
  // An old clip has no price panel. Its button orders the audio that is missing again, so the text must not call that free.
  assert.deepEqual([unsaved.button,unsaved.sent],['ทำต่อจากขั้นที่ค้าง',['/app/api/jobs/j1/retry']]);
  assert.match(unsaved.text,/อาจคิดเงินไปแล้วแต่ยังไม่มีไฟล์เสียง.*ตรวจยอดใช้งานใน ElevenLabs ก่อน.*"ทำต่อจากขั้นที่ค้าง".*อาจคิดเงินอีกครั้ง/);
  assert.doesNotMatch(unsaved.text,/ไม่เสียเครดิตเสียงซ้ำ/);
 });
 await test('A Classic clip that waits for ElevenLabs says that it tries again by itself',async p=>{
  await stoppedVoice(p,'classic','ElevenLabs ยังรับคำขอทำเสียงไม่ได้ (HTTP 429) · ยังไม่ได้ทำเสียงนี้',null,'GENERATING_AUDIO');
  const target=p.locator('#test-target');
  await target.getByText('ElevenLabs ยังรับคำขอทำเสียงไม่ได้ (HTTP 429) · ยังไม่ได้ทำเสียงนี้ · ระบบจะลองใหม่เอง',{exact:true}).waitFor();
  assert.equal(await target.getByRole('button',{name:/ทำต่อ/}).count(),0);
  await stoppedVoice(p,'classic',null,null,'GENERATING_AUDIO');
  await target.getByText('กำลังสร้างเสียงพากย์และเสียงประกอบ',{exact:true}).waitFor();
 });
 await test('The job drawer shows what the drawing brain saw and decided for every scene',async p=>{
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(()=>{
    window.reads=0;
    const picture='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a78cAAAAASUVORK5CYII=';
    const reviewed={cover:{verdict:'repaired',before:'before.jpg',after:'after.jpg',description:'ป้ายบังหน้าในวินาทีที่ 4 ย้ายลงมาแล้ว'},
      party:{verdict:'kept',before:'party.jpg',description:'ภาพครบถ้วน'},scope:{verdict:'skipped',problem:'Claude ยังรับคำขอไม่ได้'}};
    api=async()=>{reads++;return {status:'RENDERING',tracking:{phase:'rendering',title:'กำลังเรนเดอร์',detail:'กำลังสร้างเฟรม',action:'wait',terminal:false,completed_scenes:1,total_scenes:3,progress:1/3,pending_costs:0},
      stage_results:{LEMO_REVIEW:reviewed},assets:['before.jpg','after.jpg','party.jpg'].map(key=>({kind:'scene_proof',storage_key:key,url:picture}))};};
    const box=h('section',{class:'chars'});document.querySelector('#test-target').append(box);lemoJobTracker(box,{job_id:'lemo-job'},()=>{});
  });
  const reviews=p.locator('details').filter({hasText:'ผลที่สมองตรวจภาพของตัวเอง'});
  await reviews.locator('summary').click();
  assert.match(await reviews.locator('summary').textContent(),/แก้ 1 จาก 3 ฉาก/);
  assert.ok(await reviews.getByText('ป้ายบังหน้าในวินาทีที่ 4 ย้ายลงมาแล้ว',{exact:true}).isVisible());
  assert.ok(await reviews.getByText('Claude ยังรับคำขอไม่ได้',{exact:true}).isVisible());
  assert.deepEqual(await reviews.locator('img').evaluateAll(all=>all.map(i=>i.alt)),['ฉาก cover ก่อนตรวจ','ฉาก cover หลังแก้','ฉาก party ก่อนตรวจ']);
  // Refreshing the status must not close what the owner is reading.
  await p.getByRole('button',{name:'ตรวจสถานะอีกครั้ง',exact:true}).click();
  await p.waitForFunction(()=>reads>1);
  assert.equal(await reviews.evaluate(el=>el.open),true);
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot(p,'lemo-scene-reviews.png',{fullPage:true});
 });
 await test('Classic opens directly with a summary, no visible fields, and one duplicate-safe confirmation',async p=>{
  await p.evaluate(()=>creativeDraftView(document.getElementById('test-target'),fixture,async()=>{}));const target=p.locator('#test-target');
  assert.equal(await target.locator('input:visible,textarea:visible,select:visible').count(),0);assert.equal(await target.locator('input[type=checkbox]').count(),0);
  assert.equal(await target.getByText(/วงเงินอนุมัติในระบบ \$3\.00 · ฿102\.00/).count(),1);assert.match(await target.textContent(),/ไม่ใช่ราคาที่รับประกัน/);assert.match(await target.textContent(),/670/);assert.match(await target.textContent(),/ไม่เผยแพร่อัตโนมัติ/);
  assert.equal((await p.evaluate(()=>calls)).filter(x=>x.method!=='GET').length,0);
  await p.evaluate(()=>{const old=api;api=async(path,opts)=>{if(path.endsWith('/approve')){await new Promise(r=>window.releaseApproval=r);}return old(path,opts);};});
  await target.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).click();await p.evaluate(()=>{document.querySelector('#test-target .btn.primary').click();});assert.equal(await target.getByRole('button',{name:'กำลังส่งผลิต…'}).isDisabled(),true);await p.evaluate(()=>releaseApproval());await p.waitForFunction(()=>opened.length===1);
  const calls=await p.evaluate(()=>window.calls.filter(x=>x.path.endsWith('/approve')));assert.equal(calls.length,1);assert.deepEqual(calls[0].body,{revision:'revision-1',quote_hash:'quote-1',confirm:true});
 });
 await test('Unknown and uncertain-style disclosures remain visible without acknowledgment checkboxes',async p=>{
  await p.evaluate(()=>{quote.classic_approval.style_ack_required=true;return classicCostDialog(document.getElementById('test-target'),'classic-test');});
  assert.match(await p.locator('#test-target').textContent(),/AI ยังไม่มั่นใจ/);assert.equal(await p.locator('#test-target input').count(),0);assert.equal(await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).isEnabled(),true);
 });
 await test('Quote load error can be retried without submitting production',async p=>{
  await p.evaluate(()=>{const old=api;let fail=true;api=async(path,opts)=>{if(path.endsWith('/estimate')&&fail){fail=false;throw Error('temporary failure');}return old(path,opts);};return classicCostDialog(document.getElementById('test-target'),'classic-test');});
  await p.getByRole('button',{name:'โหลดรายการผลิตอีกครั้ง'}).click();await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();assert.equal((await p.evaluate(()=>calls)).filter(x=>x.method==='POST').length,0);
 });
 await test('Lost approval response retries the same revision rather than creating a new request',async p=>{
  await p.evaluate(()=>{const old=api;let fail=true;api=async(path,opts)=>{const result=await old(path,opts);if(path.endsWith('/approve')&&fail){fail=false;throw TypeError('network failed');}return result;};return classicCostDialog(document.getElementById('test-target'),'classic-test');});
  await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).click();await p.getByText(/ระบบจะตรวจงานเดิม/).waitFor();await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).click();await p.waitForFunction(()=>opened.length===1);const calls=await p.evaluate(()=>window.calls.filter(x=>x.method==='POST'));assert.equal(calls.length,2);assert.deepEqual(calls[0].body,calls[1].body);
 });
 await test('A changed quote is shown for confirmation again without automatic resubmission',async p=>{
  await p.evaluate(()=>{const old=api;let fail=true;api=async(path,opts)=>{if(path.endsWith('/approve')&&fail){fail=false;await old(path,opts);quote.revision='revision-2';quote.quote_hash='quote-2';quote.classic_approval.max_usd=4;const e=Error('quote changed');e.status=409;throw e;}return old(path,opts);};return classicCostDialog(document.getElementById('test-target'),'classic-test');});
  await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).click();await p.getByText(/วงเงินอนุมัติในระบบ \$4\.00 · ฿136\.00/).waitFor();assert.equal(await p.evaluate(()=>approvalCount),1);await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).click();await p.waitForFunction(()=>opened.length===1);const body=await p.evaluate(()=>calls.filter(x=>x.path.endsWith('/approve')).at(-1).body);assert.equal(body.revision,'revision-2');
 });
 await test('Insufficient budget or missing Classic recommendation cannot trigger approval',async p=>{
  await p.evaluate(()=>{quote.classic_approval.available=false;quote.classic_approval.reason='วงเงินที่บันทึกไว้ไม่พอ';return classicCostDialog(document.getElementById('test-target'),'classic-test');});assert.equal(await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).isDisabled(),true);assert.match(await p.locator('#test-target').textContent(),/วงเงินที่บันทึกไว้ไม่พอ/);await p.evaluate(()=>document.querySelector('#test-target button').click());assert.equal(await p.evaluate(()=>approvalCount),0);
  await p.evaluate(()=>{delete quote.classic_approval;return classicCostDialog(document.getElementById('test-target'),'classic-test');});assert.equal(await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).isDisabled(),true);
 });
 await test('Submitted Classic draft shows existing job status and never offers another production approval',async p=>{
  await p.evaluate(()=>{fixture.status='submitted';fixture.job_id='saved-job';const old=api;api=async(path,opts)=>path.endsWith('/jobs/saved-job')?{status:'GENERATING_AUDIO',progress:.2,stage:'กำลังสร้างเสียง'}:old(path,opts);return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});});assert.equal(await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).count(),0);assert.match(await p.locator('#test-target').textContent(),/กำลังสร้างเสียง/);assert.equal(await p.evaluate(()=>estimateCount),0);
 });
 await test('Terminal Classic job statuses override a stale rendering stage',async p=>{
  for(const [status,message] of [['CANCELLED','ยกเลิกการผลิตแล้ว'],['FAILED','ผลิตยังไม่สำเร็จ'],['READY_TO_POST','คลิปพร้อมใช้']]){
   await p.evaluate(status=>{fixture.status='submitted';fixture.job_id='saved-job';api=async()=>({status,stage:'RENDERING',progress:1,error:null});return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});},status);
   const text=await p.locator('#test-target').textContent();assert.ok(text.includes(message),text);assert.ok(!text.includes('กำลังประกอบวิดีโอ'),text);assert.equal(await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).count(),0);
  }
 });
 await test('Recent drafts and polling distinguish a real production job from missing or terminal jobs',async p=>{
  await p.clock.install();
  await p.evaluate(()=>{
   frame();STYLE_LIST=[];MUSIC_LIST=[];
   const st={llm:true,web_search:true,models:[],reasoning_levels:[],formats:{},daily_limit:20,drafts_today:0,max_credits:4500};
   const make=(id,job_status,job_id)=>({id,topic:id,status:'submitted',job_id,job_status,created_at:new Date().toISOString()});
   const missing=make('ร่างเก่า',null,null),cancel=make('งานที่ยกเลิก','CANCELLED','job-1');
   studio(st,[missing,cancel,make('สร้างคลิปเสร็จ','READY_TO_POST','job-2'),make('งานล้มเหลว','FAILED','job-3')]);
   window.busyWithoutJobs=S.studioBusy;
   window.activeJob=inProgress(make('เรนเดอร์','RENDERING','job-4'));
   window.statusReads=0;
   const previous=api;api=async(path,...args)=>{if(path.endsWith('/drafts/'+missing.id)){statusReads++;return missing;}return previous(path,...args);};
   openDraft=window.openStudioDraft;
  });
  const list=p.locator('.drafts');
  assert.equal(await list.locator('.pulse').count(),0);
  assert.equal(await p.evaluate(()=>busyWithoutJobs),false);assert.equal(await p.evaluate(()=>activeJob),true);
  assert.match(await list.textContent(),/ยกเลิกการผลิตแล้ว/);
  await list.getByRole('button',{name:/^ร่างเก่า/}).click();
  await p.locator('.drawer').getByRole('heading',{name:'ไม่พบงานผลิตที่เชื่อมกับร่าง',exact:true}).last().waitFor();
  await p.clock.runFor(10000);
  assert.equal(await p.evaluate(()=>statusReads),1);
  assert.equal(await p.locator('.drawer').getByRole('button',{name:'ดูความคืบหน้า'}).count(),0);
 });
 await test('On a phone the state of a draft stands below its title, which keeps the width of the row',async p=>{
  await p.evaluate(()=>{
   frame();
   const make=(id,more)=>({id,topic:'ทำไมน้ำทะเลถึงเค็มทั้งที่แม่น้ำทุกสายที่ไหลลงไปเป็นน้ำจืด แล้วทะเลจะเค็มขึ้นเรื่อย ๆ ไหม',status:'ready',created_at:'2026-12-28T04:50:16Z',creative:{engine:'classic'},...more});
   mainEl.append(draftList([make('a',{status:'failed',waits_for_review:true,scene_progress:{done:7,total:7}}),make('b',{last:'ร่างพร้อมให้ตรวจ',costs:{usd:.05,estimated_usd:.05}})]));
  });
  for(const [width,below] of [[1200,false],[560,true],[390,true],[320,true]]){
   await p.setViewportSize({width,height:844});
   const rows=await p.locator('.draft-row').evaluateAll(all=>all.map(row=>{
    const box=what=>{const {left,right,top,bottom,width}=row.querySelector(what).getBoundingClientRect();return {left,right,top,bottom,width};};
    return {row:row.getBoundingClientRect().width,title:box('b'),state:box('.chip'),note:box('.sub')};
   }));
   assert.equal(rows.length,2);
   for(const {row,title,state,note} of rows){
    if(below){
     assert.ok(title.width>row*0.7,`the title has ${title.width} of ${row} at ${width}`);
     assert.ok(state.top>=title.bottom&&state.left===title.left,'the state is below the title at '+width);
    }else assert.ok(state.left>=title.right&&state.top<title.bottom,'the state is beside the title at '+width);
    assert.ok(note.top>=state.bottom&&note.left===title.left,'the note comes last at '+width);
   }
   assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'no sideways scrolling at '+width);
   await shot(p,'draft-rows-'+width+'.png');
  }
 });
 await test('Composer keeps voice and engine choices but does not carry Lemo budget/style into Classic',async p=>{
  await p.evaluate(()=>{frame();STYLE_LIST=[];MUSIC_LIST=[];const old=api,levels={'gpt-6.1-sol':['low','medium','high']};api=async(path,opts)=>path.endsWith('/drafts')&&opts?.method==='POST'?(window.created=JSON.parse(opts.body),{id:'created'}):path.startsWith('/app/api/studio/brain-models')?{providers:{openai:{status:'ready',models:['gpt-6.1-sol'],levels,drawing_defaults:{'gpt-6.1-sol':'high'},writing:{status:'ready',levels}}}}:old(path,opts);const st={llm:true,web_search:true,creative:{enabled:true,styles:[{id:'rubber-hose',name:'Rubber Hose'}]},models:[{id:'gpt-6.1-sol',label:'Sol'}],model:'gpt-6.1-sol',reasoning_levels:[],formats:{},daily_limit:20,drafts_today:1,max_credits:4500};studio(st,[]);});
  assert.equal(await p.getByLabel('งบสูงสุด USD',{exact:true}).isVisible(),false);await p.getByLabel('Rendering engine').selectOption('lemo');assert.equal(await p.getByLabel('งบสูงสุด USD',{exact:true}).isVisible(),true);await p.getByLabel('งบสูงสุด USD',{exact:true}).fill('0');await p.getByLabel('การเลือกสไตล์',{exact:true}).selectOption('manual');await p.getByLabel('โมเดลเสียง',{exact:true}).selectOption('eleven_v3');await p.getByLabel('Rendering engine').selectOption('classic');assert.equal(await p.getByLabel('งบสูงสุด USD',{exact:true}).isVisible(),false);await p.getByLabel('หัวข้อเรื่อง',{exact:true}).fill('คนชื่อกร ใครจ่ายบิล');await p.getByRole('button',{name:'เริ่มค้นและเขียน',exact:true}).click();await p.waitForFunction(()=>window.created);assert.deepEqual(await p.evaluate(()=>created.creative),{engine:'classic',tts_model:'eleven_v3',sfx_model:'eleven_text_to_sound_v3',mode:'auto'});
 });
 await test('New and returning owners see 6.2 Sol high, explicit choices persist, unavailable defaults require selection',async p=>{
  const values=await p.evaluate(()=>{
    const models=['gpt-6.2-sol','gpt-6.1-sol','gpt-7.1-nova'].map(id=>({id,label:generationModelLabel(id)}));
    const controls=(ids=models)=>brainControls(ids,'gpt-6.2-sol',['low','medium','high'],'high',{source:'openai'},'Model','Effort');
    const values=c=>[c.modelSel.value,c.effSel.value];
    const fresh=values(controls());localStorage.setItem('ms.ai',JSON.stringify({model:'gpt-6.1-sol',reasoning:'high'}));
    const migrated=controls(), upgraded=values(migrated);migrated.modelSel.value='gpt-7.1-nova';migrated.effSel.value='low';migrated.effSel.dispatchEvent(new Event('change'));
    const manual=values(controls());localStorage.removeItem('ms.ai');
    return {fresh,upgraded,manual,unavailable:values(controls(models.slice(1))),label:clipDisplayTitle({generation_model:'gpt-7.1-nova',title:'คลิป'})};
  });
  assert.deepEqual(values,{fresh:['gpt-6.2-sol','high'],upgraded:['gpt-6.2-sol','high'],manual:['gpt-7.1-nova','low'],unavailable:['','high'],label:'[GPT-7.1 Nova] คลิป'});
 });
 await test('An open model picker refreshes the account list without resetting the story or a manual selection',async p=>{
  const result=await p.evaluate(async()=>{
    let release;const gate=new Promise(resolve=>release=resolve);const calls=[];
    api=async(path)=>{calls.push(path);await gate;return {models:[{id:'gpt-6.2-sol',label:'Sol'},{id:'gpt-6.1-terra',label:'Terra'},{id:'gpt-7.1-nova',label:'Nova'}],model_catalog:{source:'openai',checked_at:new Date().toISOString()}};};
    const controls=brainControls([{id:'gpt-6.2-sol',label:'Sol'},{id:'gpt-6.1-terra',label:'Terra'}],'gpt-6.2-sol',['low','high'],'high',{source:'openai',checked_at:'2020-01-01T00:00:00Z'},'Model','Effort');
    const topic=h('textarea',{});topic.value='เรื่องที่ยังเขียนไม่จบ';document.body.append(topic,controls.modelSel);
    const requests=[refreshVisibleBrains(),refreshVisibleBrains()];controls.modelSel.value='gpt-6.1-terra';controls.modelSel.dispatchEvent(new Event('change'));
    release();await Promise.all(requests);return {topic:topic.value,model:controls.modelSel.value,ids:[...controls.modelSel.options].map(o=>o.value),calls};
  });
  assert.deepEqual(result,{topic:'เรื่องที่ยังเขียนไม่จบ',model:'gpt-6.1-terra',ids:['gpt-6.2-sol','gpt-6.1-terra','gpt-7.1-nova'],calls:['/app/api/studio/openai-models']});
 });
 await test('Trend search uses its own OpenAI picker, refreshes its list and submits the selected model once',async p=>{
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(()=>{
   frame();STYLE_LIST=[];MUSIC_LIST=[];
   const models=['gpt-6.2-sol','gpt-6.1-terra','gpt-6.2-astra'].map(id=>({id,label:generationModelLabel(id)}));
   const catalog={source:'openai',checked_at:new Date().toISOString()};
   const st={provider:'openai',llm:true,web_search:true,model:'gpt-6.2-sol',models,model_catalog:catalog,reasoning:'high',reasoning_levels:['low','medium','high'],formats:{},daily_limit:20,drafts_today:0,max_credits:4500,trend_research:{enabled:true,research_model:'gpt-6.1-terra',models,model_catalog:catalog}};
   window.reopenTrendScreen=()=>studio(st,[]);
   const previous=api;window.searchPosts=[];window.modelRefreshes=0;
   api=async(path,opts={})=>{
    if(path==='/app/api/studio/openai-models?refresh=1'){modelRefreshes++;return {models:[...models,{id:'gpt-7-sol',label:'GPT-7 Sol'}],model_catalog:catalog};}
    if(path.endsWith('/trends/current'))return {current:null,last_result:null};
    if(path.endsWith('/trends/refresh')){const req=JSON.parse(opts.body);searchPosts.push(req);return {id:'saved-job',status:'queued',model:req.model};}
    if(searchPosts[0] && path.endsWith('/runs/'+searchPosts[0].request_id))return {...searchPosts[0],id:'saved-job',status:'done',results:[]};
    if(path.includes('/trends/runs/'))throw Object.assign(Error('missing'),{status:404});
    return previous(path,opts);
   };
   reopenTrendScreen();
  });
  const research=p.getByRole('form',{name:'ค้นหาเทรนด์',exact:true});
  const model=research.getByLabel('สมองค้นหาเทรนด์',{exact:true}),query=research.getByLabel('เรื่องที่อยากค้นหา',{exact:true});
  assert.equal(await model.inputValue(),'gpt-6.1-terra');
  await query.fill('แมวไทย');await model.selectOption('gpt-6.2-sol');
  await p.evaluate(()=>refreshVisibleBrains(true));
  await p.waitForFunction(()=>document.querySelector('[aria-label="สมองค้นหาเทรนด์"] option[value="gpt-7-sol"]'));
  assert.equal(await model.inputValue(),'gpt-6.2-sol');assert.equal(await query.inputValue(),'แมวไทย');
  const button=research.getByRole('button',{name:'ค้นหาเทรนด์',exact:true});
  await button.evaluate(b=>{b.click();b.click();});
  await p.waitForFunction(()=>searchPosts.length===1);
  await research.getByText('ค้นหาเสร็จแล้ว',{exact:true}).waitFor();
  assert.equal(await research.getByText(/คนละคำค้น/).count(),0);
  const posts=await p.evaluate(()=>searchPosts);assert.equal(posts.length,1);assert.equal(posts[0].model,'gpt-6.2-sol');assert.equal(posts[0].query,'แมวไทย');
  assert.equal(await p.evaluate(()=>modelRefreshes),1);
  const sizes=await research.evaluate(e=>({width:e.clientWidth,content:e.scrollWidth}));assert.ok(sizes.content<=sizes.width+1,JSON.stringify(sizes));
  await p.evaluate(()=>reopenTrendScreen());
  assert.equal(await model.inputValue(),'gpt-6.2-sol');
  await p.evaluate(()=>localStorage.setItem('ms.trend_brain',JSON.stringify({version:2,model:'gpt-retired'})));
  await p.evaluate(()=>reopenTrendScreen());assert.equal(await model.inputValue(),'');assert.equal(await button.isDisabled(),true);
 });
 await test('a timed-out research stage resumes the saved job and shows progress without submitting another search',async p=>{
  await p.evaluate(()=>{
   frame();STYLE_LIST=[];MUSIC_LIST=[];const models=[{id:'gpt-6.2-sol',label:'GPT-6.2 Sol'}];
   const saved={id:'stored',request:{query:'เรื่องใกล้ตัว',model:models[0].id,platform:'both'},error:'OpenAI เกินเวลารอ',status:'failed',can_resume_openai:true,firecrawl:{actual:4}};
   window.resumePosts=[];
   api=async(path,opts={})=>{
    if(opts.method==='POST'){resumePosts.push({path,body:JSON.parse(opts.body)});saved.status='queued';saved.error=null;saved.can_resume_openai=false;saved.details={openai_stage:'score'};return {id:saved.id};}
    if(path.endsWith('/trends/current'))return {current:structuredClone(saved),last_result:null};
    if(path.endsWith('/runs/stored'))return structuredClone(saved);
    return {};
   };
   window.finishResearch=()=>{saved.status='partial';saved.details={model:models[0].id};};
   studio({provider:'openai',llm:true,web_search:true,model:models[0].id,models,reasoning:'high',reasoning_levels:['high'],formats:{},daily_limit:20,drafts_today:0,max_credits:4500,trend_research:{enabled:true,research_model:models[0].id,models}},[]);
  });
  const region=p.getByRole('form',{name:'ค้นหาเทรนด์',exact:true});
  await region.getByRole('button',{name:'ตรวจคำขอเดิม'}).evaluate(b=>{b.click();b.click();});
  await region.getByText(/กลับมาดูงานเดิมได้/).waitFor();await p.evaluate(()=>finishResearch());
  await region.getByText('ยังไม่มีหัวข้อที่ยืนยันได้ตามคำค้น',{exact:true}).waitFor();
  assert.deepEqual(await p.evaluate(()=>resumePosts),[{path:'/app/api/studio/trends/runs/stored/retry',body:{replace_cancelled:false}}]);
  assert.equal(await region.getByText('OpenAI เกินเวลารอ').count(),0);
 });
 await test('a fresh tab follows an existing background search to a terminal result using only reads',async p=>{
  await p.evaluate(()=>{
   frame();STYLE_LIST=[];MUSIC_LIST=[];window.trendReads=0;window.writes=[];
   const m={id:'gpt-6.2-sol',label:'GPT-6.2 Sol'};
   api=async(path,opts={})=>{
    if(opts.method==='POST')writes.push(path);
    if(path.endsWith('/trends/current')){
     const done=++trendReads>1;
     return {current:{id:'existing',created_at:new Date().toISOString(),status:done?'partial':'queued',query:'เรื่องเดิม',model:m.id,stage:'top_five',provider_status:'queued',results:[]},last_result:null};
    }return {};
   };
   studio({llm:true,provider:'openai',model:m.id,models:[m],reasoning:'high',reasoning_levels:['high'],formats:{},trend_research:{enabled:true,research_model:m.id,models:[m]}},[]);
  });
  const region=p.getByRole('form',{name:'ค้นหาเทรนด์',exact:true});
  await region.getByText(/OpenAI รอคิว/).waitFor();
  await region.getByText('ยังไม่มีหัวข้อที่ยืนยันได้ตามคำค้น',{exact:true}).waitFor();
  assert.deepEqual(await p.evaluate(()=>({reads:trendReads,writes})),{reads:2,writes:[]});
 });
 await test('Classic confirmation fits a narrow mobile drawer without horizontal overflow',async p=>{
  await p.setViewportSize({width:390,height:844});await p.evaluate(()=>{const target=document.getElementById('test-target');target.className='drawer';target.style.padding='20px';return creativeDraftView(target,fixture,async()=>{});});
  const sizes=await p.locator('#test-target').evaluate(el=>({scroll:el.scrollWidth,width:el.clientWidth}));assert.ok(sizes.scroll<=sizes.width+1,JSON.stringify(sizes));assert.equal(await p.locator('#test-target input:visible,#test-target textarea:visible,#test-target select:visible').count(),0);
 });
 await test('Lemo opens with bounded production confirmation and optional storyboard editing',async p=>{
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';quote.lemo_approval=quote.classic_approval;quote.gates={enabled:true};
   return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});
  });
  assert.equal(await p.locator('#test-target input:visible,textarea:visible,select:visible').count(),0);
  assert.ok(await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).isEnabled());
  assert.equal(await p.evaluate(()=>estimateCount),1);
  assert.equal(await p.getByText(/ดูภาพที่ตัวเองวาด/).count(),0,'this quote was made without the check');
  await p.evaluate(()=>{document.getElementById('test-target').replaceChildren();quote.scene_review={version:1};return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});});
  assert.match(await p.getByText(/ดูภาพที่ตัวเองวาด/).textContent(),/1 ครั้งต่อฉาก.*วงเงินเดิม/);
  await p.locator('summary').filter({hasText:'ปรับบท สไตล์ และรายละเอียดฉาก'}).click();
  assert.ok(await p.getByLabel('สไตล์หลัก',{exact:true}).isVisible());
  assert.ok(await p.getByLabel('บทฉาก one',{exact:true}).isVisible());
 });
 await test('A finished Lemo clip takes a note for one scene and opens its new version',async p=>{
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';fixture.status='submitted';fixture.job_id='done-job';
   const answer=api;
   api=async(path,opts={})=>{const r=await answer(path,opts);if(path.endsWith('/regenerate-scene'))return {id:'new-version'};if(path.includes('/jobs/'))throw Error('อ่านไม่ได้');return r;};
   return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});
  });
  await p.locator('summary').filter({hasText:'สั่งวาดฉากใหม่'}).click();
  assert.equal(await p.getByLabel('บทฉาก one',{exact:true}).isDisabled(),true,'the finished clip itself cannot change');
  const note=p.getByLabel('สิ่งที่ต้องแก้ one',{exact:true});
  assert.equal(await note.getAttribute('maxlength'),'500');
  await note.fill('ป้ายชื่อบังหน้าแว่น');
  await note.scrollIntoViewIfNeeded();
  await shot(p,'lemo-redraw-note.png');
  await p.getByRole('button',{name:'วาดฉากนี้ใหม่ในเวอร์ชันใหม่…',exact:true}).evaluate(b=>{b.click();b.click();});
  await p.waitForFunction(()=>opened.length);
  assert.deepEqual(await p.evaluate(()=>[opened,calls.filter(c=>c.method==='POST')]),
   [['new-version'],[{path:'/app/api/creative/classic-test/regenerate-scene',method:'POST',body:{scenes:[{seg:'one',note:'ป้ายชื่อบังหน้าแว่น'}]}}]]);
 });
 await test('A new Lemo version lists what it draws, collects more requests and takes one back before approval',async p=>{
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';fixture.creative.reference_job='done-job';
   const plan=fixture.creative.selection.plan,script=fixture.storyboard.script;
   for(const seg of ['two','three','four']){plan.scenes.push({...structuredClone(plan.scenes[0]),seg});script.push({...script[0],id:seg});}
   quote.lemo_approval=quote.classic_approval;quote.gates={enabled:true};
   quote.scenes=[{seg:'one',state:'kept'},{seg:'two',state:'requested',note:'ป้ายชื่อบังหน้าแว่น'},{seg:'three',state:'edited'},{seg:'four',state:'kept'}];
   const answer=api;
   api=async(path,opts={})=>{const r=await answer(path,opts);return path.endsWith('/regenerate-scene')?{id:fixture.id}:r;};
   const target=document.getElementById('test-target');
   window.open_=()=>{target.replaceChildren();return creativeDraftView(target,fixture,open_);};
   return open_();
  });
  const list=p.getByRole('region',{name:'ฉากในเวอร์ชันนี้'}),confirm=p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true});
  assert.match(await list.innerText(),/วาดใหม่ 2 จาก 4 ฉาก[^]*ฉาก 2 · วาดใหม่ตามที่ขอ: «ป้ายชื่อบังหน้าแว่น»[^]*ฉาก 3 · วาดใหม่ เพราะบท[^]*ฉาก 1, ฉาก 4 ใช้ภาพเดิม ไม่เสียค่าวาด/);
  assert.equal(await list.evaluate(el=>Boolean(el.compareDocumentPosition(document.querySelector('.btn.primary'))&Node.DOCUMENT_POSITION_FOLLOWING)),true,'before the button that spends');
  await shot(p,'lemo-version-scenes.png');
  await list.getByRole('button',{name:'ยกเลิกวาดใหม่ two'}).click();
  await p.waitForFunction(()=>estimateCount===2);
  await list.getByRole('button',{name:'วาดใหม่ทุกฉาก'}).click();
  await p.waitForFunction(()=>estimateCount===3);
  await p.locator('summary').filter({hasText:'ปรับบท สไตล์ และรายละเอียดฉาก'}).click();
  await p.getByLabel('สิ่งที่ต้องแก้ four',{exact:true}).fill('สีจืดไป');
  assert.ok(await confirm.isEnabled(),'typing a note changes nothing that is on sale');
  await p.getByRole('button',{name:'วาดฉากนี้ใหม่',exact:true}).nth(3).click();
  await p.waitForFunction(()=>estimateCount===4);
  await p.locator('summary').filter({hasText:'ปรับบท สไตล์ และรายละเอียดฉาก'}).click();
  await p.getByLabel('บทฉาก one',{exact:true}).fill('คนชื่อกร กินข้าวคนเดียว');
  await p.getByRole('button',{name:'วาดฉากนี้ใหม่',exact:true}).first().click();
  assert.deepEqual(await p.evaluate(()=>[opened,calls.filter(c=>c.method==='POST').map(c=>c.body)]),
   [[],[{seg:'two',redraw:false},{scenes:[{seg:'one'},{seg:'four'}]},{scenes:[{seg:'four',note:'สีจืดไป'}]}]],'an unsaved edit must be saved first');
  assert.ok(await p.getByText('บันทึกการแก้ไขก่อนสั่งวาดฉากใหม่').isVisible());
  assert.equal(await p.evaluate(()=>approvalCount),0);
 });
 await test('What the owner typed about a Lemo scene is neither lost nor ignored',async p=>{
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';fixture.creative.reference_job='done-job';
   const plan=fixture.creative.selection.plan,script=fixture.storyboard.script;
   for(const seg of ['two','three']){plan.scenes.push({...structuredClone(plan.scenes[0]),seg});script.push({...script[0],id:seg});}
   quote.lemo_approval=quote.classic_approval;quote.gates={enabled:true};
   quote.scenes=[{seg:'one',state:'kept'},{seg:'two',state:'requested'},{seg:'three',state:'kept'}];
   const target=document.getElementById('test-target'),levels={'gpt-6.1-sol':['low','medium','high']};let failing=true;
   const answer=api;
   api=async(path,opts={})=>{const r=await answer(path,opts);if(path.endsWith('/scene-models'))return {openai:{status:'ready',levels,drawing_defaults:{},writing:{status:'ready',levels}}};if(!path.endsWith('/regenerate-scene'))return r;if(failing){failing=false;throw Error('เครือข่ายขัดข้อง');}return {id:fixture.id};};
   window.open_=()=>{target.replaceChildren();return creativeDraftView(target,fixture,open_);};
   return open_();
  });
  const note=seg=>p.getByLabel('สิ่งที่ต้องแก้ '+seg,{exact:true}),confirm=p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true});
  const details=p.locator('summary').filter({hasText:'ปรับบท สไตล์ และรายละเอียดฉาก'}),sent=()=>p.evaluate(()=>calls.filter(c=>c.path.endsWith('/regenerate-scene')).map(c=>c.body));
  await details.click();
  await note('one').fill('ป้ายบังหน้า');await note('three').fill('  ');
  await p.getByLabel('บทฉาก one',{exact:true}).fill('คนชื่อกร กินข้าวคนเดียว');
  await p.getByRole('button',{name:'บันทึกการแก้ไข',exact:true}).click();
  await p.waitForFunction(()=>estimateCount===2);
  // The page was built again. The note is still there, and production waits until it is sent or deleted.
  await confirm.click();
  await p.getByRole('alert').filter({hasText:'ฉาก 1 มีข้อความที่ยังไม่ได้สั่งวาด'}).waitFor();
  assert.ok(await note('one').isVisible());assert.equal(await note('one').inputValue(),'ป้ายบังหน้า');
  assert.equal(await p.evaluate(()=>approvalCount),0);
  // Any redraw button sends it along. A failed request loses nothing.
  const three=p.getByRole('button',{name:'วาดฉากนี้ใหม่',exact:true}).nth(2),both=[{seg:'one',note:'ป้ายบังหน้า'},{seg:'three'}];
  await three.click();await p.getByText('เครือข่ายขัดข้อง').waitFor();
  assert.equal(await note('one').inputValue(),'ป้ายบังหน้า');
  await three.click();await p.waitForFunction(()=>estimateCount===3);
  assert.deepEqual(await sent(),[{scenes:both},{scenes:both}]);
  await details.click();assert.equal(await note('one').inputValue(),'','it was sent');
  await confirm.click();await p.waitForFunction(()=>approvalCount===1);
 });
 await test('What the owner types while a Lemo request is on its way stays for the new version',async p=>{
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';fixture.status='submitted';fixture.job_id='done-job';
   const plan=fixture.creative.selection.plan,script=fixture.storyboard.script;
   for(const seg of ['two','three']){plan.scenes.push({...structuredClone(plan.scenes[0]),seg});script.push({...script[0],id:seg});}
   quote.lemo_approval=quote.classic_approval;quote.gates={enabled:true};quote.scenes=[];
   const answer=api,target=document.getElementById('test-target');
   api=async(path,opts={})=>{
    if(path.includes('/jobs/'))throw Error('อ่านไม่ได้');
    const r=await answer(path,opts);
    if(!path.endsWith('/regenerate-scene'))return r;
    await new Promise(resolve=>{window.arrive=resolve;});
    return {id:'new-version'};
   };
   window.version=()=>{target.replaceChildren();return creativeDraftView(target,{...fixture,id:'new-version',status:'ready',job_id:null,creative:{...fixture.creative,reference_job:'done-job'}},async()=>{});};
   return creativeDraftView(target,fixture,async()=>{});
  });
  const note=seg=>p.getByLabel('สิ่งที่ต้องแก้ '+seg,{exact:true}),details=name=>p.locator('summary').filter({hasText:name});
  await details('สั่งวาดฉากใหม่').click();
  await note('one').fill('ป้ายบังหน้า');await note('two').fill('สีจืดไป');
  await p.getByRole('button',{name:'วาดฉากนี้ใหม่ในเวอร์ชันใหม่…',exact:true}).first().click();
  await p.waitForFunction(()=>window.arrive);
  await note('two').fill('สีจืดไป เห็นมือไม่ชัด');await note('three').fill('ตัวหนังสือเล็ก');
  await p.evaluate(()=>arrive());await p.waitForFunction(()=>opened.length);
  await p.evaluate(()=>version());
  await details('ปรับบท สไตล์ และรายละเอียดฉาก').click();
  assert.deepEqual([await note('one').inputValue(),await note('two').inputValue(),await note('three').inputValue()],['','สีจืดไป เห็นมือไม่ชัด','ตัวหนังสือเล็ก']);
  // They were not part of the request, so production waits for them.
  await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).click();
  await p.getByRole('alert').filter({hasText:'ฉาก 2, 3 มีข้อความที่ยังไม่ได้สั่งวาด'}).waitFor();
  assert.equal(await p.evaluate(()=>approvalCount),0);
 });
 await test('Lemo with disabled production gates shows the draft without allowing a paid submission',async p=>{
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';quote.lemo_approval=quote.classic_approval;quote.gates={enabled:false,blockers:['LEMO_ENABLED']};
   return creativeDraftView(document.getElementById('test-target'),fixture,async()=>{});
  });
  const confirm=p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true});
  assert.ok(await p.getByRole('alert').filter({hasText:'ยังไม่เปิดให้ผลิตด้วย Lemo'}).isVisible());
  assert.ok(await confirm.isDisabled());
  await confirm.evaluate(button=>button.click());
  assert.equal(await p.evaluate(()=>approvalCount),0);
 });
 await test('Legacy research draft opens without spending and resumes the same receipt exactly once per click',async p=>{
  await p.evaluate(()=>{
   window.resumeWrites=[];
   const d={...fixture,topic:'ทดสอบร่างเก่า',status:'failed',draft:null,storyboard:null,creative:null,legacy_resume:{turn:4,response_id:'resp_main4'},log:[],usage:{turns:3}};
   api=async(path,opts={})=>{
    if(!opts.method && path.endsWith('/drafts/'+d.id)) return d;
    if(path.endsWith('/resume') && opts.method==='POST'){
     resumeWrites.push({path,body:JSON.parse(opts.body)});
     await new Promise(resolve=>{window.answerResume=resolve;});
     if(resumeWrites.length===1)throw Error('ยืนยันจุดที่ร่างหยุดไม่ได้');
     d.status='queued';return {id:d.id,status:d.status};
    }
    throw Error('Unexpected path '+path);
   };
   openStudioDraft(d.id);
  });
  const drawer=p.getByRole('dialog'),btn=drawer.getByRole('button',{name:'ทำร่างเดิมต่อ',exact:true});
  await btn.waitFor();
  assert.match(await drawer.textContent(),/อาจใช้เครดิตเพิ่ม/);
  assert.deepEqual(await p.evaluate(()=>resumeWrites),[]);
  await btn.evaluate(el=>{el.click();el.click();});
  assert.ok(await btn.isDisabled());
  const expected={path:'/app/api/studio/drafts/classic-test/resume',body:{response_id:'resp_main4',confirm:true}};
  assert.deepEqual(await p.evaluate(()=>resumeWrites),[expected]);
  await p.evaluate(()=>answerResume());
  await drawer.getByRole('alert').filter({hasText:'ยืนยันจุดที่ร่างหยุดไม่ได้'}).waitFor();
  assert.ok(await btn.isEnabled());
  await btn.click();await p.evaluate(()=>answerResume());
  await btn.waitFor({state:'detached'});
  assert.equal(await drawer.getByRole('button',{name:'ลองใหม่'}).count(),0);
  assert.deepEqual(await p.evaluate(()=>resumeWrites),[expected,expected]);
 });
 const reviewBase='/app/api/studio/drafts/'+fixture.id;
 async function savedClassicDraft(page,{exists=true,needsNote=true,refuse='',stopped={error:'saved scene review required'}}={}){
  const requests=[];
  let ready=false,prepared=exists,refusal=refuse;
  const still='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a78cAAAAASUVORK5CYII=';
  await page.exposeFunction('classicReviewMock',async(path,opts={})=>{
   const method=opts.method||'GET',body=opts.body?JSON.parse(opts.body):undefined;
   requests.push({method,path,body});
   if(method==='GET'&&path===reviewBase)return ready?fixture:{...fixture,status:'failed',draft:null,scene_progress:{done:1,total:1},...stopped};
   if(path===reviewBase+'/classic-review'){
    if(method==='POST'){prepared=true;return {status:'pending'};}
    if(!prepared)return null;
    return {status:'done',review_id:'saved-review-1',needs_motion_review:needsNote,problems:[],scenes:[{seg:'one',narration:fixture.storyboard.script[0].text,images:[still],motion_strip:still,movement:'ปีน ไต่ขึ้น'}]};
   }
   if(method==='POST'&&path===reviewBase+'/classic-review/approve'){
    if(refusal){const reason=refusal;refusal='';throw Error(reason);}
    ready=true;return {id:fixture.id,status:'ready'};}
   if(method==='GET'&&path.endsWith('/estimate'))return quote;
   throw Error('Unexpected request '+method+' '+path);
  });
  const open=()=>page.evaluate(id=>{
   api=(path,opts)=>window.classicReviewMock(path,opts);
   (window.openStudioDraft||openDraft)(id);
  },fixture.id);
  await open();
  return {requests,open};
 }
 await test('Reopening a saved Classic review after page reload uses GET and approves only the reviewed revision',async p=>{
  const {requests,open}=await savedClassicDraft(p);
  const review=p.getByRole('region',{name:'ตรวจภาพที่บันทึกไว้'});
  await review.getByAltText('ฉาก one ภาพที่ 1').waitFor();
  await p.reload();
  await p.addScriptTag({content:code});
  await open();
  await review.getByAltText('ลำดับการเคลื่อนไหว one').waitFor();
  await review.getByText(fixture.storyboard.script[0].text,{exact:true}).waitFor();
  assert.deepEqual(requests.map(r=>[r.method,r.path]),Array(2).fill([['GET',reviewBase],['GET',reviewBase+'/classic-review']]).flat());
  const send=review.getByRole('button',{name:'ตรวจครบแล้ว · ส่งไปหน้าตรวจบท'}),note=review.getByRole('textbox',{name:'บันทึกเพิ่ม (ไม่บังคับ)'});
  const tick=review.getByRole('checkbox',{name:'ดูครบทุกฉากแล้ว ภาพและการเคลื่อนไหวตรงกับบทพูด'});
  assert.equal(await send.isDisabled(),true);
  await note.fill('มือยกขึ้นในช็อตเปิดตรงกับบทพูดถึงโต๊ะอาหาร');
  assert.equal(await send.isDisabled(),true,'a note does not replace the tick');
  await tick.check();assert.equal(await send.isEnabled(),true);
  await tick.uncheck();assert.equal(await send.isDisabled(),true);
  await tick.check();
  await send.evaluate(b=>{b.click();b.click();});
  await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();
  assert.deepEqual(requests.filter(r=>r.method!=='GET'),[{method:'POST',path:reviewBase+'/classic-review/approve',body:{review_id:'saved-review-1',reviewed:true,
   motion_review:'เจ้าของดูภาพและการเคลื่อนไหวครบทุกฉากแล้ว ตรงกับบทพูด · มือยกขึ้นในช็อตเปิดตรงกับบทพูดถึงโต๊ะอาหาร'}}]);
  assert.deepEqual(requests.slice(-2).map(r=>[r.method,r.path]),[['GET',reviewBase],['GET','/app/api/creative/'+fixture.id+'/estimate']]);
 });
 await test('A draft with every picture saved asks the owner to look, and only a real stop is shown as a failure',async p=>{
  const waits='ภาพครบแล้ว · รอคุณตรวจ';
  const saved={error:null,waits_for_review:true,problems:['MOTION REVIEW: instructions for the drawing brain'],
   log:[{at:'2026-12-28T05:09:00Z',msg:'รอคิว OpenAI · OpenAI รับคำขอแล้ว [resp_'+'0a'.repeat(28)+']'}]};
  const {requests}=await savedClassicDraft(p,{stopped:saved});
  const drawer=p.getByRole('dialog'),review=drawer.getByRole('region',{name:'ตรวจภาพที่บันทึกไว้'});
  const send=review.getByRole('button',{name:'ตรวจครบแล้ว · ส่งไปหน้าตรวจบท'});
  await send.waitFor();
  assert.equal(await drawer.locator('h2.d-title').innerText(),waits);
  await drawer.getByText('บทและภาพครบทุกฉากแล้ว AI ทำงานครบเพดานของร่างนี้ก่อนตรวจภาพเสร็จ คุณตรวจเองได้ข้างล่างนี้ โดยไม่เสียเครดิต AI เพิ่ม',{exact:true}).waitFor();
  assert.equal(await drawer.locator('.err').evaluateAll(all=>all.map(e=>e.textContent).join('')),'','nothing is shown as an error');
  assert.equal(await drawer.locator('.probl').count(),0,'instructions for a brain are not faults of the draft');
  for(const [width,height] of [[1200,900],[390,844]]){
   await p.setViewportSize({width,height});
   const tick=review.locator('.px-consent');await tick.scrollIntoViewIfNeeded();
   assert.equal(await p.evaluate(()=>[document.documentElement,...document.querySelectorAll('.drawer,.d-body')].every(e=>e.scrollWidth<=e.clientWidth)),true,'no sideways scrolling at '+width);
   for(const box of [tick,send]){const b=await box.boundingBox();assert.ok(b.x>=0&&b.x+b.width<=width,'inside the page at '+width);}
   await shot(p,'classic-waits-'+width+'.png');
  }
  await review.getByRole('checkbox').check();
  await send.click();
  await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();
  assert.deepEqual(requests.filter(r=>r.method!=='GET').map(r=>r.body),[{review_id:'saved-review-1',reviewed:true,motion_review:'เจ้าของดูภาพและการเคลื่อนไหวครบทุกฉากแล้ว ตรงกับบทพูด'}],'the tick alone is enough');
  const lists=()=>requests.filter(r=>r.path==='/app/api/studio/drafts').length;
  assert.equal(lists(),0);
  await drawer.getByRole('button',{name:'ปิด'}).click();
  for(let i=0;i<100&&!lists();i++)await p.waitForTimeout(20);
  assert.equal(lists(),1,'the list behind the window is read again');
  const list=await p.evaluate(saved=>{
   const drafts=[{...saved,id:'a',title:'รอเจ้าของ'},{id:'b',title:'หยุดจริง',error:'ครบงบโทเค็น'},{id:'c',title:'พร้อม',status:'ready'}].map(d=>({status:'failed',topic:'',created_at:'2026-12-28T04:50:16Z',creative:{engine:'classic'},...d}));
   const rows=draftList(drafts);
   return {chips:[...rows.querySelectorAll('.chip')].map(c=>[c.className,c.textContent]),count:drafts.filter(needsOwner).length};
  },saved);
  assert.deepEqual(list,{chips:[['chip go',waits],['chip bad','ไม่สำเร็จ'],['chip go','รอตรวจ']],count:2});
 });
 await test('A draft with every picture saved says why the AI stopped, and a refused approval can be sent again',async p=>{
  const spent='ถึงเพดานค่าใช้จ่ายของงานนี้แล้ว: ใช้และจองไว้ $4.10 (฿139) จากเพดาน $5.00 (฿170)',refuse='ร่างเปลี่ยนแล้ว กรุณาเปิดใหม่';
  const {requests}=await savedClassicDraft(p,{refuse,needsNote:false,stopped:{error:spent,waits_for_review:true}});
  const drawer=p.getByRole('dialog'),send=drawer.getByRole('button',{name:'ตรวจครบแล้ว · ส่งไปหน้าตรวจบท'});
  await drawer.getByText(spent,{exact:true}).waitFor();
  await drawer.getByText('บทและภาพครบทุกฉากแล้ว คุณตรวจเองได้ข้างล่างนี้ โดยไม่เสียเครดิต AI เพิ่ม',{exact:true}).waitFor();
  await shot(p,'classic-waits-reason.png');
  await send.click();
  await drawer.getByRole('alert').filter({hasText:refuse}).waitFor();
  assert.equal(await send.isEnabled(),true);
  await send.click();
  await p.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();
  const sent={review_id:'saved-review-1',reviewed:true,motion_review:''};
  assert.deepEqual(requests.filter(r=>r.method!=='GET').map(r=>r.body),[sent,sent],'without motion strips nothing is said about the motion');
 });
 await test('A Classic draft that stopped for another reason still shows the reason in red',async p=>{
  await savedClassicDraft(p,{stopped:{error:'ครบงบโทเค็นของร่างนี้แล้ว',waits_for_review:false,problems:['custom scene one: drawing is slow']}});
  const drawer=p.getByRole('dialog');
  await drawer.getByText('ครบงบโทเค็นของร่างนี้แล้ว').waitFor();
  assert.equal(await drawer.locator('h2.d-title').innerText(),'ไม่สำเร็จ');
  assert.equal(await drawer.locator('.probl').innerText(),'custom scene one: drawing is slow');
 });
 await test('Preparing saved Classic artwork starts one local preview and enables clean scenes for review',async p=>{
  const {requests}=await savedClassicDraft(p,{exists:false,needsNote:false});
  const review=p.getByRole('region',{name:'ตรวจภาพที่บันทึกไว้'});
  await review.getByRole('button',{name:'เปิดภาพเดิมเพื่อตรวจ'}).evaluate(b=>{b.click();b.click();});
  await review.getByText('กำลังเรนเดอร์ภาพตัวอย่างจากฉากที่บันทึกไว้').waitFor();
  const approve=review.getByRole('button',{name:'ตรวจครบแล้ว · ส่งไปหน้าตรวจบท'});
  await approve.waitFor();
  assert.ok(await approve.isEnabled());
  assert.equal(await review.getByRole('textbox').count(),0);
  assert.deepEqual(requests.map(r=>[r.method,r.path]),[['GET',reviewBase],['GET',reviewBase+'/classic-review'],['POST',reviewBase+'/classic-review'],['GET',reviewBase+'/classic-review']]);
  assert.deepEqual(requests[2].body,{retry:false});
  for(const width of [1200,390]){
   await p.setViewportSize({width,height:844});
   await review.getByText('การเคลื่อนไหว: ปีน ไต่ขึ้น',{exact:true}).scrollIntoViewIfNeeded();
   assert.ok(await review.evaluate(x=>x.scrollWidth<=x.clientWidth));
   await shot(p,'classic-review-'+width+'.png');
  }
 });
 await test('A scrolled Lemo research log returns to the production confirmation when the draft is ready',async p=>{
  await p.setViewportSize({width:390,height:600});
  await p.clock.install();
  await p.evaluate(()=>{
   fixture.creative.engine='lemo';quote.lemo_approval=quote.classic_approval;quote.gates={enabled:true};
   let reads=0;
   const previous=api;
   api=async(path,opts)=>{
    if(path.endsWith('/drafts/'+fixture.id)&&++reads===1){
     const log=Array.from({length:14},(_,i)=>({at:new Date().toISOString(),msg:'กำลังค้นข้อมูลรอบ '+i+' · '+('รายละเอียดการอ่านข้อมูล '.repeat(8))}));
     return {...fixture,status:'researching',log};
    }
    return path.endsWith('/drafts/'+fixture.id)?fixture:previous(path,opts);
   };
   window.openStudioDraft(fixture.id);
  });
  const drawer=p.getByRole('dialog');
  await drawer.getByRole('heading',{name:'กำลังค้นข้อมูล'}).waitFor();
  assert.ok(await drawer.evaluate(panel=>{panel.scrollTop=panel.scrollHeight;return panel.scrollTop;})>0);
  await p.clock.runFor(4100);
  await drawer.getByRole('button',{name:'ยืนยันผลิตคลิป',exact:true}).waitFor();
  assert.equal(await drawer.evaluate(panel=>panel.scrollTop),0);
  assert.equal(await p.evaluate(()=>approvalCount),0);
 });
 console.log(JSON.stringify({passed:results.length,tests:results,realBrowser:true,mockedProviders:true}));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
