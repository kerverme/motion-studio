// Run with Playwright installed. Set CHROMIUM_PATH to use a system browser.
// The actual Studio page is served locally with fixture status responses.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {chromium} = process.env.CHROMIUM_PATH ? require('playwright-core') : require('playwright');

async function check(browser, viewport) {
  const context=await browser.newContext({viewport,locale:'th-TH',timezoneId:'Asia/Bangkok'});
  try {
    const page=await context.newPage();
    const start=Date.now()-31*60_000-5_000;
    const notice='รอนานผิดปกติ · กำลังตรวจงานเดิม';
    const draft={id:'30000000-0000-0000-0000-000000000001',topic:'เงาที่หายไปในน้ำ',status:'writing',
      model:'gpt-6.2-sol',log:[],created_at:new Date(start-10_000).toISOString(),scene_progress:{done:2,total:6},
      planning:{phase:'slow',label:'รอคิว OpenAI',notice,provider_status:'queued',started_at:start,checked_at:Date.now()}};
    // Two more drafts that stopped: one with every picture saved waits for the owner, the other one failed.
    const stops=[true,false].map((waits_for_review,i)=>({...draft,id:'30000000-0000-0000-0000-00000000000'+(i+2),topic:waits_for_review?'ภาพครบ':'หยุดจริง',status:'failed',planning:null,waits_for_review}));
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url()),path=url.pathname;
      if(url.origin!=='http://studio.test')return route.abort();
      assert.equal(route.request().method(),'GET');
      const files={'/app':'ui.html','/app/text-video.js':'text-video-ui.js','/app/ugc.js':'ugc-ui.js','/app/trend-search.js':'trend-search-ui.js','/app/social-captions.js':'social-caption-ui.js'};
      if(files[path])return route.fulfill({body:readFileSync(join(__dirname,'../src',files[path])),contentType:path==='/app'?'text/html; charset=utf-8':'text/javascript; charset=utf-8'});
      const responses={
        '/app/api/me':{ui_enabled:true,authed:true},
        '/app/api/episodes':{episodes:[],counts:{}},
        '/app/api/working':{jobs:[],drafts:[draft],now:new Date().toISOString()},
        '/app/api/studio/status':{llm:true,web_search:true,models:[],reasoning_levels:[],formats:{},daily_limit:20,drafts_today:0},
        '/app/api/studio/trends/current':{current:null,last_result:null},'/app/api/studio/characters':{characters:[]},'/app/api/studio/drafts':{drafts:[draft,...stops]},
        ['/app/api/studio/drafts/'+draft.id]:draft,
      };
      if(Object.hasOwn(responses,path))return route.fulfill({json:responses[path]});
      return route.fulfill({status:404,json:{error:'unhandled test route'}});
    });
    await page.addInitScript(()=>{if(!localStorage.getItem('ms.view'))localStorage.setItem('ms.view','working');});
    await page.goto('http://studio.test/app');
    const card=page.locator('#live .job');
    await card.getByText('รอคิว OpenAI',{exact:true}).waitFor();
    const clock=card.locator('.clock');
    await clock.getByText(/รอมา 31 นาที.*วาดแล้ว 2\/6 ฉาก/).waitFor();
    assert.ok((await clock.textContent()).includes(notice));
    const before=await clock.textContent();
    await page.waitForFunction(text=>document.querySelector('#live .job .clock').textContent!==text,before);
    draft.planning.label='กำลังประมวลผล';
    draft.planning.provider_status='in_progress';
    draft.planning.checked_at=Date.now();
    await card.getByText('กำลังประมวลผล',{exact:true}).waitFor();
    await page.reload();
    await card.getByText('กำลังประมวลผล',{exact:true}).waitFor();
    await clock.getByText(/รอมา 31 นาที.*วาดแล้ว 2\/6 ฉาก/).waitFor();

    await page.evaluate(()=>localStorage.setItem('ms.view','create'));
    await page.reload();
    const button=page.getByRole('button',{name:new RegExp('^'+draft.topic)});
    await button.getByText('กำลังประมวลผล',{exact:true}).waitFor();
    await button.getByText(/รอมา 31 นาที.*วาดแล้ว 2\/6 ฉาก/).waitFor();
    const count=page.locator('.nav [aria-current="page"] .n');
    assert.equal(await count.textContent(),'1','the draft that waits for the owner is counted, the failed one is not');
    stops[1].waits_for_review=true;
    await count.getByText('2',{exact:true}).waitFor({state:'attached'});
    await button.click();
    const panel=page.locator('.drawer');
    await panel.getByRole('heading',{name:'กำลังประมวลผล',exact:true}).waitFor();
    await panel.getByText(/รอมา 31 นาที.*วาดแล้ว 2\/6 ฉาก/).waitFor();
    if(process.env.PLANNER_SCREENSHOT_DIR){
      await page.screenshot({path:join(process.env.PLANNER_SCREENSHOT_DIR,'planner-'+viewport.width+'.png')});
    }
    assert.deepEqual(errors,[]);
    console.log('PASS '+viewport.width+'px: live status transition, ticking elapsed time, refresh, recent drafts and detail');
  } finally {
    await context.close();
  }
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try { for(const width of [1280,390])await check(browser,{width,height:850}); }
  finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
