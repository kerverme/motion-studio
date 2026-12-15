"""Private lab only. Exercise the pinned HF player with the original fixture planes.

No job/asset paths, HTML, CSS or other inputs are accepted from Studio. Chromium
receives re-encoded synthetic PNGs and numeric matrices in a disposable profile.
The worker image needs neither Playwright nor this experiment at runtime.
"""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
from unittest.mock import patch

import cv2 as cv
import numpy as np

from lemo_worker.parallax import renderer


_CAPTURE = r"""
'use strict';
const fs = require('node:fs'), crypto = require('node:crypto');
const {chromium} = require('playwright-core');
const runtime = fs.readFileSync('vendor/runtime.js');
if (crypto.createHash('sha256').update(runtime).digest('hex') !== require('./runtime.lock.json').sha256)
  throw Error('Runtime digest mismatch');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
(async () => {
  const browser = await chromium.launch({
    executablePath:'/usr/bin/chromium', headless:true, timeout:15000,
    chromiumSandbox:process.env.HF_TRUSTED_LOCAL_TEST !== 'true',
    args:['--disable-background-networking','--disable-extensions','--disable-gpu','--disable-sync',
      '--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    const page = await browser.newPage({viewport:{width:1080,height:1920},serviceWorkers:'block'});
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>{errors.push('Unexpected network request');return r.abort()});
    await page.setContent(`<!doctype html><html><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
      <style>html,body,main {margin:0;overflow:hidden;width:1080px;height:1920px;background:black}
      img {position:absolute;inset:0;transform-origin:0 0}</style></head><body>
      <main data-composition-id="river" data-start="0" data-duration="1" data-width="1080"
       data-height="1920" data-no-timeline></main></body></html>`);
    await page.evaluate(async ({images, matrices}) => {
      const sheet = document.styleSheets[0];
      for (const [j,image] of images.entries()) {
        const keys = matrices.map((row,i) => {
          if (row[j].length !== 16 || !row[j].every(Number.isFinite)) throw Error('Invalid matrix');
          return (i*100/30)+'%{transform:matrix3d('+row[j].join(',')+')}';
        });
        sheet.insertRule('@keyframes plane'+j+'{'+keys.join('')+'}');
        const img = new Image();
        img.src = 'data:image/png;base64,' + image;
        await img.decode();
        img.style.animation = 'plane'+j+' 1s linear both';
        document.querySelector('main').appendChild(img);
      }
    }, input);
    await page.addScriptTag({content:runtime.toString('utf8')});
    await page.waitForFunction(()=>window.__playerReady && typeof window.__player?.renderSeek==='function',null,{timeout:5000});
    for (let i=0;i<30;i++) {
      const error = await page.evaluate(async ({i, planned}) => {
        await window.__player.renderSeek(i/30,{exact:true});
        return Math.max(...Array.from(document.images,(img,j)=>{
          const actual = new DOMMatrix(getComputedStyle(img).transform).toFloat64Array();
          return Math.max(...actual.map((x,k)=>Math.abs(x-planned[j][k])));
        }));
      }, {i,planned:input.matrices[i]});
      if (!Number.isFinite(error) || error > .01 || errors.length)
        throw Error('Frame matrix/seek check failed '+i+' '+error+' '+errors.join(', '));
      await page.screenshot({path:process.env.TMPDIR+'/'+i+'.png', timeout:5000});
    }
  } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exitCode=1});
"""


def _css(m):
    (a, b, c), (d, e, f), (g, h, i) = m.tolist()
    return [a, d, 0, g, b, e, 0, h, 0, 0, 1, 0, c, f, 0, i]


def study(scene, paths, output, folder):
    """Measure one exact push. Water, encode, masks and the shot clock remain native Studio."""
    size = (1080, 1920)
    planes = renderer._planes(paths, scene, size)
    images = []
    for image, blur, _ in planes:
        if blur is not None:
            raise ValueError('Study cannot reproduce a rack focus')
        if image.shape[2] == 4:
            image = cv.cvtColor(image, cv.COLOR_mRGBA2RGBA)
        ok, png = cv.imencode('.png', image, [cv.IMWRITE_PNG_COMPRESSION, 2])
        if not ok:
            raise ValueError('PNG encode failed')
        images.append(base64.b64encode(png).decode('ascii'))
    zoom = 1.
    rows = []
    for i in range(30):
        pose = renderer._camera(scene['camera'], i/29, i/30, .4, 1.)
        row = []
        for layer in scene['layers']:
            m, safe = renderer._project(*size, layer['z'], pose, layer, i/29, i/30, .4, 1.)
            zoom = max(zoom, safe)
            row.append(m)
        rows.append(row)
    if zoom > 1.5:
        raise ValueError('Excessive zoom')
    crop = np.array([[zoom, 0, (1-zoom)*540], [0, zoom, (1-zoom)*960], [0, 0, 1]])
    matrices = [[_css(crop @ m) for m in row] for row in rows]
    data = json.dumps(dict(images=images, matrices=matrices), allow_nan=False).encode()
    root = Path(__file__).resolve().parents[2] / 'worker' / 'hyperframes'
    # An explicit environment removes service configuration and provider credentials.
    env = {'PATH': os.defpath, 'LANG': 'C.UTF-8', 'HOME': str(folder), 'TMPDIR': str(folder),
           'HF_TRUSTED_LOCAL_TEST': os.getenv('HF_TRUSTED_LOCAL_TEST', '')}
    subprocess.run([shutil.which('node'), '-e', _CAPTURE], cwd=root, input=data, env=env, timeout=120, check=True)

    original = renderer._compose
    samples = []
    frames = iter(range(30))

    def sample(planes, transforms, dimensions, focus, fg):
        i = next(frames)
        if not np.allclose([_css(m) for m in transforms], matrices[i]):
            raise AssertionError('Different shot geometry')
        frame = cv.imread(str(folder / f'{i}.png'))
        if frame.shape != (1920, 1080, 3) or not frame.any():
            raise ValueError('Bad browser capture')
        if i in (0, 15, 29):
            reference = original(planes, transforms, dimensions, focus, fg)
            samples.append(round(float(cv.absdiff(frame, reference).mean()), 4))
        return frame

    with patch.object(renderer, '_compose', sample):
        shot = renderer.render_scene(scene, paths, output, 30, 30, cue=.4, seed=37)
    shot['sample_mae'] = samples
    return shot
