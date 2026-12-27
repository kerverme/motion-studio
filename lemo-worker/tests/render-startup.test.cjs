// Only hand-authored scene fixtures run in this browser.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright-core');

const root = path.resolve(__dirname, '../..');
let template = readFileSync(path.join(root,'lemo-worker/lemo_worker/typography.js'),'utf8');
for (const weight of [700,800]) {
  const font = readFileSync(path.join(root,`worker/fonts/Kanit-${weight}.ttf`)).toString('base64');
  template = template.replace(`__KANIT_${weight}__`,font);
}
const runtimeFor = version => template.replace('__TEXT_VERSION__',version);
const runtime = runtimeFor('all-text-kanit-v3');

test('classic function and const bindings and module callbacks wait for both fonts and a registered scene', async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || '/usr/bin/chromium'});
  try {
    for (const variant of ['classic-function','classic-const','module','missing']) {
      const page = await browser.newPage({viewport:{width:1080,height:1920}});
      const errors = [];
      page.on('pageerror',error => errors.push(error.message));
      await page.addInitScript(() => {
        const load = FontFace.prototype.load;
        const gate = new Promise(resolve => { window.releaseFixtureFonts = resolve; });
        FontFace.prototype.load = function() {
          return Promise.all([load.call(this),gate]).then(([face])=>face);
        };
      });
      const html = `<!doctype html><html><head><script>${runtime}</script></head><body>
        <canvas id="film" width="1080" height="1920"></canvas><script${variant === 'module' ? ' type="module"' : ''}>
        const {MotionText} = window;
        const screen = document.querySelector('#film').getContext('2d');
        ${variant === 'classic-function' ? 'function render(t)' : 'const drawFrame = t =>'} {
          MotionText.drawRole(screen,'ฉากเปิด',540,420,{role:'headline'});
          document.body.dataset.frame = String(t);
        };
        ${variant === 'classic-const' ? 'const render = drawFrame;' : ''}
        ${variant === 'module' ? 'window.render = drawFrame;' : ''}
        window.READY = ${variant === 'missing' || variant === 'module'};
        document.body.dataset.initial = String(window.READY);
        ${variant === 'missing' ? '' : `MotionText.ready.then(() => {
          window.render = ${variant === 'module' ? 'drawFrame' : 'render'};
          window.render(0);
          window.READY = true;
        });`}
        </script></body></html>`;
      await page.route('**/*',route => route.request().url()==='http://fixture.test/film'
        ? route.fulfill({contentType:'text/html',body:html}) : route.abort());
      await page.goto('http://fixture.test/film');
      assert.equal(await page.evaluate(() => window.READY),false);
      await page.evaluate(() => window.releaseFixtureFonts());
      await page.evaluate(() => window.MotionText.ready);
      assert.deepEqual(errors,[]);
      assert.equal(await page.locator('body').getAttribute('data-initial'),'false');
      if (variant==='missing') {
        assert.equal(await page.evaluate(() => window.READY),false);
        await page.close();
        continue;
      }
      assert.equal(await page.evaluate(() => window.READY && typeof window.render === 'function'),true);
      await page.evaluate(() => window.render(2));
      assert.equal(await page.locator('body').getAttribute('data-frame'),'2');
      assert.equal(await page.evaluate(() => document.fonts.check('800 113px "Motion Kanit"')),true);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('a proof shows the requested moments whether the scene assigns window.render or declares function render', async () => {
  const times = [0,4.9,12.5];
  const proof = readFileSync(path.join(root,'lemo-worker/lemo_worker/proof.js'),'utf8').replace('__PROOF_TIMES__',JSON.stringify(times));
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || '/usr/bin/chromium'});
  try {
    for (const [name,script] of Object.entries({
      'module assignment':'<script type="module">window.render = t => { window.shown = t; };</script>',
      'assignment after the fonts':'<script>MotionText.ready.then(() => { window.render = t => { window.shown = t; }; });</script>',
      'function declaration':'<script>function render(t) { window.shown = t; }</script>',
      'declaration assigned again later':'<script>function render(t) { window.shown = t; } MotionText.ready.then(() => { window.render = render; });</script>',
      'a throwing scene':'<script>window.render = t => { throw new Error("broken at "+t); };</script>',
    })) {
      const page = await browser.newPage({viewport:{width:1080,height:1920}});
      const errors = [];
      page.on('pageerror',error => errors.push(error.message));
      const html = `<!doctype html><html><head><script>${runtime}</script><script>${proof}</script></head><body><canvas></canvas>${script}
        <script>window.READY = true;</script></body></html>`;
      await page.route('**/*',route => route.request().url()==='http://fixture.test/film'
        ? route.fulfill({contentType:'text/html',body:html}) : route.abort());
      await page.goto('http://fixture.test/film');
      // The same start condition and frame clock as sandbox/render.mjs.
      await page.waitForFunction(() => window.READY === true && typeof window.render === 'function');
      const frame = t => page.evaluate(time => { window.render(time); return window.shown; },t);
      if (name === 'a throwing scene') {
        await assert.rejects(frame(1/30),/broken at 4\.9/);
        await page.close();
        continue;
      }
      const shown = [];
      for (let i=0;i<times.length;i++) shown.push(await frame(i/30));
      assert.deepEqual(shown,times,name);
      assert.equal(await frame(10),12.5,'later frames stay on the last moment');
      assert.deepEqual(errors,[],name);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

// A blank scene. `placed` holds each line that the runtime painted since the last call of `draw`.
async function textPage(browser, version) {
  const page = await browser.newPage({viewport:{width:1080,height:1920}});
  await page.addInitScript(() => {
    const fill = CanvasRenderingContext2D.prototype.fillText;
    window.placed = [];
    CanvasRenderingContext2D.prototype.fillText = function(text,...rest) {
      window.placed.push({text,size:Number(this.font.match(/([\d.]+)px/)[1])});
      return fill.call(this,text,...rest);
    };
  });
  const html = `<!doctype html><html><head><script>${runtimeFor(version)}</script></head><body style="margin:0">
    <canvas width="1080" height="1920" style="display:block"></canvas></body></html>`;
  await page.route('**/*',route => route.request().url()==='http://fixture.test/film'
    ? route.fulfill({contentType:'text/html',body:html}) : route.abort());
  await page.goto('http://fixture.test/film');
  await page.evaluate(() => window.MotionText.ready);
  const draw = (text,options) => page.evaluate(([text,options]) => {
    window.placed.length = 0;
    window.MotionText.drawRole(document.querySelector('canvas').getContext('2d'),text,540,800,options);
    return window.placed.map(line => ({...line}));
  },[text,options]);
  return {page,draw};
}

test('a label a few pixels wider than its box stays on one line, and saved clips keep their layout', async () => {
  // Hinted letters have whole widths, so they do not shrink evenly with the font size. Only the headless shell reads the flag.
  for (const hinting of ['none','full']) {
    const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || '/usr/bin/chromium',args:[`--font-render-hinting=${hinting}`]});
    try {
      const now = await textPage(browser,'all-text-kanit-v3'), before = await textPage(browser,'all-text-kanit-v2');
      // Text and role of three labels that broke in two inside a published clip. The first one is 312.3 pixels wide without
      // hinting and 311 with it. Its box had 312.
      for (const [text,role,maxWidth,floor] of [['สมุดของแว่น','label',304,57],['ชื่อเล่น','label',150,57],['ยังไม่พบยอด','body',396,76]]) {
        const lines = await now.draw(text,{role,maxWidth});
        assert.deepEqual(lines.map(line => line.text),[text],hinting);
        assert.ok(lines[0].size < floor && lines[0].size >= floor*.88,`${text}: ${lines[0].size}px, hinting ${hinting}`);
        const broken = await before.draw(text,{role,maxWidth});
        assert.equal(broken.length,2,text);
        assert.ok(broken.every(line => line.size === floor));
      }
      // Far too long for one line: readable size matters more, so it still wraps at the role's own size.
      const long = await now.draw('ยังไม่พบยอดรวมของทั้งประเทศ',{role:'label',maxWidth:396});
      assert.ok(long.length > 1);
      assert.ok(long.every(line => line.size === 57));
      // A box with room to spare changes nothing.
      assert.deepEqual(await now.draw('สมุดของแว่น',{role:'label',maxWidth:600}),await before.draw('สมุดของแว่น',{role:'label',maxWidth:600}));
    } finally {
      await browser.close();
    }
  }
});

test('longer text breaks at the spaces of its author, not inside a foreign name', async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || '/usr/bin/chromium'});
  try {
    const now = await textPage(browser,'all-text-kanit-v3'), before = await textPage(browser,'all-text-kanit-v2');
    // Each name fits a line of this width, two of them do not.
    const names = 'หาดเดย์โทนา บีชชอร์ส แอลลิเกเตอร์พอยต์', options = {role:'label',maxWidth:500};
    assert.deepEqual((await now.draw(names,options)).map(line => line.text),names.split(' '));
    assert.notDeepEqual((await before.draw(names,options)).map(line => line.text),names.split(' '),'the word list cuts a name');
    // A name that is wider than the whole box can only be cut. Nothing may be lost or repeated.
    const cut = (await now.draw('แอลลิเกเตอร์พอยต์',{role:'label',maxWidth:180})).map(line => line.text);
    assert.ok(cut.length > 1);
    assert.equal(cut.join(''),'แอลลิเกเตอร์พอยต์');
  } finally {
    await browser.close();
  }
});

test('measureRole gives a box that encloses the drawn text under any camera scale', async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || '/usr/bin/chromium'});
  try {
    const {page} = await textPage(browser,'all-text-kanit-v3');
    for (const [text,options,zoom] of [
      ['สมุดของแว่น',{role:'label',maxWidth:312},1],
      ['ที่นี่ปู่ย่ากู้ยืม',{role:'body',size:90,maxWidth:900},1],
      ['กี่คนชื่อแว่น\nทั้งประเทศ',{role:'headline',maxWidth:900},1],
      ['สมุดของแว่น',{role:'label',size:40,maxWidth:240},1.5],
      ['สมุดของแว่น',{role:'label',maxWidth:700,align:'left'},.8],
    ]) {
      const {box,ink} = await page.evaluate(([text,options,zoom]) => {
        const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d',{willReadFrequently:true});
        ctx.setTransform(1,0,0,1,0,0); ctx.clearRect(0,0,1080,1920);
        ctx.setTransform(zoom,0,0,zoom,540,800);
        const box = window.MotionText.measureRole(ctx,text,options);
        window.MotionText.drawRole(ctx,text,0,0,{...options,color:'#102030'});
        const {data} = ctx.getImageData(0,0,1080,1920);
        const ink = {left:1e9,right:-1e9,top:1e9,bottom:-1e9};
        for (let i=0;i<data.length;i+=4) if (data[i+3]>128 && data[i]<90) {
          const x=(i/4)%1080, y=Math.floor(i/4/1080);
          ink.left=Math.min(ink.left,x); ink.right=Math.max(ink.right,x+1); ink.top=Math.min(ink.top,y); ink.bottom=Math.max(ink.bottom,y+1);
        }
        return {box,ink};
      },[text,options,zoom]);
      const left = 540-(options.align==='left' ? 0 : box.width*zoom/2), name = `${text} ×${zoom} ${JSON.stringify({box,ink})}`;
      assert.ok(ink.left >= left-4 && ink.right <= left+box.width*zoom+4,name);
      assert.ok(ink.top >= 800-box.height*zoom/2-2 && ink.bottom <= 800+box.height*zoom/2+2,name);
      // The box is not simply generous: the text fills its width.
      assert.ok(ink.right-ink.left >= box.width*zoom-6,name);
      assert.equal(box.lines,text.split('\n').length,name);
    }
  } finally {
    await browser.close();
  }
});
