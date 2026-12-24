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

const at = '2026-12-24T09:16:39Z', month = '2027-01-03T04:58:55Z';
const windows = (day, thirty) => [{ window: '15m', limit: 150, remaining: 145, reset_at: '2026-12-24T09:24:23Z' },
  { window: '24h', limit: 600, remaining: day, reset_at: '2026-12-24T16:01:13Z' }, { window: '30d', limit: 3000, remaining: thirty, reset_at: month }];
const base = { enabled: true, flag: 'unset', configured: true, metrics_available: true, last_ok_at: at, quota: null, background_wait: null, background_requests_24h: 12, background_budget_24h: 50 };
const refused = { until: month, why: 'refused', window: '30d' };
const STATES = {
  disabled: { ...base, enabled: false, flag: 'off', state: 'disabled' },
  connected: { ...base, state: 'connected', quota: { seen_at: at, credits: 0, windows: windows(480, 2100) } },
  auth_expired: { ...base, state: 'auth_expired', http: 401, since: '2026-12-04T06:28:52Z', next_check_at: '2026-12-16T06:00:00Z' },
  permission_denied: { ...base, state: 'permission_denied', http: 403, since: '2026-12-10T01:00:00Z', next_check_at: '2026-12-16T06:00:00Z' },
  rate_limited: { ...base, state: 'rate_limited', limited_window: '15m', since: at, next_check_at: '2026-12-24T09:24:23Z', metrics_available: false },
  quota_used_up: { ...base, state: 'rate_limited', limited_window: '30d', since: at, next_check_at: month, background_wait: refused, quota: { seen_at: at, credits: 0, windows: windows(240, 0) } },
  credits_bought: { ...base, state: 'connected', background_wait: refused, quota: { seen_at: at, credits: 995, windows: windows(235, 0) } },
};
const EXPECT = {
  disabled: [/ปิดใช้งาน/, /ไม่มีการเรียก Buffer เลย · ประวัติการโพสต์และสถิติเดิมยังอยู่ครบ/],
  connected: [/เชื่อมแล้ว/, /24 ชั่วโมง เหลือ 480\/600, 30 วัน เหลือ 2,100\/3,000 \(ณ 24 ธ\.ค\. 69 16:16\)/, /ซิงก์เบื้องหลังใช้ 12\/50 คำขอใน 24 ชม\./],
  auth_expired: [/Key หมดอายุ/, /Buffer ไม่รับ API key \(HTTP 401\).*BUFFER_API_KEY/],
  permission_denied: [/ไม่มีสิทธิ์/, /Buffer ไม่อนุญาตให้ API key นี้ \(HTTP 403\)/],
  rate_limited: [/ให้รอสักครู่/, /รอบ 15 นาที.*ลองใหม่ได้หลัง 24 ธ\.ค\. 69 16:24/, /อ่านสถิติไม่ได้ \(เช่น Buffer Free\)/],
  quota_used_up: [/โควตาหมด/, /โควตาคำขอรอบ 30 วันของ Buffer หมดแล้ว.*3 ม\.ค\. 70 11:58.*API credits/, /30 วัน เหลือ 0\/3,000/, /ซิงก์เบื้องหลังพักถึง 3 ม\.ค\. 70 11:58 เพราะโควตาหมด/],
  credits_bought: [/เชื่อมแล้ว/, /API credits เหลือ 995/, /ซิงก์เบื้องหลังพักถึง 3 ม\.ค\. 70 11:58 และไม่ใช้ API credits/],
};
const URGENT = ['auth_expired', 'permission_denied', 'quota_used_up'];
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
      const row = page.locator(`[data-buffer-state="${st.state}"]`);
      await row.waitFor();
      const text = await page.locator('.conn').innerText();
      for (const re of EXPECT[name]) assert.match(text, re, `${name} @${viewport.width}px: ${text}`);
      // history stays on screen in every state
      assert.match(await page.locator('main').innerText(), /4,321/);
      assert.equal(await row.locator('[role=alert]').count(), URGENT.includes(name) ? 1 : 0, name + ' alert role');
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

    // The 30-day quota is used up: the dialog says until when and how to post sooner. After buying credits "try again" loads the channels.
    const error = 'โควตาคำขอรอบ 30 วันของ Buffer หมดแล้ว';
    await page.evaluate(async ({ st, error }) => {
      let bought = false;
      window.buy = () => { bought = true; };
      api = async (p) => {
        if (p !== '/app/api/channels') return { episodes: [] };
        if (!bought) throw Object.assign(new Error(error), { status: 502, body: { error, buffer_status: st } });
        return { configured: true, enabled: true, organization: 'Test', not_connected: [], buffer_status: { state: 'connected', enabled: true },
          channels: [{ id: 'ig', name: 'Test IG', service: 'instagram' }, { id: 'fb', name: 'Test FB', service: 'facebook' }, { id: 'tt', name: 'Test TT', service: 'tiktok' }] };
      };
      captionCounter = () => {};
      S.channels = null; S.view = 'ready'; frame();
      const body = h('div', { id: 'dialog' }); mainEl.append(body);
      await publish({ id: 'e1', title: 'คลิปทดสอบ', captions: {}, publications: [ // newest first, as the server sends them
        { id: 4, channel_id: 'tt', service: 'tiktok', status: 'failed', error: 'โควตาคำขอรอบ 30 วันของ Buffer หมด ยังไม่มีอะไรถูกส่งไป Buffer' },
        { id: 3, channel_id: 'ig', service: 'instagram', status: 'failed', error: 'โควตาคำขอรอบ 30 วันของ Buffer หมด ยังไม่มีอะไรถูกส่งไป Buffer' },
        { id: 2, channel_id: 'fb', service: 'facebook', status: 'failed', post_status: 'error', error: 'Facebook ไม่อนุญาต' },
        { id: 1, channel_id: 'tt', service: 'tiktok', status: 'failed', post_status: 'error', error: 'TikTok ไม่รับวิดีโอ' }] }, body, () => {});
    }, { st: STATES.quota_used_up, error });
    const dialog = page.locator('#dialog');
    assert.match(await dialog.locator('[role=alert]').first().innerText(), /30 วันของ Buffer หมดแล้ว.*3 ม\.ค\. 70 11:58.*API credits/);
    assert.equal(await dialog.getByRole('button', { name: 'ตรวจทานก่อนโพสต์' }).count(), 0, 'nothing to review without channels');
    if (process.env.BUFFER_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.BUFFER_SCREENSHOT_DIR, `buffer-dialog-quota-${viewport.width}.png`) });
    await page.evaluate(() => buy());
    await dialog.getByRole('button', { name: 'ลองใหม่' }).click();
    await dialog.getByRole('button', { name: 'ตรวจทานก่อนโพสต์' }).waitFor();
    const [ig, fb, tt] = await dialog.locator('.ch').allInnerTexts();
    assert.match(ig, /หมด ยังไม่มีอะไรถูกส่งไป Buffer — โพสต์ใหม่ได้$/, 'there is no post in Buffer to warn about');
    assert.match(fb, /โพสต์ใหม่ได้ แต่อย่ากด Share now กับโพสต์เดิมใน Buffer อีก$/);
    assert.match(tt, /ครั้งก่อนไม่สำเร็จ: โควตาคำขอรอบ 30 วัน.*แต่อย่ากด Share now กับโพสต์เดิมใน Buffer อีก$/, 'the latest reason, and the earlier post is still in Buffer');
    if (process.env.BUFFER_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.BUFFER_SCREENSHOT_DIR, `buffer-dialog-retry-${viewport.width}.png`) });

    // A channel list that came with a quota note is loaded again the next time: the note may be out of date.
    const again = await page.evaluate(async ({ st }) => {
      window.calls = [];
      api = async (p) => { calls.push(p); return p === '/app/api/channels' ? { configured: true, enabled: true, organization: 'Test', not_connected: [], buffer_status: { state: 'connected', enabled: true },
        channels: [{ id: 'ig', name: 'Test IG', service: 'instagram' }] } : { episodes: [] }; };
      S.channels = { configured: true, enabled: true, channels: [], buffer_status: st };
      const body = document.querySelector('#dialog'), open = () => publish({ id: 'e1', title: 'คลิปทดสอบ', captions: {}, publications: [] }, body, () => {});
      await open();
      const alerts = body.querySelectorAll('.note[role=alert]').length;
      await open();
      return { alerts, loads: calls.filter((p) => p === '/app/api/channels').length };
    }, { st: STATES.quota_used_up });
    assert.deepEqual(again, { alerts: 0, loads: 1 }, 'loaded again because of the note, then kept');

    // "Update now" without an answer from Buffer says so instead of "0 posts checked".
    const toasts = await page.evaluate(async ({ a, st }) => {
      const said = [];
      toast = (text) => said.push(text);
      load = () => {};
      for (const answer of [{ checked: 0, no_answer: true }, { checked: 7 }]) {
        api = async () => ({ ...answer, buffer_status: st });
        S.view = 'analytics'; frame();
        analytics(a, { buffer: { configured: true, enabled: true, flag: 'unset', metrics_available: true, status: st }, notion: { configured: false }, alerts: { configured: false } });
        [...document.querySelectorAll('button')].find((b) => b.textContent === 'อัปเดตตอนนี้').click();
        await new Promise((done) => setTimeout(done, 20));
      }
      return said;
    }, { a: analyticsFixture, st: STATES.connected });
    assert.deepEqual(toasts, ['Buffer ไม่ตอบกลับ — ลองใหม่ได้ในอีกสักครู่', 'ตรวจแล้ว 7 โพสต์']);
    assert.deepEqual(errors, []);
    console.log(`PASS ${viewport.width}px: Buffer states (${Object.keys(STATES).join(', ')}), history kept, publish blocked while off, try again after a used-up quota, latest failure, no answer`);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  try { for (const width of [1280, 390]) await check(browser, { width, height: 900 }); }
  finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
