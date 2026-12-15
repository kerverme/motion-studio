// Blind QA of trusted local fixtures, never of submitted HTML or remote URLs.
// Usage: node scripts/hyperframes/qa-playback.cjs A.mp4 A.json A.jpg
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require(require.resolve('playwright-core', {
  paths: [path.resolve(__dirname, '../../worker/hyperframes')]
}));

async function play(file, report, sheet) {
  if (!file || !report || !sheet || !file.endsWith('.mp4') || fs.statSync(file).size > 128 * 1024 ** 2)
    throw new Error('Provide a short trusted MP4, report path and contact sheet path');
  const bytes = fs.readFileSync(file);
  const origin = 'http://offline.invalid';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hf-playback-'));
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
      env: { HOME: home, PATH: process.env.PATH },
      args: ['--disable-background-networking', '--disable-extensions', '--no-default-browser-check']
    });
    const page = await browser.newPage({ viewport: { width: 360, height: 640 }, serviceWorkers: 'block', acceptDownloads: false });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === origin + '/') return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src \'self\'"><body><video playsinline muted width="360" height="640"></video></body>'
      });
      if (url !== origin + '/fixture.mp4') return route.abort();
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
      if (!range) return route.fulfill({ contentType: 'video/mp4', body: bytes });
      const start = Number(range[1]), end = Math.min(bytes.length - 1, Number(range[2] || bytes.length - 1));
      if (end < start) return route.fulfill({ status: 416 });
      return route.fulfill({
        status: 206, contentType: 'video/mp4', body: bytes.subarray(start, end + 1),
        headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Accept-Ranges': 'bytes' }
      });
    });
    await page.goto(origin);
    const result = await page.evaluate(async () => {
      const v = document.querySelector('video');
      const canvas = document.createElement('canvas');
      canvas.width = 6 * 144;
      canvas.height = 3 * 256;
      const ctx = canvas.getContext('2d');
      const samples = [];
      let count = 0, last = -1, maxGap = 0, stalls = 0;
      const start = performance.now();
      const done = new Promise((resolve, reject) => {
        v.onended = resolve;
        v.onerror = () => reject(new Error(v.error.message));
        v.onstalled = () => stalls++;
        setTimeout(() => reject(new Error('Playback timeout')), 150000);
      });
      v.requestVideoFrameCallback(function frame(now, { mediaTime }) {
        if (last >= 0) maxGap = Math.max(maxGap, mediaTime - last);
        last = mediaTime;
        count++;
        const slot = samples.length;
        if (slot < 18 && mediaTime >= slot * v.duration / 18) {
          ctx.drawImage(v, slot % 6 * 144, Math.floor(slot / 6) * 256, 144, 256);
          samples.push(+mediaTime.toFixed(3));
        }
        v.requestVideoFrameCallback(frame);
      });
      v.src = '/fixture.mp4';
      await Promise.all([v.play(), done]);
      const quality = v.getVideoPlaybackQuality();
      return {
        ended: v.ended, duration_s: v.duration, elapsed_s: +(0.001 * (performance.now() - start)).toFixed(3),
        frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames,
        presented_callbacks: count, max_callback_media_gap_s: +maxGap.toFixed(4),
        stalls, samples_s: samples, strip: canvas.toDataURL('image/jpeg', 0.92)
      };
    });
    const { strip, ...stats } = result;
    if (!stats.ended || !stats.presented_callbacks) throw new Error('No real-time playback observed');
    fs.writeFileSync(sheet, Buffer.from(strip.split(',')[1], 'base64'));
    fs.writeFileSync(report, JSON.stringify({
      ...stats, chromium: browser.version(), sha256: crypto.createHash('sha256').update(bytes).digest('hex')
    }, null, 2) + '\n');
  } finally {
    await browser?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

play(...process.argv.slice(2)).catch(err => { console.error(err); process.exitCode = 1; });
