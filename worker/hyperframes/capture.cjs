'use strict';
// No scene HTML, asset, URL, font, or text is accepted. Only this fixed vocabulary.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');
const lock = require('./runtime.lock.json');
const runtime = fs.readFileSync(path.join(__dirname, 'vendor/runtime.js'));
if (crypto.createHash('sha256').update(runtime).digest('hex') !== lock.sha256)
  throw Error('HyperFrames runtime checksum mismatch');
const n = 45;
const width = 540, height = 960;
const css = `
html,body,main { background:transparent!important; margin:0; overflow:hidden; width:540px; height:960px }
main,div,i { position:absolute; }
#clock { animation:clock 1.5s linear both; pointer-events:none; }
@keyframes clock { from{left:0} to{left:450px} }
#ink { inset:0; animation:presence 1.5s linear both }
@keyframes presence { 0%,100%{opacity:0} 20%,69%{opacity:1} }
/* A short subject cue, framing the title-safe area without shading a face. */
.focus { inset:161px 24px 292px; animation:frame 1.5s cubic-bezier(.2,.7,.3,1) both; }
@keyframes frame { 0%{transform:scale(.84)} 37%{transform:scale(1)} 100%{transform:scale(1.02)} }
.focus i { width:31px;height:31px;border:4px solid #ffdd92;border-width:4px 0 0 4px;
  border-radius:12px 0 0; filter:drop-shadow(0 1px 3px #0009) }
.focus i:nth-child(2) {right:0;transform:rotate(90deg)}
.focus i:nth-child(3) {bottom:0;right:0;transform:rotate(180deg)}
.focus i:nth-child(4) {bottom:0;transform:rotate(-90deg)}
/* Guide the eye down a data slide. No invented trend, value or scale. */
.data {top:155px;left:16px;height:473px;width:4px;border-radius:6px;
  background:linear-gradient(#75ffe600,#75ffe6,#ffecb3);transform-origin:top;
  animation:trace 1.5s cubic-bezier(.22,.64,.34,1) both;filter:drop-shadow(0 1px 2px #173448aa)}
.data i {left:-4px;bottom:-4px;width:12px;height:12px;border-radius:50%;background:#fff1bf;box-shadow:0 0 18px 3px #ffe28bdd}
@keyframes trace {0%{transform:scaleY(.01)} 70%,100%{transform:scaleY(1)}}
.cinematic {inset:0;background:radial-gradient(ellipse at 8% 0%,#ffe6a73d,transparent 55%);
  mask-image:linear-gradient(black 40%,transparent 74%);overflow:hidden}
.cinematic .shaft {position:absolute;inset:-300px;
  background:linear-gradient(118deg,transparent 32%,#ffda9821 39%,transparent 41%,#ffdfae26 44%,transparent 53%);
  animation:shaft 1.5s ease-out both}
@keyframes shaft {from{transform:translateX(-240px)} to{transform:translateX(90px)}}
.cinematic i {border-radius:50%;background:#fff5cbba;box-shadow:0 0 6px 2px #ffd69b70;
  animation:drift 1.5s ease-out both}
@keyframes drift {to{transform:translate(var(--x),var(--y))}}
`;
const layers = {
  focus: '<i></i>'.repeat(4), data: '<i></i>',
  cinematic: '<div class="shaft"></div>'+Array.from({length:36}, (_,i)=>{
    const size=1+i%4;
    return `<i style="top:${(i*83)%720}px;left:${(i*211)%530}px;width:${size}px;height:${size}px;--x:${24+i%7*9}px;--y:-${32+i%11*9}px"></i>`;
  }).join('')
};
async function capture(effect) {
  if (!Object.hasOwn(layers,effect)) throw Error('Unsupported effect');
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,
    chromiumSandbox:process.env.HF_TRUSTED_LOCAL_TEST !== 'true',timeout:15000,
    args:['--num-raster-threads=1','--disable-threaded-animation','--run-all-compositor-stages-before-draw',
      '--disable-background-networking','--disable-extensions','--disable-gpu','--disable-sync',
      '--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    const page = await browser.newPage({viewport:{width,height},deviceScaleFactor:1,serviceWorkers:'block'});
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>{errors.push('Unexpected network request');return r.abort()});
    await page.setContent(`<!doctype html><html><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
      <style>${css}</style></head><body>
      <main data-composition-id="motion" data-start="0" data-duration="1.5" data-width="540" data-height="960" data-no-timeline>
      <div id="clock"></div><div id="ink"><div class="${effect}">${layers[effect]}</div></div></main>
      </body></html>`);
    await page.addScriptTag({content:runtime.toString('utf8')});
    await page.waitForFunction(()=>window.__playerReady && typeof window.__player?.renderSeek==='function',null,{timeout:5000});
    for(let i=0;i<n;i++){
      const x = await page.evaluate(async t=>{
        await window.__player.renderSeek(t,{exact:true});
        // Exact positioning must complete before the compositor captures the frame.
        for (const a of document.getAnimations()) {
          if (a.playState !== 'paused' || !Number.isFinite(a.currentTime) || Math.abs(a.currentTime-t*1000) > 0.25)
            throw new Error('Unsynchronized animation '+a.animationName+' '+a.playState+' at '+t+' observed '+a.currentTime);
        }
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        return parseFloat(getComputedStyle(document.querySelector('#clock')).left);
      }, i/30);
      if (errors.length || !Number.isFinite(x) || Math.abs(x-i*10)>0.25)
        throw Error('HyperFrames seek failed at '+i+' x='+x+' '+errors.join(', '));
      const png=await page.screenshot({omitBackground:true,timeout:5000});
      if (!process.stdout.write(png)) await new Promise(done=>process.stdout.once('drain',done));
    }
  } finally { await browser.close() }
}
capture(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1});
