"""Isolated clock comparison for our fixed Lemo probe. No Studio HTML or job inputs."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

import sweep
from lemo_worker import typography

CLOCK = r"""
'use strict';
const crypto = require('node:crypto'), fs = require('node:fs');
const {performance} = require('node:perf_hooks');
const {chromium} = require('playwright-core');
const input = fs.readFileSync(0, 'utf8');
const runtime = fs.readFileSync('vendor/runtime.js');
const lock = require('./runtime.lock.json');
if (crypto.createHash('sha256').update(runtime).digest('hex') !== lock.sha256)
  throw Error('HyperFrames player checksum mismatch');
const origin = 'https://motion.invalid/fixture';
const headers = {'content-type':'text/html; charset=UTF-8',
  'content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'"};
const order = [...Array(30).keys(), 15, 4, 0];
(async () => {
  const browser = await chromium.launch({
    executablePath:'/usr/bin/chromium', headless:true, timeout:20000,
    chromiumSandbox:process.env.HF_TRUSTED_LOCAL_TEST !== 'true',
    args:['--disable-background-networking','--disable-extensions','--disable-gpu','--disable-sync',
          '--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND']});
  const reference = [], runs = [];
  try {
    for (const native of [false,true, true,false, false,true]) {
      const started = performance.now();
      const page = await browser.newPage({viewport:{width:1080,height:1920}, serviceWorkers:'block',
                                          acceptDownloads:false, deviceScaleFactor:1});
      const errors = [];
      page.on('pageerror', e=>errors.push(e.message));
      await page.route('**/*', r=>{
        if (r.request().url()===origin) return r.fulfill({status:200,headers,body:input});
        errors.push('unexpected network request');
        return r.abort();
      });
      await page.goto(origin,{timeout:15000});
      await page.waitForFunction(()=>window.READY===true && typeof window.render==='function',null,{timeout:15000});
      if (native) {
        await page.addScriptTag({content:runtime.toString('utf8')});
        await page.waitForFunction(()=>window.__playerReady && typeof window.__player?.renderSeek==='function',
                                   null,{timeout:10000});
      }
      const capture = performance.now();
      let error = 0, forward;
      const replay = [];
      for (const [slot,frame] of order.entries()) {
        const observed = await page.evaluate(async ({frame,native,reverse})=>{
          let observed = frame;
          if (native) {
            await window.__player.renderSeek(frame/30,{exact:true});
            observed = parseFloat(getComputedStyle(document.querySelector('#meter')).left);
          }
          // Resolve from the player's CSS clock, even when seeking backwards.
          const canvas = document.querySelector('#film').getContext('2d');
          const hash = async ()=>{
            const rgba = canvas.getImageData(0,0,1080,1920).data;
            const bytes = await crypto.subtle.digest('SHA-256',rgba);
            return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
          };
          const tick = Math.round(observed);
          window.render(tick/30);
          const raw = await hash();
          if (!reverse) return {observed,raw,digest:raw};
          // Backward seeks can inherit state, e.g. the host changes lineCap.
          // Reconstruct the fixed fixture from its initial Canvas state.
          canvas.reset();
          for (let i=0; i<=tick; i++) window.render(i/30);
          return {observed,raw,digest:await hash()};
        },{frame,native,reverse:slot>=30});
        if (slot===29) forward = performance.now();
        if (slot>=30 && reference[frame] !== observed.raw) replay.push({frame,raw_sha256:observed.raw});
        error = Math.max(error, Math.abs(frame-observed.observed));
        if (!Number.isFinite(error) || error > .01 || errors.length)
          throw Error('Clock failure at '+frame+' '+JSON.stringify({error,errors}));
        if (!reference[frame]) reference[frame] = observed.digest;
        if (reference[frame] !== observed.digest) throw Error('Canvas changed at frame '+frame+' run '+runs.length+' index '+slot);
      }
      runs.push({mode:native?'hyperframes-clock':'legacy-clock',startup_ms:Math.round(capture-started),
                 draw_hash_ms:Math.round(forward-capture),max_error_frames:error,
                 backward_ms:Math.round(performance.now()-forward),raw_backward_mismatch:replay});
      await page.close();
    }
    if (new Set(reference).size !== 30) throw Error('Unexpected repeated frames');
    console.log(JSON.stringify({version:lock.version, runtime:lock.sha256, order, runs, rgba_sha256:reference}));
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
"""


def study():
    """Only a repository-generated test clip can be passed to this local laboratory."""
    root = Path(__file__).resolve().parents[2]
    shot = sweep.shot('teardown', 1.0)
    doc = typography.prepare_source(shot, typography.VERSION)
    composition = """<style>
    #meter{position:absolute;top:0;left:0;height:0;width:0;animation:advance 1s linear both}
    @keyframes advance{from{left:0px}to{left:30px}}
    </style><main data-composition-id="lemo-test" data-start="0" data-duration="1"
                  data-width="1080" data-height="1920" data-no-timeline><div id="meter"></div>"""
    doc = doc.replace('<body>', '<body>'+composition).replace('</canvas>', '</canvas></main>')
    with TemporaryDirectory() as tmp:
        env = {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'HOME': tmp, 'TMPDIR': tmp,
               'HF_TRUSTED_LOCAL_TEST': os.environ.get('HF_TRUSTED_LOCAL_TEST', 'false')}
        data = subprocess.check_output([shutil.which('node'), '-e', CLOCK], input=doc.encode(),
                                       cwd=root/'worker/hyperframes', env=env, timeout=240)
    return json.loads(data)


if __name__ == '__main__':
    json.dump(study(), sys.stdout, indent=2)
    print()
