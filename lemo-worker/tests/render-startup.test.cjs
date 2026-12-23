// Only hand-authored scene fixtures run in this browser.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright-core');

const root = path.resolve(__dirname, '../..');
let runtime = readFileSync(path.join(root,'lemo-worker/lemo_worker/typography.js'),'utf8')
  .replace('__TEXT_VERSION__','all-text-kanit-v2');
for (const weight of [700,800]) {
  const font = readFileSync(path.join(root,`worker/fonts/Kanit-${weight}.ttf`)).toString('base64');
  runtime = runtime.replace(`__KANIT_${weight}__`,font);
}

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
