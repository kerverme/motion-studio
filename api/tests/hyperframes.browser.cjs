// Real Studio DOM, mocked same-origin API. No worker, provider or public network.
const {chromium,webkit,devices}=require('playwright-core');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
require('tsx/cjs');
const {styles,cameras,transitions,effects}=require('../src/parallax-board.ts');
const {sampleRow}=require('./parallax-sample.ts');
const {estimateCreative}=require('../src/creative.ts');
const {quoteCosts}=require('../src/clip-costs.ts');
const origin='https://studio.test',folder=process.env.HF_UI_OUTPUT||'/tmp/hf-ui';
const read=f=>fs.readFileSync(path.resolve(__dirname,'../src',f),'utf8');
const model='gpt-6.3-astra',levels={[model]:['low','medium','high','xhigh','max']};
const sample=sampleRow(),id='00000000-0000-4000-8000-000000000123';
const status={llm:true,web_search:true,provider:'openai',model,models:[{id:model,label:'Astra',drawing_default:'xhigh',drawing_levels:levels[model]}],
  reasoning:'medium',reasoning_levels:['low','medium','high'],daily_limit:20,drafts_today:0,max_credits:4500,parallax:true};
process.env.HF_CLASSIC_ENABLED='true';
process.env.HF_ESTIMATES_JSON=JSON.stringify({classic:{source:'ตัวอย่างทดสอบ',version:'0.10.45',checked_at:'2025-01-01',valid_until:'2099-01-01',usd_per_shot:.002}});
async function run(browser,mobile){
  const page=await browser.newPage(mobile?devices['iPhone 13']:{viewport:{width:1440,height:1000}});
  const name=mobile?'iphone':'desktop',posts=[],errors=[];
  let enabled=false,draft;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url()),p=url.pathname;
    if(url.origin!==origin)return route.abort();
    const file={'/app':'ui.html','/app/parallax.js':'parallax-ui.js','/app/ugc.js':'ugc-ui.js',
      '/app/text-video.js':'text-video-ui.js','/app/social-captions.js':'social-caption-ui.js','/app/trend-search.js':'trend-search-ui.js'}[p];
    if(file)return route.fulfill({contentType:file.endsWith('.html')?'text/html':'application/javascript',body:read(file)});
    const respond=json=>route.fulfill({json});
    const post=request.method()==='POST';
    if(post)posts.push(p);
    if(p.endsWith('/me'))return respond({ui_enabled:true,authed:true});
    if(p.endsWith('/studio/status'))return respond({...status,creative:{enabled:true,styles:[],hyperframes:{
      version:'0.10.45',classic:enabled,parallax:enabled,lemo:false}}});
    if(p.endsWith('/creative/scene-models'))return respond({openai:{status:'ready',levels,writing:{status:'ready',levels}}});
    if(p==='/app/api/parallax')return respond({enabled:true,production:true,styles,cameras,transitions,effects,fps60:true});
    if(p.endsWith('/studio/drafts')){
      if(!post)return respond({drafts:draft?[draft]:[]});
      const data=request.postDataJSON();
      draft={...sample,parallax:false,id,topic:data.topic,status:'ready',story_mode:'general',
        creative:{engine:'classic',selection:sample.creative.selection,settings:{...data.creative,max_usd:10}}};
      return respond({id});
    }
    if(p.endsWith('/studio/drafts/'+id))return respond(draft);
    if(p.endsWith('/estimate')){
      const quote=estimateCreative(draft,{script:draft.storyboard.script,sfx:[]});
      return respond({...quote,costs:quoteCosts(draft,quote)});
    }
    if(p.endsWith('/legacy')){delete draft.creative.settings.hf_mode;return respond({ok:true});}
    if(p.endsWith('/episodes'))return respond({episodes:[],counts:{ready:0,used:0,working:0}});
    return respond({styles:[],characters:[],jobs:[],drafts:[],candidates:[]});
  });
  const engine=page.getByLabel('Rendering engine'),advanced=page.getByText('ขั้นสูง · ตัวเรนเดอร์',{exact:true});
  const select=page.getByLabel('ตัวเรนเดอร์',{exact:true});
  try{
    await page.goto(origin+'/app');await engine.waitFor();assert.ok(!await advanced.isVisible());
    enabled=true;await page.reload();await advanced.click();
    assert.equal(await select.inputValue(),'legacy');
    assert.deepEqual(await select.locator('option').evaluateAll(nodes=>nodes.map(n=>n.value)),['legacy','hybrid']);
    await select.selectOption('hybrid');await engine.selectOption('lemo');assert.ok(!await select.isVisible());
    await engine.selectOption('parallax_25d');await page.getByLabel('จำนวนเลเยอร์ต่อฉาก',{exact:true}).waitFor();
    assert.equal(await select.inputValue(),'legacy');await select.selectOption('hybrid');
    await engine.selectOption('classic');assert.equal(await select.inputValue(),'legacy');
    await select.selectOption('hybrid');assert.deepEqual(posts,[]);
    await page.getByLabel('หัวข้อเรื่อง',{exact:true}).fill(sample.topic);
    await select.evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    await page.screenshot({path:path.join(folder,name+'-create.png')});
    await page.getByRole('button',{name:'เริ่มค้นและเขียน',exact:true}).click();
    const view=page.getByLabel('รายละเอียด Hybrid',{exact:true});
    await view.waitFor({timeout:15000});
    assert.equal(draft.creative.settings.hf_mode,'hybrid');
    assert.match(await view.innerText(),/HyperFrames 0\.10\.45/);
    assert.match(await view.innerText(),/0\.068 บาท/);
    assert.ok(await view.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
    await page.locator('.toast').first().waitFor({state:'hidden'});
    await view.evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    await page.screenshot({path:path.join(folder,name+'-quote.png')});
    await view.getByRole('button',{name:'ใช้ Legacy และขอราคาใหม่'}).click();
    await view.waitFor({state:'hidden'});
    assert.deepEqual(posts,['/app/api/studio/drafts','/app/api/creative/'+id+'/legacy']);
    assert.deepEqual(errors,[]);
    console.log(name,'PASS flags, reset, 3 engines, draft, price, rollback. No approval, render or provider request.');
  }catch(e){
    console.error(errors,(await page.locator('body').innerText()).slice(-650));throw e;
  }finally{await page.close();}
}
(async()=>{
  fs.mkdirSync(folder,{recursive:true});
  const phone=process.env.HF_WEBKIT==='1';
  const browser=phone?await webkit.launch():await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/chromium'});
  try{if(!phone)await run(browser,false);await run(browser,true);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
