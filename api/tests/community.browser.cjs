// The Community tab in a real browser, against the real service on an in-memory database, on a desktop and on a phone.
// The provider is a stand-in and every other host is blocked: nothing here costs money.
// Run it with: node --import tsx tests/community.browser.cjs
// It needs Playwright, or CHROME_BIN with a Chromium headless shell (CI does that).
// COMMUNITY_SCREENSHOT_DIR=<dir> also saves pictures.
const assert = require('node:assert/strict'), path = require('node:path');
const { chromium } = process.env.CHROME_BIN ? require('playwright-core') : require('playwright');
const { serve } = require('@hono/node-server');

(async () => {
  const { communityService } = await import('./community-fixture.ts');
  const service = await communityService(), { arrives, provider, query, work } = service;
  const server = await new Promise((resolve) => { const s = serve({ fetch: service.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const drafts = async () => (await query('SELECT count(*)::int AS n FROM drafts')).rows[0].n;

  async function check(device, viewport) {
    await service.reset();
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
    await context.route((url) => url.origin !== origin, (route) => route.abort());
    await context.addInitScript(() => localStorage.setItem('ms.view', 'community'));
    const page = await context.newPage(), problems = [];
    page.on('pageerror', (e) => problems.push(e.message));
    await page.clock.install();
    const row = (id) => page.locator('details.panel').filter({ hasText: 'story-' + id });
    const part = (id) => ({
      amount: row(id).locator('.spend-cap input'),
      tick: row(id).getByRole('checkbox'), consent: row(id).locator('.px-consent'), chip: row(id).locator('.chip'),
      go: row(id).getByRole('button', { name: 'เขียนร่าง' })
    });
    const badge = () => page.locator('.nav [data-view=community] .n').innerText();
    const shot = async (name) => {
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(wide <= 1, `${name} on the ${device} is ${wide}px too wide`);
      if (process.env.COMMUNITY_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.COMMUNITY_SCREENSHOT_DIR, `community-${name}-${device}.png`), fullPage: true });
    };
    /** Half a minute passes. The page has read its list again when it shows the new text in this row. */
    const later = async (id, text) => { await page.evaluate(() => document.activeElement.blur()); await page.clock.runFor(30_000); await row(id).getByText(text).waitFor(); };

    // Two stories have arrived. Nothing starts by itself.
    const first = await arrives('1');
    await arrives('2');
    await page.goto(origin + '/app');
    await page.getByLabel('รหัสผ่าน').fill('test-only');
    await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
    const a = part(1), b = part(2);
    await a.go.waitFor();
    assert.equal((await badge()).trim(), '2');
    assert.equal(await a.chip.innerText(), 'รอคุณกดเขียนร่าง');
    assert.equal(await page.locator('.pulse').count(), 0);
    assert.match(await a.consent.innerText(), /^ยังไม่ได้ยืนยันค่าใช้จ่าย · ยอมรับให้เขียนร่างนี้ จ่ายไม่เกิน \$5\.00 · ฿170\.00$/);
    assert.ok(await a.go.isDisabled());
    await work();
    assert.deepEqual([await drafts(), provider.posts.length], [0, 0]);
    await shot('waits');

    // The tick belongs to the amount.
    await a.tick.check();
    assert.match(await a.consent.innerText(), /^ยืนยันค่าใช้จ่ายแล้ว/);
    assert.ok(await a.go.isEnabled());
    await a.amount.fill('3.5');
    assert.ok(!(await a.tick.isChecked()) && await a.go.isDisabled(), 'another amount asks for the tick again');
    assert.match(await a.consent.innerText(), /ยังไม่ได้.*\$3\.50 · ฿119\.00$/);
    for (const wrong of ['', '0', '100.01', '1.234', '-5', 'ห้า', '5,5']) {
      await a.amount.fill(wrong);
      assert.ok(await a.tick.isDisabled() && await a.go.isDisabled(), wrong);
    }
    await a.amount.fill('3.5');
    await a.tick.check();
    await a.go.click();
    await row(1).getByText('กำลังเขียนร่าง').waitFor();
    assert.ok(await row(1).evaluate((el) => el.open), 'the row stays open');
    assert.equal(await a.tick.count(), 0);
    await work();
    assert.deepEqual([await drafts(), provider.posts.length], [1, 1]);
    const draft = (await query('SELECT d.id, c.cap_usd::float8 AS usd FROM drafts d JOIN planner_spend_caps c ON c.lineage_id=d.research_job_id WHERE community_id=$1', [first])).rows[0];
    assert.equal(draft.usd, 3.5);
    await row(1).getByRole('button', { name: 'เปิดร่าง' }).click();
    await page.getByRole('dialog').getByText(/เพดานค่าใช้จ่าย \$3\.50 .* · 1 คำขอ/).waitFor();
    await shot('draft');
    await page.getByRole('dialog').getByRole('button', { name: 'ปิด' }).click();

    // While it is written the list reloads. What the owner did in another row stays, and so does a row that was closed.
    await b.amount.fill('4');
    await b.tick.check();
    await query("UPDATE drafts SET status='writing'");
    await query('UPDATE community_winners SET verified_vote_count=43 WHERE id=$1', [first]);
    await later(1, '43 โหวต');
    assert.equal(await b.amount.inputValue(), '4');
    assert.ok(await b.tick.isChecked() && await b.go.isEnabled());
    await shot('writes');
    await query("UPDATE drafts SET status='ready', draft='{}'");
    await row(1).locator('summary').click();
    await later(1, 'รออนุมัติ');
    assert.ok(!(await row(1).evaluate((el) => el.open)), 'a closed row stays closed');
    assert.equal((await badge()).trim(), '2');

    // The answer to a press is lost, although the service stored it: the page shows what is true and starts nothing twice.
    await context.route('**/redraft', async (route) => { await route.fetch(); await route.abort(); });
    await b.go.click();
    await row(2).getByText('กำลังเขียนร่าง').waitFor();
    await page.getByText('ยังไม่แน่ใจว่าคำสั่งนี้ถูกบันทึกหรือไม่').waitFor();
    assert.equal(await b.tick.count(), 0);
    assert.equal(await drafts(), 2);
    await context.unroute('**/redraft');

    // A draft that failed says why, and can be ordered again with a maximum of its own.
    await query("UPDATE drafts SET status='failed', error='ผู้ให้บริการตอบไม่สำเร็จ' WHERE id<>$1", [draft.id]);
    await later(2, 'ผู้ให้บริการตอบไม่สำเร็จ');
    assert.equal(await b.chip.innerText(), 'เขียนร่างไม่สำเร็จ');
    assert.equal(await b.go.innerText(), 'เขียนร่างใหม่');
    assert.match(await b.consent.innerText(), /ยอมรับให้เขียนร่างใหม่นี้ จ่ายไม่เกิน \$5\.00/);
    await shot('failed');

    // A refusal is shown beside the button.
    await query("INSERT INTO drafts(topic,status) SELECT 'earlier today','ready' FROM generate_series(1,20)");
    await b.tick.check();
    await b.go.click();
    await row(2).getByText('ครบโควตา 20 ร่างต่อวันแล้ว').waitFor();
    assert.ok(!(await b.tick.isChecked()) && await b.go.isDisabled() && await b.amount.isEnabled());
    await query("DELETE FROM drafts WHERE topic='earlier today'");
    await b.tick.check();
    await b.go.click();
    await row(2).getByText('กำลังเขียนร่าง').waitFor();
    assert.equal(await drafts(), 3);

    // Rejecting a story also stops its draft.
    await row(2).getByLabel('เหตุผลที่ปฏิเสธ').fill('ซ้ำกับเรื่องก่อน');
    await row(2).getByRole('button', { name: 'ปฏิเสธและหยุดเขียน' }).click();
    await row(2).getByText('ปฏิเสธแล้ว').waitFor();
    assert.match(await row(2).innerText(), /เหตุผลที่ปฏิเสธ: ซ้ำกับเรื่องก่อน/);
    const sent = provider.posts.length;
    await work(3600);
    assert.equal(provider.posts.length, sent);
    assert.deepEqual(problems, []);
    await context.close();
    console.log(device + ': ok');
  }

  try {
    await check('desktop', { width: 1280, height: 900 });
    await check('phone', { width: 390, height: 844 });
  } finally {
    await browser.close();
    server.close();
    await service.db.close();
  }
})();
