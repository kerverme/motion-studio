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
      if (!localStorage.getItem('ms.view')) localStorage.setItem('ms.view', 'community');
      window.messages = [];
      new MutationObserver((changes) => {
        for (const c of changes) for (const el of c.addedNodes) if (el.className === 'toast') window.messages.push(el.textContent);
      }).observe(document, { childList: true, subtree: true });
    });
    const page = await context.newPage(), problems = [], asked = [];
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('request', (r) => asked.push(new URL(r.url()).pathname));
    page.on('dialog', (d) => d.accept());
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
    const at = (path) => (url) => url.pathname === path;
    /** The service answers the next request to this address now, but the answer arrives when the returned function is called. */
    let holds = 0;
    const holdAnswer = async (path) => {
      let release, arrived;
      const name = 'hold ' + ++holds;
      const held = new Promise((resolve) => { release = resolve; }), over = new Promise((resolve) => { arrived = resolve; });
      const taken = page.waitForResponse((r) => r.headers()['x-held'] === name), answered = Promise.race([over, taken]);
      for (const waiting of [taken, answered]) waiting.catch(() => {});   // a scene that fails before that shows its own message
      await context.route(at(path), async (route) => {
        const response = await route.fetch();
        arrived();
        await held;
        await route.fulfill({ response, headers: { ...response.headers(), 'x-held': name } });
      }, { times: 1 });
      return { answered, arrive: async () => { release(); await (await taken).finished(); } };
    };
    /** The service stores the next press at this address, but its answer never arrives, or it is an error. */
    const loseAnswer = (url, broken) => context.route(url, async (route) => {
      await route.fetch();
      await (broken ? route.fulfill({ status: 500, json: { error: 'internal error' } }) : route.abort());
    }, { times: 1 });
    const ended = 'คำสั่งล่าสุดยังไม่ได้ทำ เพราะการเข้าสู่ระบบหมดอายุ กดอีกครั้งได้เลย';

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
    // A longer clip has longer answers, which this rest cannot pay for. The service says so, and the draft stays.
    const length = dialog.getByLabel('ความยาวคลิป', { exact: true });
    assert.equal(await length.inputValue(), '60');
    await length.selectOption('180');
    await dialog.getByText('คลิปจบราว 2:25–2:45 นาที · 17–20 ฉาก').waitFor();
    await again.scrollIntoViewIfNeeded();
    await shot('other-length');
    await again.click();
    await page.getByRole('status').filter({ hasText: /เหลือ \$1\.25 .*จึงเขียนใหม่ไม่ได้/ }).waitFor();
    assert.equal(await drafts(), 1);
    await closed();
    for (const status of ['failed', 'ready']) {
      await opened(0.2, status);
      await dialog.getByText(/เหลือ \$0\.20 .*จึงเขียนใหม่ไม่ได้.*Community/).waitFor();
      assert.equal(await again.count(), 0, status);
      await shot('no-rewrite-' + status);
      await closed();
    }

    // The answer to a press is lost, although the service stored it: the page shows what is true and starts nothing twice.
    await b.tick.check();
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
      if (!(await context.cookies()).length) return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      await query("UPDATE drafts SET status='ready', error=NULL, draft='{}' WHERE id<>$1", [draft.id]);
      await route.fulfill(refusal ? { status: 409, json: { error: refusal } } : { json: { status: 'ready' } });
    });
    // Two lists show this draft. Whenever the window closes, the one behind it says what is true, after one more read, and
    // the keyboard is still on the draft.
    const newest = page.locator('.draft-row').first(), waits = 'ภาพครบแล้ว · รอคุณตรวจ';
    const rows = (n) => page.waitForFunction((want) => document.querySelectorAll('.draft-row').length === want, n);
    const places = {
      community: { list: '/app/api/community', chip: b.chip, open: row(2).getByRole('button', { name: /^ตรวจ(ภาพและยืนยัน|ร่างและอนุมัติ)$/ }), done: 'รออนุมัติ',
        thrown: () => b.chip.getByText('ทิ้งร่างแล้ว').waitFor() },
      create: { list: '/app/api/studio/drafts', chip: newest.locator('.chip'), open: newest.locator('button.draft'), done: 'รอตรวจ',
        thrown: () => rows(1) }
    };
    const password = page.getByLabel('รหัสผ่าน'), discard = dialog.getByRole('button', { name: 'ทิ้ง' });
    const confirmation = dialog.getByRole('button', { name: 'ตรวจครบแล้ว · ส่งไปหน้าตรวจบท' });
    /** Does this, and waits until the list with this button was built again. */
    const rebuilt = async (button, step) => {
      await button.evaluate((el) => { el.dataset.before = 'yes'; });
      await step();
      const built = button.and(page.locator(':not([data-before])'));
      await built.waitFor();
      return built;
    };
    const closedOn = async (button) => (await rebuilt(button, closed)).evaluate((el) => el === document.activeElement);
    /** The keyboard is in the open window. */
    const inWindow = () => page.waitForFunction(() => document.activeElement.closest('.drawer'));
    const go = (view) => page.locator(`.nav [data-view=${view}]`).click();
    /** The window with the pictures, opened from the list of this view. */
    const look = async ({ chip, open }) => {
      await failed(withReviewNotice('ค่าใช้จ่ายครบเพดานของร่างนี้'));
      await chip.getByText(waits).waitFor();
      await open.click();
      await dialog.getByRole('heading', { name: waits }).waitFor();
      await dialog.getByRole('checkbox', { name: /ดูครบทุกฉากแล้ว/ }).check();
    };
    for (const [view, place] of Object.entries(places)) {
      const { list, chip, open, done, thrown } = place;
      await go(view);
      const confirm = async () => { await look(place); await confirmation.click(); };
      // One read is enough. The page's own timer may fall into it, which makes three at most. After that the page is quiet.
      const readOnce = async (from, when) => {
        await page.waitForFunction(() => !S.commBusy && !S.studioBusy);
        await page.clock.runFor(60_000);
        for (const other of Object.values(places)) {
          const times = asked.slice(from).filter((path) => path === other.list).length;
          assert.ok(other.list === list ? times >= 1 && times <= 3 : !times, `${view}, ${when}: ${other.list} was read ${times} times`);
        }
      };
      await confirm();
      await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').waitFor();
      assert.equal(await chip.innerText(), waits);
      let from = asked.length;
      assert.ok(await closedOn(open), view + ': the keyboard stays on the draft');
      assert.equal(await chip.innerText(), done);
      await readOnce(from, 'closed after the answer');

      // The window is closed while the confirmation is on its way.
      let arrive;
      answer = new Promise((resolve) => { arrive = resolve; });
      await confirm();
      const read = page.waitForResponse((r) => at(list)(new URL(r.url())));
      await closed();
      await (await read).finished();
      await page.clock.runFor(10_000);
      assert.equal(await chip.innerText(), waits);
      from = asked.length;
      arrive();
      await chip.getByText(done).waitFor();
      await readOnce(from, 'closed before the answer');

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
      await context.route(at(list), (route) => route.abort(), { times: 2 });
      await closed();
      await page.clock.runFor(15_000);
      await chip.getByText(done).waitFor();

      // The same after the owner has thrown the draft away in its window.
      await look(place);
      from = asked.length;
      await discard.click();
      await thrown();
      await readOnce(from, 'thrown away');
      await look(place);
      await context.route(at(list), (route) => route.abort(), { times: 2 });
      await discard.click();
      await dialog.waitFor({ state: 'detached' });
      await page.clock.runFor(15_000);
      await thrown();

      // The login ends while the window is open. The login page lies over it, and meanwhile nothing is read or built again.
      // After the password the owner goes on where they were.
      const ticked = dialog.getByRole('checkbox', { name: /ดูครบทุกฉากแล้ว/ });
      for (const press of [discard, confirmation]) {
        await look(place);
        await context.clearCookies();
        await press.click();
        await page.getByText('สิ่งที่พิมพ์ไว้ยังอยู่').waitFor();
        assert.ok(await password.evaluate((el) => el === document.activeElement), 'the password can be typed at once');
        assert.deepEqual(await page.locator('.login').evaluate((el) => {
          const { left, top, width, height } = el.getBoundingClientRect(), [, , , see = '1'] = getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
          return [left, top, width >= innerWidth, height >= innerHeight, see];
        }), [0, 0, true, true, '1'], 'nothing of the page can be seen');
        await password.fill('half of it');
        from = asked.length;
        await password.press('Escape');
        await password.press('Tab');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => !!document.activeElement.closest('.drawer, #root')), false, 'nothing under the login page can be reached');
        await page.clock.runFor(30_000);
        assert.deepEqual([await password.inputValue(), asked.slice(from)], ['half of it', []], view + ': the login page stays as it is');
        if (press === discard) await shot('login-' + view);
        else {
          // A wrong password opens nothing.
          await password.fill('wrong');
          await password.press('Enter');
          await page.getByText('รหัสผ่านไม่ถูกต้อง').waitFor();
          await page.keyboard.press('Escape');
          assert.ok(await password.evaluate((el) => el === document.activeElement && !el.value), 'the password can be typed again');
        }
        await password.fill('test-only');
        await password.press('Enter');
        await password.waitFor({ state: 'detached' });
        await inWindow();
        await page.keyboard.press('Enter');   // once too often: the button that was pressed before is not pressed again
        assert.ok(await ticked.isChecked(), view + ': the window is as it was');
        assert.deepEqual(asked.slice(from).filter((path) => /discard|approve/.test(path)), [], view + ': nothing was ordered');
        await press.click();
        if (press === discard) await thrown();
        else {
          await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').waitFor();
          await closed();
          await chip.getByText(done).waitFor();
        }
      }
    }

    // In the list of drafts another window is open when the answer to a confirmation arrives and the rows are built again.
    const below = page.locator('.draft-row').nth(1).locator('button.draft'), drafted = places.create;
    let late;
    answer = new Promise((resolve) => { late = resolve; });
    await look(drafted);
    await confirmation.click();
    await closed();
    await page.clock.runFor(1000);
    await below.click();
    await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').waitFor();
    late();
    await drafted.chip.getByText(drafted.done).waitFor();
    assert.ok(await closedOn(below), 'the keyboard is on the draft of the last window');

    // The answers to two reads come in the wrong order. The older one has no say.
    await look(drafted);
    await closed();
    await page.clock.runFor(1000);
    let old = await holdAnswer(drafted.list);
    await below.click();
    await closed();
    await old.answered;
    await drafted.open.click();
    await discard.click();
    await drafted.thrown();
    await old.arrive();
    await page.clock.runFor(1000);
    assert.equal(await page.locator('.draft-row').count(), 1, 'the older answer replaces nothing');
    await look(drafted);
    // The other way round: a press reads the whole tab, and a window is closed before that has arrived.
    old = await holdAnswer(drafted.list);
    const rest = await holdAnswer('/app/api/studio/characters');
    await discard.click();
    await Promise.all([old.answered, rest.answered]);
    await query("UPDATE drafts SET status='ready', draft='{}' WHERE id<>$1", [draft.id]);
    await below.click();
    await closed();
    await drafted.chip.getByText(drafted.done).waitFor();
    await rest.arrive();
    await rebuilt(drafted.open, old.arrive);
    await rows(2);

    // A press takes its time. Its window was closed meanwhile, and the owner types in another one when the answer arrives.
    const title = dialog.getByLabel('ชื่อคลิป'), save = dialog.getByRole('button', { name: 'บันทึกการแก้ไข' });
    await look(drafted);
    const { id: newestDraft } = (await query('SELECT id FROM drafts WHERE id<>$1', [draft.id])).rows[0];
    let send;
    const onItsWay = new Promise((resolve) => { send = resolve; });
    await context.route(at(`/app/api/studio/drafts/${newestDraft}/discard`), async (route) => { await onItsWay; await route.continue(); }, { times: 1 });
    await discard.click();
    await closed();
    await below.click();
    await title.fill('แมวครอง');
    await rebuilt(drafted.open, async () => send());
    await drafted.thrown();
    // Keys of the Latin layout: other letters would be put at the caret, wherever the keyboard is.
    await page.keyboard.type(' 24');
    assert.equal(await title.inputValue(), 'แมวครอง 24', 'the keyboard stays in the open window');

    // A read in the background finds that the login has ended. After the password the owner types on in the same field.
    const ask = (path) => page.evaluate((path) => { api(path).catch(() => {}); }, path);
    const expire = async () => { await context.clearCookies(); await ask('/app/api/working'); await password.waitFor(); };
    await expire();
    await login();
    await inWindow();
    await page.keyboard.type(' 7');
    assert.equal(await title.inputValue(), 'แมวครอง 24 7');

    // The login ends before this text is saved. It is still there after the password, and the same button saves it.
    // Saving needs a complete draft, so the answer is a stand-in.
    const stored = [];
    await context.route(at('/app/api/studio/drafts/' + draft.id), async (route) => {
      if (route.request().method() !== 'PATCH' || !(await context.cookies()).length) return route.fallback();
      stored.push(route.request().postDataJSON().title_th);
      await route.fulfill({ json: { estimated_credits: 1 } });
    });
    await context.clearCookies();
    await save.press('Enter');
    await password.waitFor();
    await page.keyboard.type('test-only');
    await page.keyboard.press('Enter');
    await password.waitFor({ state: 'detached' });
    await inWindow();
    await page.keyboard.press('Enter');   // once too often: it presses nothing
    await dialog.getByText(ended).waitFor();
    assert.deepEqual([await title.inputValue(), stored], ['แมวครอง 24 7', []]);
    await save.click();
    await page.getByRole('status').filter({ hasText: 'บันทึกแล้ว' }).waitFor();
    assert.deepEqual(stored, ['แมวครอง 24 7']);
    await closed();

    // Three answers arrive just after the password. Two are refusals from before it: the read is asked again, but not the
    // password, and the order is the owner's to repeat, which a message says. The third one belongs to a window that was closed:
    // the list is built again, and the window in front stays as it is.
    await look(drafted);
    const thrownAway = await holdAnswer(`/app/api/studio/drafts/${newestDraft}/discard`), refused = await holdAnswer('/app/api/working');
    await discard.click();
    await thrownAway.answered;
    await closed();
    await drafted.thrown();
    await drafted.open.click();
    await title.fill('แมวครอง');
    await context.clearCookies();
    await ask('/app/api/working');
    await refused.answered;
    const unsent = await holdAnswer('/app/api/studio/remove');
    await page.evaluate(() => { api('/app/api/studio/remove', { method: 'POST', body: '{}' }).catch((x) => toast(x.message)); });
    await unsent.answered;
    await ask('/app/api/studio/status');
    await login();
    await password.waitFor({ state: 'detached' });
    await unsent.arrive();
    await page.getByRole('status').filter({ hasText: ended }).waitFor();
    const askedAgain = page.waitForRequest((r) => at('/app/api/working')(new URL(r.url())));
    await refused.arrive();
    await askedAgain;
    await rebuilt(drafted.open, thrownAway.arrive);
    await page.keyboard.type(' 24');
    assert.deepEqual([await password.count(), await title.inputValue()], [0, 'แมวครอง 24']);
    await closed();
    await query("UPDATE drafts SET status='ready', draft='{}' WHERE id=$1", [newestDraft]);

    // A window that opens under the login page waits there like the others. After the password the keyboard is in it, although
    // the owner had typed in the tab before. However often Enter is pressed, the password is sent once: five wrong ones lock the login.
    await page.getByLabel('หัวข้อเรื่อง').focus();
    await expire();
    await page.evaluate((id) => { openDraft(id); }, draft.id);
    await dialog.waitFor();
    assert.ok(await password.evaluate((el) => el === document.activeElement), 'the keyboard stays on the login page');
    const accepted = await holdAnswer('/app/api/login'), tries = asked.length;
    await password.fill('test-only');
    for (let n = 0; n < 3; n++) await password.press('Enter');
    await accepted.answered;
    assert.deepEqual(asked.slice(tries), ['/app/api/login']);
    await accepted.arrive();
    await password.waitFor({ state: 'detached' });
    await inWindow();
    await title.fill('แมวครอง 24');
    await closed();

    // The answer to a press arrives under the login page. Its window closes there, and nothing is read before the password.
    await look(drafted);
    const under = await holdAnswer(`/app/api/studio/drafts/${newestDraft}/discard`);
    await discard.click();
    await under.answered;
    await expire();
    await password.fill('half of it');
    const quiet = asked.length;
    await under.arrive();
    await dialog.waitFor({ state: 'detached' });
    await page.clock.runFor(1000);
    assert.deepEqual([await password.inputValue(), asked.slice(quiet)], ['half of it', []]);
    assert.ok(await password.evaluate((el) => el === document.activeElement), 'the keyboard stays on the login page');
    await login();
    await drafted.thrown();
    await query("UPDATE drafts SET status='ready', draft='{}' WHERE id=$1", [newestDraft]);

    // Several drafts are deleted at once. The list is built again meanwhile, and the button must not stay grey.
    await query("INSERT INTO drafts(topic,status) VALUES('หนึ่ง','failed'),('สอง','failed'),('สาม','failed')");
    await go('create');
    const several = (disabled) => page.getByRole('button', { name: 'ลบที่เลือก (2)', disabled });
    const third = page.locator('button.draft').filter({ hasText: 'สาม' });
    for (const name of ['หนึ่ง', 'สอง']) await page.getByRole('checkbox', { name: 'เลือก ' + name }).check();
    let fail;
    const failing = new Promise((resolve) => { fail = resolve; });
    await context.route(at('/app/api/studio/remove'), async (route) => { await failing; await route.fulfill({ status: 500, json: { error: 'ลบไม่สำเร็จ' } }); }, { times: 1 });
    await several(false).click();
    await third.click();
    assert.ok(await closedOn(third));
    await several(true).waitFor();
    fail();
    await page.getByRole('status').filter({ hasText: 'ลบไม่สำเร็จ' }).waitFor();
    await several(false).waitFor();
    await page.getByRole('button', { name: 'ลบ สาม' }).click();
    await third.waitFor({ state: 'detached' });
    await several(false).click();
    await page.getByRole('status').filter({ hasText: 'ลบแล้ว 2 รายการ' }).waitFor();
    await query('DELETE FROM drafts WHERE removed_at IS NOT NULL');

    // Every other tab is read again when its window closes after a press: this clip has left the list.
    await query(`WITH clip AS (INSERT INTO episodes(topic,title_th) VALUES('แมว','แมวเป็นเจ้านาย') RETURNING id)
      INSERT INTO publication_handoffs(episode_id,files) SELECT id, '[{"name":"clip.mp4","url":"https://clips.test/clip.mp4"}]' FROM clip`);
    await go('ready');
    await page.getByRole('button', { name: /^เปิด .*แมวเป็นเจ้านาย$/ }).click();
    await expire();
    await login();
    await inWindow();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await page.evaluate(() => !!document.activeElement.closest('.drawer')), 'the keyboard stays in the window');
    await dialog.getByRole('button', { name: 'ย้ายไปเสร็จแล้ว' }).click();
    await page.getByText('ยังไม่มีคลิปรอโพสต์').waitFor();
    await go('community');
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

    // The login ended before the press: nothing was stored. After the password the card is as it was, but it asks for the tick again.
    await b.amount.fill('4.5');
    await reason(2).fill('ไม่ใช่ตอนนี้');
    for (const [name, press] of [['redraft', async () => { await b.tick.check(); await b.go.click(); }], ['reject', () => row(2).getByRole('button', { name: 'ปฏิเสธ' }).click()]]) {
      await context.clearCookies();
      const from = asked.length;
      await press();
      await password.waitFor();
      await page.waitForTimeout(200);
      assert.deepEqual([asked.slice(from), await unsure.count()], [[`/app/api/community/${second}/${name}`], 0]);
      await login();
      await password.waitFor({ state: 'detached' });
      assert.deepEqual([await drafts(), await b.amount.inputValue(), await b.amount.isEnabled(), await b.tick.isChecked(), await reason(2).inputValue()],
        [2, '4.5', true, false, 'ไม่ใช่ตอนนี้']);
      await row(2).getByText(ended).waitFor();
    }
    await b.amount.fill('5');

    // An error of the service is no refusal: it may have stored the press.
    await b.tick.check();
    await loseAnswer('**/redraft', true);
    await b.go.click();
    await row(2).getByText('กำลังเขียนร่าง').waitFor();
    await unsure.waitFor();
    assert.equal(await drafts(), 3);

    // The answer of a tab arrives after the owner has logged out. It leaves the login page alone.
    const tabs = { create: '/app/api/studio/drafts', text_video: '/app/api/text-video/plans', ugc: '/app/api/ugc/drafts', product_trends: '/app/api/product-trends',
      ready: '/app/api/episodes', used: '/app/api/episodes', working: '/app/api/working', analytics: '/app/api/analytics', community: '/app/api/community' };
    assert.deepEqual(Object.keys(tabs).sort(), (await page.locator('.nav [data-view]').evaluateAll((all) => all.map((el) => el.dataset.view))).sort());
    const shown = (view) => page.locator(`.nav [data-view=${view}][aria-current=page]`).waitFor();
    for (const [view, list] of Object.entries(tabs)) {
      const slow = await holdAnswer(list);
      await go(view);
      await slow.answered;
      await page.getByRole('button', { name: /^ออก(จากระบบ)?$/ }).click();
      await password.fill('half of it');
      await password.blur();
      await slow.arrive();
      await page.clock.runFor(1000);
      assert.deepEqual([await password.inputValue(), await page.locator('main').count(), await page.getByText('หมดอายุ').count()], ['half of it', 0, 0], view + ': nothing of the page is left but the login');
      await login();
      await shown(view);
      await page.getByRole('button', { name: /^ออก(จากระบบ)?$/ }).click();
      await login();
      await shown(view);

      // The login has ended when the owner presses something in this tab. After the password the tab is as it was.
      const kept = page.locator(view === 'community' ? 'details.panel' : 'main').first();
      await kept.evaluate((el) => { el.dataset.before = 'yes'; });
      await context.clearCookies();
      await page.evaluate(() => { api('/app/api/studio/remove', { method: 'POST', body: '{}' }).catch(() => {}); });
      await page.getByText('สิ่งที่พิมพ์ไว้ยังอยู่').waitFor();
      await login();
      await password.waitFor({ state: 'detached' });
      assert.ok(await kept.evaluate((el) => el.dataset.before === 'yes'), view + ': the tab is as it was');

      // It has ended when the owner presses this tab in the menu. The tab is shown after the password, without another press.
      await go(view === 'used' ? 'ready' : 'used');
      await shown(view === 'used' ? 'ready' : 'used');
      await context.clearCookies();
      await go(view);
      await login();
      await shown(view);
      if (!['create', 'text_video', 'working', 'community'].includes(view)) continue;

      // This tab reads its list again by itself. It stops when the login ends, and goes on after the next one.
      const from = asked.length;
      await page.clock.runFor(10_000);
      assert.ok(asked.slice(from).includes(list), view);
      const beside = view === 'working' ? await holdAnswer('/app/api/episodes') : null;
      await context.clearCookies();
      await page.clock.runFor(5000);
      await password.fill('half of it');
      await password.blur();
      await beside?.arrive();
      const rest = asked.length;
      await page.clock.runFor(30_000);
      assert.deepEqual([await password.inputValue(), asked.slice(rest)], ['half of it', []], view + ': the login page stays as it is, and nothing is asked');
      const goesOn = page.waitForRequest((r) => at(list)(new URL(r.url())));
      await login();
      await goesOn;
      await page.waitForTimeout(200);
      const times = asked.slice(rest).filter((path) => path === list).length;
      assert.ok(times <= 2, `${view}: ${times} reads after the password`);
    }

    // Enter in the field of a form sends the order. After the password the keyboard is not there, so one Enter too many sends nothing.
    await go('product_trends');
    const product = page.getByLabel('ชื่อสินค้าหรือหมวด (เว้นว่างเพื่อสำรวจทุกหมวด)');
    await product.fill('รองเท้า');
    const search = [];
    await context.route(at(tabs.product_trends), (route) => { search.push(route.request().method()); return route.fulfill({ status: 503, json: { error: 'ยังค้นไม่ได้' } }); });
    await expire();
    await password.fill('test-only');
    await password.press('Enter');
    await password.waitFor({ state: 'detached' });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.deepEqual([await product.inputValue(), search], ['รองเท้า', []]);
    await product.press('Enter');
    await page.getByText('ยังค้นไม่ได้').waitFor();
    assert.deepEqual(search, ['POST']);
    await context.unroute(at(tabs.product_trends));

    // The read that goes on after the password fails, and so does the first one in a new tab of the browser. The page tries
    // again by itself.
    const failsOnce = (where, view = 'working') => where.route(at(tabs[view]), (route) => route.fulfill({ status: 503, json: { error: 'ระบบกำลังเริ่มใหม่' } }), { times: 1 });
    await go('working');
    await shown('working');
    await context.clearCookies();
    await page.clock.runFor(5000);
    await failsOnce(page);
    await login();
    await page.getByRole('status').filter({ hasText: 'ระบบกำลังเริ่มใหม่' }).waitFor();
    const next = page.waitForRequest((r) => at(tabs.working)(new URL(r.url())));
    await page.clock.runFor(5000);
    await next;
    const other = await context.newPage();
    await failsOnce(other);
    await other.goto(origin + '/app');
    await other.locator('.nav [data-view=working][aria-current=page]').waitFor();
    await other.close();
    // Nothing reads the other tabs again. Without a tab that could stay, a button does, and the menu is there.
    await go('ready');
    await shown('ready');
    await page.getByRole('button', { name: /^ออก(จากระบบ)?$/ }).click();
    await password.waitFor();
    await failsOnce(page, 'ready');
    await login();
    await page.getByText('อ่านหน้านี้ไม่สำเร็จ · ระบบกำลังเริ่มใหม่').waitFor();
    await shown('ready');
    await shot('first-read-failed');
    const oncemore = page.getByRole('button', { name: 'ลองอีกครั้ง' });
    await oncemore.click();
    await oncemore.waitFor({ state: 'detached' });
    await shown('ready');

    // The answers of these tabs take longer than the time to their next read. Each is shown all the same, unless a newer one
    // was there before it.
    const texts = ['อ่านครั้งแรก', 'อ่านครั้งที่สอง', 'อ่านครั้งที่สาม'];
    for (const [view, change] of [['working', "UPDATE drafts SET topic=$1 WHERE status IN ('queued','researching','writing')"],
      ['community', `UPDATE community_winners SET payload=jsonb_set(payload,'{winner,nickname}',to_jsonb($1::text)) WHERE id='${second}'`]]) {
      const inHand = [], reads = at(tabs[view]), hold = async (route) => {
        const response = await route.fetch(), body = await response.text(), read = texts.findLastIndex((text) => body.includes(text));
        await new Promise((arrive) => inHand.push({ read, arrive }));
        await route.fulfill({ response, headers: { ...response.headers(), 'x-read': String(read) } });
      };
      await go('used');
      await shown('used');
      await context.route(reads, hold);
      for (const read of texts.keys()) {
        await query(change, [texts[read]]);
        if (!read) await go(view);
        for (const until = Date.now() + 30_000; !inHand.some((answer) => answer.read === read);) {
          assert.ok(Date.now() < until, view + ': the tab is read again');
          await page.clock.runFor(500);
        }
      }
      const says = (read) => page.locator('main').getByText(texts[read]).first();
      for (const read of [0, 2, 1]) {
        const taken = page.waitForResponse((r) => r.headers()['x-read'] === String(read));
        inHand.find((answer) => answer.read === read).arrive();
        await (await taken).finished();
        if (read !== 1) await says(read).waitFor();
      }
      await page.clock.runFor(1000);
      assert.equal(await says(1).count(), 0, view + ': an older answer replaces nothing');
      await context.unroute(reads, hold);
      for (const { arrive } of inHand) arrive();
    }

    // The timer of a tab had asked before the owner left it. The answer has no say in the next tab, which waits for its own.
    await go('working');
    await shown('working');
    const left = await holdAnswer(tabs.working), entered = await holdAnswer(tabs.product_trends);
    await page.clock.runFor(2000);
    await left.answered;
    await go('product_trends');
    await entered.answered;
    await left.arrive();
    await page.clock.runFor(1000);
    assert.equal(await page.locator('.nav [data-view=product_trends][aria-current=page]').count(), 0, 'nothing was drawn');
    await entered.arrive();
    await shown('product_trends');

    // The window of a draft that is being written goes on after the password, without a press.
    await go('community');
    await row(2).getByRole('button', { name: 'เปิดร่าง' }).click();
    await dialog.getByText('เพดานค่าใช้จ่าย', { exact: true }).waitFor();
    await context.clearCookies();
    await page.clock.runFor(5000);
    await password.waitFor();
    await query("UPDATE drafts SET topic='เรื่องที่เปลี่ยนไประหว่างนั้น' WHERE status IN ('queued','researching','writing')");
    await login();
    await dialog.getByText('เรื่องที่เปลี่ยนไประหว่างนั้น').first().waitFor();
    assert.equal(await dialog.getByText(ended).count(), 0);
    await closed();
    await row(2).getByText('กำลังเขียนร่าง').waitFor();

    // The confirmation of a paid clip is a layer of its own. It makes way for the login page.
    await context.route(at('/app/api/studio/remove'), (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }), { times: 1 });
    await page.evaluate(() => tvConfirmQuote({ expires_at: new Date(Date.now() + 60_000).toISOString() }, [], { approve: () => api('/app/api/studio/remove', { method: 'POST', body: '{}' }) }));
    await page.getByRole('button', { name: 'อนุมัติและส่งผลิต' }).click();
    await login();
    await shown('community');

    // The window of a clip asks for its state every few seconds, and a button there waits for that answer. The login has ended:
    // the question goes on after the password, but the button is the owner's to press again, and the window says so.
    const clip = '/app/api/creative/jobs/a-clip', orders = [];
    await context.route((url) => url.pathname.startsWith(clip), (route) => {
      if (route.request().method() === 'POST') orders.push(new URL(route.request().url()).pathname);
      return route.fulfill({ json: { status: 'FAILED', assets: [], tracking: { phase: 'failed', title: 'หยุดที่ฉากสาม', detail: 'ทำต่อได้', action: 'retry', completed_scenes: 2, total_scenes: 3 } } });
    });
    await page.evaluate(() => { drawer(({ body }) => { const box = h('section', {}); body.append(box); lemoJobTracker(box, { job_id: 'a-clip' }, () => {}); }, true); });
    const goOnWithClip = dialog.getByRole('button', { name: 'ทำต่อจากจุดที่บันทึกไว้' });
    await goOnWithClip.waitFor();
    await context.clearCookies();
    const question = await holdAnswer(clip);
    await page.clock.runFor(4000);
    await question.answered;
    await goOnWithClip.click();
    await question.arrive();
    const askedOn = page.waitForResponse((r) => at(clip)(new URL(r.url())));
    await login();
    await askedOn;
    await page.waitForTimeout(200);
    assert.deepEqual(orders, []);
    await dialog.getByText(ended).waitFor();
    // The same words when the press itself is refused: nothing about it is unknown.
    await context.route(at(clip + '/retry'), (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }), { times: 1 });
    await goOnWithClip.click();
    await login();
    await dialog.getByText(ended).waitFor();
    assert.deepEqual(orders, []);
    await goOnWithClip.click();
    await dialog.getByText(ended).waitFor({ state: 'hidden' });
    await page.waitForTimeout(200);
    assert.deepEqual(orders, [clip + '/retry']);
    await closed();

    // An old UGC clip plays in a layer that nothing can lie over. Its answer arrives under the login page: it opens after the password.
    const film = '00000000-0000-4000-8000-000000000078', player = page.locator('dialog[open]');
    await context.route((url) => /\/ugc\/drafts\/[0-9a-f-]{36}$/.test(url.pathname), async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), history: [{ id: film, created_at: '2026-12-01T03:00:00Z', status: 'READY_TO_POST' }] } });
    });
    let arrive;
    const slow = new Promise((resolve) => { arrive = resolve; });
    await context.route(at('/app/api/ugc/jobs/' + film), async (route) => { await slow; await route.fulfill({ json: { id: film, video: '/none.mp4', download: '/none.mp4' } }); });
    await go('ugc');
    await page.getByRole('button', { name: 'สร้างร่างสินค้า' }).click();
    const made = page.locator('main details', { hasText: 'คลิปที่เคยผลิต' });
    await made.locator('summary').click();
    await made.getByRole('button').click();
    await expire();
    const filmAnswer = page.waitForResponse((r) => r.url().endsWith(film));
    arrive();
    await (await filmAnswer).finished();
    await page.waitForTimeout(100);
    assert.equal(await player.count(), 0, 'the password can be typed');
    await login();
    await player.getByRole('button', { name: 'ปิด' }).click();
    await go('community');
    await shown('community');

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

    // The next winner is written, and then ordered again as a longer clip. The story, its wishes and its maximum stay.
    const latest = await arrives('3'), c = part(3);
    await go('used');
    await go('community');
    await c.tick.check();
    await c.go.click();
    await row(3).getByText('กำลังเขียนร่าง').waitFor();
    await work();
    await query("UPDATE planner_spend_requests SET state='settled', actual_usd=0.1");
    const written = (await query("UPDATE drafts SET status='ready', draft='{}', note='เล่าให้อบอุ่น' WHERE community_id=$1 RETURNING id, note, research_job_id", [latest])).rows[0];
    await page.evaluate((id) => openDraft(id), written.id);
    await dialog.getByText('สั่งเขียนใหม่พร้อมคำแนะนำ').click();
    await dialog.getByPlaceholder(/^อยากให้แก้อะไร/).fill('  ');
    await length.selectOption('120');
    await again.click();
    await page.getByRole('status').filter({ hasText: 'เริ่มเขียนใหม่' }).waitFor();
    const { id: longer, ...kept } = (await query('SELECT id, note, research_job_id, target_seconds FROM drafts WHERE parent_id=$1', [written.id])).rows[0];
    assert.deepEqual(kept, { note: written.note, research_job_id: written.research_job_id, target_seconds: 120 });
    assert.equal((await query('SELECT draft_id FROM community_winners WHERE id=$1', [latest])).rows[0].draft_id, longer);
    await work();
    assert.match(provider.posts.at(-1).instructions, /vertical video, 105–128 seconds/);
    assert.match(provider.posts.at(-2).instructions, /vertical video, 45–75 seconds/);
    const messages = await page.evaluate(() => window.messages);
    assert.ok(messages.length > 3, 'they were recorded');
    assert.deepEqual(messages.filter((text) => !/[ก-๙]/.test(text)), [], 'the owner reads Thai');
    assert.equal(messages.filter((text) => text.includes('การเข้าสู่ระบบหมดอายุ')).length, 1, 'the login page says it, except to the press whose answer came after it');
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
