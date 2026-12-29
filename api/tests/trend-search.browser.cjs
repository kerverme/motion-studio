const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const base = process.argv[2];
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
  try {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 860 },
        timezoneId: 'Asia/Bangkok',
      });
      const page = await context.newPage(),
        posts = [],
        errors = [];
      page.setDefaultTimeout(12000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => {
        if (r.url().includes('/studio/trends/') && r.method() === 'POST') posts.push(r.postDataJSON());
      });
      await page.route('**/*', (r) =>
        new URL(r.request().url()).origin === base ? r.continue() : r.abort()
      );
      await page.goto(base + '/app');
      const panel = page.getByRole('form', { name: 'ค้นหาเทรนด์' }),
        query = panel.getByRole('textbox'),
        model = panel.getByRole('combobox');
      await panel.waitFor();
      await query.fill('หาคอนเทน viral ' + width);
      await model.selectOption('gpt-6.1-terra');
      assert.equal(await panel.locator('input:visible').count(), 1);
      assert.equal(await panel.locator('select:visible').count(), 1);
      // The login has ended: the search was not stored. After the password its button can be pressed at once.
      const search = () => panel.evaluate((f) => f.requestSubmit());
      if (width > 700) {
        // Here its first try got lost. It stays the same search, with the same number.
        await page.route('**/trends/refresh', (r) => r.abort(), { times: 1 });
        await search();
        await panel.getByText(/ระบบจะใช้รหัสเดิม/).waitFor();
      }
      await page.route('**/app/api/login', (r) => r.fulfill({ json: { ok: true } }));
      await page.route('**/trends/refresh', (r) => r.fulfill({ status: 401, json: { error: 'unauthorized' } }), {
        times: 1,
      });
      await search();
      await page.getByLabel('รหัสผ่าน').fill('fixture');
      await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
      await panel.getByText('คำสั่งล่าสุดยังไม่ได้ทำ เพราะการเข้าสู่ระบบหมดอายุ กดอีกครั้งได้เลย').waitFor();
      assert.ok(await panel.getByRole('button', { name: 'ค้นหาเทรนด์', exact: true }).isEnabled());
      const earlier = posts.splice(0);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/trends/refresh') && r.ok()),
        panel.evaluate((f) => {
          f.requestSubmit();
          f.requestSubmit();
        }),
      ]);
      assert.equal(await panel.getByRole('button', { name: 'กำลังค้นหาเทรนด์…' }).isDisabled(), true);
      await context.request.post(base + '/fixture/tick/queued');
      await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
      await page.reload();
      await panel.getByRole('button', { name: 'กำลังค้นหาเทรนด์…' }).waitFor();
      await panel.getByText('ผลค้นหาครั้งก่อน', { exact: true }).waitFor();
      assert.equal(await query.inputValue(), 'หาคอนเทน viral ' + width);
      assert.equal(await model.inputValue(), 'gpt-6.1-terra');
      assert.equal(posts.length, 1);
      assert.equal(new Set([...earlier, ...posts].map((p) => p.request_id)).size, width > 700 ? 1 : 2);
      let block = true;
      await page.route('**/trends/current', (r) => {
        if (block) {
          block = false;
          return r.fulfill({ status: 503, body: '{}' });
        }
        return r.continue();
      });
      await panel.getByText(/ตรวจงานเดิมยังไม่สำเร็จ/).waitFor();
      assert.equal(await panel.getByRole('button', { name: 'กำลังค้นหาเทรนด์…' }).isDisabled(), true);
      await context.request.post(base + '/fixture/tick/completed');
      await panel.getByText('ค้นหาเสร็จแล้ว', { exact: true }).waitFor();
      assert.equal(await panel.locator('ol li').count(), 5);
      if (width === 390) {
        await panel.getByText(/ใช้แหล่งจาก OpenAI Web Search/).waitFor();
        assert.match(await panel.textContent(), /Firecrawl ค้นข้อมูลไม่ได้ \(HTTP 403\)/);
        assert.equal(await panel.locator('ol a[href^="https://web.example.com/"]').count(), 5);
      }
      assert.equal(await panel.getByRole('button', { name: 'ค้นหาเทรนด์', exact: true }).isEnabled(), true);
      await page.reload();
      await panel.getByText('ค้นหาเสร็จแล้ว', { exact: true }).waitFor();
      assert.equal(await panel.locator('ol li').count(), 5);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].mode, 'web_top5');
      assert.equal(posts[0].model, 'gpt-6.1-terra');
      assert.ok(await panel.evaluate((f) => f.scrollWidth <= f.clientWidth + 1));
      if (process.env.TOP_FIVE_ARTIFACT_DIR) {
        const fs = require('node:fs'),
          path = require('node:path');
        fs.mkdirSync(process.env.TOP_FIVE_ARTIFACT_DIR, { recursive: true });
        await panel.screenshot({
          path: path.join(process.env.TOP_FIVE_ARTIFACT_DIR, 'top-five-' + width + '.png'),
        });
      }
      await panel.getByRole('button', { name: 'ไอเดียที่ 1', exact: true }).click();
      assert.equal(
        await page.getByRole('textbox', { name: 'หัวข้อเรื่อง', exact: true }).inputValue(),
        'ไอเดียที่ 1'
      );
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
