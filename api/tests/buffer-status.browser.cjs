// Buffer connection states in the real UI script, at desktop and mobile widths. Every API is mocked: no Buffer request.
// Run with Playwright installed, or set CHROME_BIN to a Chromium headless shell (CI does).
// BUFFER_SCREENSHOT_DIR=<dir> also saves one screenshot per state and width.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { chromium } = process.env.CHROME_BIN ? require('playwright-core') : require('playwright');
const html = fs.readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]; new vm.Script(script);
const code = script.slice(0, script.lastIndexOf('\nstart();'));
const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];

const at = '2026-12-16T05:00:00Z';
const base = { enabled: true, flag: 'unset', configured: true, metrics_available: true, last_ok_at: at, quota: null, background_requests_24h: 12, background_budget_24h: 60 };
const STATES = {
  disabled: { ...base, enabled: false, flag: 'off', state: 'disabled' },
  connected: { ...base, state: 'connected', quota: { limit: 100, remaining: 64, reset_at: '2026-12-16T06:00:00Z' } },
  auth_expired: { ...base, state: 'auth_expired', http: 401, since: '2026-12-04T06:28:52Z', next_check_at: '2026-12-16T06:00:00Z' },
  permission_denied: { ...base, state: 'permission_denied', http: 403, since: '2026-12-10T01:00:00Z', next_check_at: '2026-12-16T06:00:00Z' },
  rate_limited: { ...base, state: 'rate_limited', since: at, next_check_at: '2026-12-16T05:02:00Z', metrics_available: false },
};
const EXPECT = {
  disabled: [/ปิดใช้งาน/, /ไม่มีการเรียก Buffer เลย · ประวัติการโพสต์และสถิติเดิมยังอยู่ครบ/],
  connected: [/เชื่อมแล้ว/, /โควตา Buffer เหลือ 64\/100/, /ซิงก์เบื้องหลังใช้ 12\/60 คำขอใน 24 ชม\./],
  auth_expired: [/Key หมดอายุ/, /Buffer ไม่รับ API key \(HTTP 401\).*BUFFER_API_KEY/],
  permission_denied: [/ไม่มีสิทธิ์/, /Buffer ไม่อนุญาตให้ API key นี้ \(HTTP 403\)/],
  rate_limited: [/ถูกจำกัดคำขอ/, /หยุดเรียกชั่วคราวถึง/, /อ่านสถิติไม่ได้ \(เช่น Buffer Free\)/],
};
// Historical analytics from publish_log: shown whatever the connection state.
const analyticsFixture = {
  platforms: ['instagram', 'facebook', 'tiktok', 'twitter'].map((s, i) => ({ service: s, posts: i === 0 ? 3 : 0, published: i === 0 ? 3 : 0, waiting: 0, errors: 0, with_metrics: i === 0 ? 3 : 0,
    totals: { views: i === 0 ? 4321 : null, reach: null, impressions: null, reactions: i === 0 ? 210 : null, comments: null, shares: null, saves: null, reposts: null, engagementRate: null } })),
  series: [], clips: [], last_checked_at: '2026-12-03T10:00:00Z', last_metrics_at: '2026-12-03T00:00:00Z', metrics_available: true,
};

async function check(browser, viewport) {
  const context = await browser.newContext({ viewport, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  await context.route('**/*', (r) => r.request().isNavigationRequest() ? r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }) : r.abort());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto('https://studio.test/');
    await page.setContent('<!doctype html><html lang="th"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>' + css + '</style></head><body><div id="root"></div></body></html>');
    await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, '../src/trend-search-ui.js'), 'utf8') });
    await page.addScriptTag({ content: code });
    for (const [name, st] of Object.entries(STATES)) {
      await page.evaluate(({ a, st }) => {
        window.calls = [];
        api = async (p) => { calls.push(p); return {}; };
        S.view = 'analytics'; frame();
        analytics(a, { buffer: { configured: st.configured, enabled: st.enabled, flag: st.flag, metrics_available: st.metrics_available, status: st },
          notion: { configured: false }, alerts: { configured: false } });
      }, { a: analyticsFixture, st });
      const row = page.locator(`[data-buffer-state="${name}"]`);
      await row.waitFor();
      const text = await page.locator('.conn').innerText();
      for (const re of EXPECT[name]) assert.match(text, re, `${name} @${viewport.width}px: ${text}`);
      // history stays on screen in every state
      assert.match(await page.locator('main').innerText(), /4,321/);
      const urgent = ['auth_expired', 'permission_denied'].includes(name);
      assert.equal(await row.locator('[role=alert]').count(), urgent ? 1 : 0, name + ' alert role');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `${name} @${viewport.width}px: horizontal overflow ${overflow}px`);
      if (process.env.BUFFER_SCREENSHOT_DIR) {
        await row.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(process.env.BUFFER_SCREENSHOT_DIR, `buffer-${name}-${viewport.width}.png`) });
      }
    }

    // The publish dialog with Buffer switched off: the note explains it, nothing can be submitted, nothing is called but the clip list.
    const res = await page.evaluate(async () => {
      window.calls = [];
      const off = { state: 'disabled', enabled: false, configured: true, flag: 'off' };
      api = async (p) => { calls.push(p); if (p === '/app/api/channels') return { configured: true, enabled: false, channels: [], note: 'x', buffer_status: off }; return { episodes: [] }; };
      S.channels = null; S.view = 'ready'; frame();
      const body = h('div', {}); mainEl.append(body);
      await publish({ id: 'e1', title: 'คลิปทดสอบ', publications: [], captions: {} }, body, () => {});
      const btn = [...body.querySelectorAll('button')].find((b) => b.textContent === 'ตรวจทานก่อนโพสต์');
      return { text: body.innerText, disabled: btn.disabled, calls };
    });
    assert.match(res.text, /ปิดการเชื่อมต่อ Buffer อยู่ \(BUFFER_ENABLED\)/);
    assert.equal(res.disabled, true);
    assert.ok(res.calls.every((p) => !p.includes('/publish')), 'never posts');
    assert.deepEqual(errors, []);
    console.log(`PASS ${viewport.width}px: Buffer states (disabled, connected, expired, permission denied, rate limited), history kept, publish blocked while off`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  try { for (const width of [1280, 390]) await check(browser, { width, height: 900 }); }
  finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
