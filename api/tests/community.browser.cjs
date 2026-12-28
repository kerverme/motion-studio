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
  // The page also asks the service for the lists of models. Nothing here leaves the computer.
  globalThis.fetch = async (url) => { throw Error('blocked: ' + url); };
  const server = await new Promise((resolve) => { const s = serve({ fetch: service.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const drafts = async () => (await query('SELECT count(*)::int AS n FROM drafts')).rows[0].n;

  async function check(device, viewport) {
    await service.reset();
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
    await context.route((url) => url.origin !== origin, (route) => route.abort());
    await context.addInitScript(() => {
      localStorage.setItem('ms.view', 'community');
      window.messages = [];
      new MutationObserver((changes) => {
        for (const c of changes) for (const el of c.addedNodes) if (el.className === 'toast') window.messages.push(el.textContent);
      }).observe(document, { childList: true, subtree: true });
    });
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
    const later = async (id, text) => { await page.clock.runFor(30_000); await row(id).getByText(text).waitFor(); };
    const unsure = page.getByText('ยังไม่แน่ใจว่าคำสั่งนี้ถูกบันทึกหรือไม่');
    const login = async () => {
      await page.getByLabel('รหัสผ่าน').fill('test-only');
      await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
    };
    /** The service stores the next press at this address, but its answer never arrives, or it is an error. */
    const loseAnswer = (url, broken) => context.route(url, async (route) => {
      await route.fetch();
      await (broken ? route.fulfill({ status: 500, json: { error: 'internal error' } }) : route.abort());
    }, { times: 1 });

    // Two stories have arrived. Nothing starts by itself.
    const first = await arrives('1');
    const second = await arrives('2');
    await page.goto(origin + '/app');
    await login();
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
    // The press is stored, but the list cannot be read after it. The page says that, and tries again by itself.
    await context.route('**/app/api/community', (route) => route.abort(), { times: 2 });
    await a.go.click();
    const pressed = row(1).getByRole('button', { name: 'สั่งเขียนร่างแล้ว' });
    await pressed.waitFor();
    assert.ok(await pressed.isDisabled() && await a.amount.isDisabled());
    await later(1, 'กำลังเขียนร่าง');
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

    // While it is written the list reloads, but not under the hands of an owner who is typing.
    const reason = (id) => row(id).getByLabel('เหตุผลที่ปฏิเสธ');
    await reason(1).fill('รอดูร่างก่อน');
    await query("UPDATE drafts SET status='writing'");
    await query('UPDATE community_winners SET verified_vote_count=43 WHERE id=$1', [first]);
    await page.clock.runFor(30_000);
    assert.equal(await row(1).getByText('42 โหวต').count(), 1);
    // What the owner typed and ticked stays, and so does a row that was closed.
    await b.amount.fill('4');
    await b.tick.check();
    await later(1, '43 โหวต');
    assert.equal(await b.amount.inputValue(), '4');
    assert.ok(await b.tick.isChecked() && await b.go.isEnabled());
    assert.ok(await b.tick.evaluate((el) => el === document.activeElement), 'the keyboard stays where it was');
    await shot('writes');
    await query("UPDATE drafts SET status='ready', draft='{}'");
    await row(1).locator('summary').click();
    await later(1, 'รออนุมัติ');
    assert.ok(!(await row(1).evaluate((el) => el.open)), 'a closed row stays closed');
    assert.equal(await reason(1).inputValue(), 'รอดูร่างก่อน');
    assert.equal((await badge()).trim(), '2');

    // A finished draft shows what a rewrite may still spend. When that is too little, the reason stands in place of the button.
    const dialog = page.getByRole('dialog'), again = dialog.getByRole('button', { name: /^(เขียนใหม่|ลองใหม่)$/ });
    const opened = async (left, status = 'ready') => {
      await query("UPDATE planner_spend_requests SET state='settled', actual_usd=$1", [3.5 - left]);
      await query('UPDATE drafts SET status=$2 WHERE id=$1', [draft.id, status]);
      await page.evaluate((id) => openDraft(id), draft.id);
      if (status === 'ready') await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').click();
    };
    const closed = () => dialog.getByRole('button', { name: 'ปิด' }).click();
    await opened(1.25);
    await dialog.getByText('เพดานเดิม $3.50 ใช้ไปแล้ว $2.25 เหลือ $1.25').waitFor();
    assert.ok(await again.isEnabled());
    await shot('rewrite');
    await closed();
    for (const status of ['failed', 'ready']) {
      await opened(0.2, status);
      await dialog.getByText(/เหลือ \$0\.20 .*จึงเขียนใหม่ไม่ได้.*Community/).waitFor();
      assert.equal(await again.count(), 0, status);
      await shot('no-rewrite-' + status);
      await closed();
    }

    // The answer to a press is lost, although the service stored it: the page shows what is true and starts nothing twice.
    await loseAnswer('**/redraft');
    await b.go.click();
    await row(2).getByText('กำลังเขียนร่าง').waitFor();
    await unsure.waitFor();
    assert.equal(await b.tick.count(), 0);
    assert.equal(await drafts(), 2);

    // A draft that failed says why, and can be ordered again with a maximum of its own.
    await query("UPDATE drafts SET status='failed', error='ผู้ให้บริการตอบไม่สำเร็จ' WHERE id<>$1", [draft.id]);
    await later(2, 'ผู้ให้บริการตอบไม่สำเร็จ');
    assert.equal(await b.chip.innerText(), 'เขียนร่างไม่สำเร็จ');
    assert.equal(await b.go.innerText(), 'เขียนร่างใหม่');
    assert.match(await b.consent.innerText(), /ยอมรับให้เขียนร่างใหม่นี้ จ่ายไม่เกิน \$5\.00/);
    await shot('failed');

    // The same stop with every picture saved is no failure: the owner looks at the pictures, which costs nothing.
    // Another draft can still be ordered, but nobody is led to pay for it.
    const { withReviewNotice } = await import('../src/studio-draft-queries.ts');
    const failed = async (error) => {
      await query(`UPDATE drafts SET status='failed', error=$1, draft=NULL, storyboard='{"shots":[{}]}', artwork='{"scenes":[{}]}' WHERE id<>$2`, [error, draft.id]);
      await page.evaluate((id) => { communityRows.delete(id); return load(true); }, second);
    };
    await failed(withReviewNotice('ค่าใช้จ่ายครบเพดานของร่างนี้'));
    await row(2).getByText('ค่าใช้จ่ายครบเพดานของร่างนี้').waitFor();
    assert.equal(await b.chip.innerText(), 'ภาพครบแล้ว · รอคุณตรวจ');
    assert.ok(await row(2).evaluate((el) => el.open), 'a story that waits for the owner is open');
    assert.equal(await row(2).locator('.err:visible').count(), 0, 'nothing is red');
    assert.match(await row(2).innerText(), /บทและภาพครบทุกฉากแล้ว.*ไม่เสียเครดิต AI เพิ่ม/);
    assert.equal((await badge()).trim(), '2');
    assert.ok(!(await b.amount.isVisible()) && !(await b.tick.isVisible()) && !(await b.go.isVisible()));
    await shot('pictures-ready');
    await row(2).getByText('สั่งเขียนร่างใหม่แทนร่างนี้').click();
    assert.ok(await b.amount.isVisible() && await b.go.isDisabled());
    // The pictures come from the worker, which has no part in this test. Its answers and the confirmation are stand-ins.
    const still = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a78cAAAAASUVORK5CYII=';
    await context.route('**/classic-review', (route) => route.fulfill({ json: { status: 'done', review_id: 'seen', needs_motion_review: true,
      scenes: [{ seg: 'one', narration: 'แมวนั่งเก้าอี้เจ้านาย', images: ['data:image/png;base64,' + still] }] } }));
    let answer = null, refusal = '';
    await context.route('**/classic-review/approve', async (route) => {
      await answer;
      await query("UPDATE drafts SET status='ready', error=NULL, draft='{}' WHERE id<>$1", [draft.id]);
      await route.fulfill(refusal ? { status: 409, json: { error: refusal } } : { json: { status: 'ready' } });
    });
    // Two lists show this draft. Whenever the window closes, the one behind it says what is true, after one more read, and
    // the keyboard is still on the draft.
    const asked = [];
    page.on('request', (r) => asked.push(new URL(r.url()).pathname));
    const newest = page.locator('.draft-row').first(), waits = 'ภาพครบแล้ว · รอคุณตรวจ';
    const places = {
      community: { list: '/app/api/community', chip: b.chip, open: row(2).getByRole('button', { name: /^ตรวจ(ภาพและยืนยัน|ร่างและอนุมัติ)$/ }), done: 'รออนุมัติ' },
      create: { list: '/app/api/studio/drafts', chip: newest.locator('.chip'), open: newest.locator('button.draft'), done: 'รอตรวจ' }
    };
    for (const [view, { list, chip, open, done }] of Object.entries(places)) {
      await page.locator(`.nav [data-view=${view}]`).click();
      const confirm = async () => {
        await failed(withReviewNotice('ค่าใช้จ่ายครบเพดานของร่างนี้'));
        await chip.getByText(waits).waitFor();
        await open.click();
        await dialog.getByRole('heading', { name: waits }).waitFor();
        await dialog.getByRole('checkbox', { name: /ดูครบทุกฉากแล้ว/ }).check();
        await dialog.getByRole('button', { name: 'ตรวจครบแล้ว · ส่งไปหน้าตรวจบท' }).click();
      };
      const reads = async (from, want, when) => {
        await page.clock.runFor(60_000);
        for (const place of Object.values(places)) assert.equal(asked.slice(from).filter((path) => path === place.list).length, place.list === list ? want : 0, `${view}, ${when}: ${place.list}`);
      };
      await confirm();
      await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').waitFor();
      assert.equal(await chip.innerText(), waits);
      let from = asked.length;
      await closed();
      await chip.getByText(done).waitFor();
      assert.ok(await open.evaluate((el) => el === document.activeElement), view + ': the keyboard stays on the draft');
      await reads(from, 1, 'closed after the answer');

      // The window is closed while the confirmation is on its way.
      let arrive;
      answer = new Promise((resolve) => { arrive = resolve; });
      await confirm();
      await closed();
      await page.clock.runFor(10_000);
      assert.equal(await chip.innerText(), waits);
      from = asked.length;
      arrive();
      await chip.getByText(done).waitFor();
      await reads(from, 1, 'closed before the answer');

      // Its answer is a refusal, because the pictures were confirmed elsewhere. It has no other place than a message.
      answer = new Promise((resolve) => { arrive = resolve; });
      refusal = 'ร่างเปลี่ยนแล้ว กรุณาเปิดใหม่';
      await confirm();
      await closed();
      arrive();
      await page.getByRole('status').filter({ hasText: refusal }).waitFor();
      await chip.getByText(done).waitFor();
      refusal = '';

      // The list cannot be read when the window closes: the page tries again by itself.
      await confirm();
      await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').waitFor();
      await context.route('**' + list, (route) => route.abort(), { times: 1 });
      await closed();
      await page.clock.runFor(10_000);
      await chip.getByText(done).waitFor();
    }
    await page.locator('.nav [data-view=community]').click();
    await row(2).getByRole('button', { name: 'ตรวจร่างและอนุมัติ' }).waitFor();
    await failed('ผู้ให้บริการตอบไม่สำเร็จ');
    await row(2).locator('summary').first().click();
    assert.equal(await b.chip.innerText(), 'เขียนร่างไม่สำเร็จ');

    // A refusal is shown beside the button.
    await query("INSERT INTO drafts(topic,status) SELECT 'earlier today','ready' FROM generate_series(1,20)");
    await b.tick.check();
    await b.go.click();
    await row(2).getByText('ครบโควตา 20 ร่างต่อวันแล้ว').waitFor();
    assert.ok(!(await b.tick.isChecked()) && await b.go.isDisabled() && await b.amount.isEnabled());
    await query("DELETE FROM drafts WHERE topic='earlier today'");

    // The login ended before the press: nothing was stored, and the card works again after the next login.
    await context.clearCookies();
    await b.tick.check();
    await b.go.click();
    await login();
    await b.amount.waitFor();
    assert.deepEqual([await drafts(), await unsure.count(), await b.amount.isEnabled()], [2, 0, true]);

    // An error of the service is no refusal: it may have stored the press.
    await b.tick.check();
    await loseAnswer('**/redraft', true);
    await b.go.click();
    await row(2).getByText('กำลังเขียนร่าง').waitFor();
    await unsure.waitFor();
    assert.equal(await drafts(), 3);

    // While a draft is written, three lists read themselves again. When the login ends meanwhile, they leave the login page
    // alone, and they are back after it.
    const password = page.getByLabel('รหัสผ่าน');
    for (const [view, there] of [['create', newest], ['working', page.locator('#live')], ['community', row(2).getByText('กำลังเขียนร่าง')]]) {
      await page.locator(`.nav [data-view=${view}]`).click();
      await there.waitFor();
      await context.clearCookies();
      await page.clock.runFor(5000);
      await password.fill('half of it');
      await password.blur();
      await page.clock.runFor(30_000);
      assert.equal(await password.inputValue(), 'half of it', view + ': the login page stays as it is');
      await login();
      await there.waitFor();
    }

    // Rejecting a story also stops its draft, and says the same when its answer is an error.
    await page.clock.runFor(4000);
    await reason(2).fill('ซ้ำกับเรื่องก่อน');
    await loseAnswer('**/reject', true);
    await row(2).getByRole('button', { name: 'ปฏิเสธและหยุดเขียน' }).click();
    await unsure.waitFor();
    await row(2).getByText('ปฏิเสธแล้ว').waitFor();
    assert.equal(await page.getByText('internal error').count(), 0);
    assert.match(await row(2).innerText(), /เหตุผลที่ปฏิเสธ: ซ้ำกับเรื่องก่อน/);
    // Nothing is written any more, so the list reloads only after a press.
    await row(1).locator('summary').click();
    await row(1).getByRole('button', { name: 'ปฏิเสธ' }).click();
    await row(1).getByText('ปฏิเสธแล้ว').waitFor();
    assert.equal((await badge()).trim(), '');
    const sent = provider.posts.length;
    await work(3600);
    assert.equal(provider.posts.length, sent);
    const messages = await page.evaluate(() => window.messages);
    assert.ok(messages.length > 3, 'they were recorded');
    assert.deepEqual(messages.filter((text) => !/[ก-๙]/.test(text)), [], 'the owner reads Thai');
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
