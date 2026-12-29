const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const [base, episode] = process.argv.slice(2);
(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_BIN || undefined,
  });
  try {
    for (const [width, height] of [
      [1280, 860],
      [390, 844],
    ]) {
      const context = await browser.newContext({
        viewport: { width, height },
        permissions: ['clipboard-read', 'clipboard-write'],
      });
      const page = await context.newPage(),
        errors = [];
      let submissions = 0,
        applications = 0;
      page.on('request', (r) => {
        if (r.method() === 'PATCH' && r.url().endsWith('/captions') && r.postDataJSON()?.apply_batch)
          applications++;
        if (r.method() === 'POST' && r.url().endsWith('/captions/requests')) submissions++;
      });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== base || url.pathname.startsWith('/media/')) return route.fulfill({ status: 204 });
        return route.continue();
      });
      const login = await context.request.post(base + '/app/api/login', {
        headers: { 'x-motion-ui': '1' },
        data: { password: 'fixture' },
      });
      assert.equal(login.status(), 200);
      await page.goto(base + '/app#revideo-ready=' + episode);
      const dialog = page.getByRole('dialog', { name: 'รายละเอียดคลิป' });
      const model = dialog.getByRole('combobox', { name: 'สมอง OpenAI สำหรับแคปชัน' });
      await model.waitFor();
      const refresh = dialog.getByRole('button', { name: 'อัปเดตรายชื่อโมเดล' });
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/openai-models?refresh=1')),
        refresh.click(),
      ]);
      await model.selectOption('gpt-7.1-nova');
      const thai = dialog.getByRole('radio', { name: 'ไทย', exact: true });
      const english = dialog.getByRole('radio', { name: 'English' });
      const field = dialog.getByRole('textbox', { name: 'แคปชัน Instagram' });
      const original = await field.inputValue();
      assert.ok(await thai.isChecked());
      await english.check();
      if (width <= 700) await thai.check();
      assert.equal(await field.inputValue(), original);
      assert.equal(submissions, 0);
      const box = await dialog.boundingBox();
      assert.ok(
        Math.abs(box.x + box.width / 2 - width / 2) < 2 && Math.abs(box.y + box.height / 2 - height / 2) < 2
      );
      assert.ok(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
      const preview = await dialog.locator('video').boundingBox();
      const editor = await dialog.locator('.caption-editor').boundingBox();
      if (width > 700) assert.ok(preview.x + preview.width <= editor.x);
      else assert.ok(preview.y + preview.height <= editor.y);
      // The login has ended: nothing was stored. After the password the button can be pressed at once.
      const write = dialog.getByRole('button', {
        name: width > 700 ? 'สร้างแคปชัน Instagram' : 'สร้างทั้ง 5 ช่อง',
        exact: true,
      });
      await context.clearCookies();
      await write.click();
      await page.getByLabel('รหัสผ่าน').fill('fixture');
      await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
      await dialog.getByText('คำสั่งล่าสุดยังไม่ได้ทำ เพราะการเข้าสู่ระบบหมดอายุ กดอีกครั้งได้เลย').waitFor();
      assert.ok(await write.isEnabled());
      submissions = 0;
      // A queued request must survive a reload while hand edits remain editable.
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/captions/requests') && r.request().method() === 'POST'
        ),
        write.dblclick(),
      ]);
      assert.ok(await english.isDisabled());
      if (width > 700) {
        await field.fill('ฉบับที่ยังเขียนอยู่ #ร่าง');
        await dialog.getByRole('button', { name: 'Facebook', exact: true }).click();
        await dialog.getByRole('textbox', { name: 'แคปชัน Facebook' }).fill('ร่างอีกช่อง #เพื่อน');
        await page.reload();
        // Navigate to the same episode regardless of other fixtures in the library.
        await page.goto(base + '/app?resume=1#revideo-ready=' + episode);
        await dialog.getByRole('button', { name: 'Instagram', exact: true }).click();
        await dialog.getByRole('button', { name: 'ใช้ข้อความนี้' }).waitFor();
        assert.ok(await english.isChecked());
        assert.equal(await field.inputValue(), 'ฉบับที่ยังเขียนอยู่ #ร่าง');
        await dialog.getByRole('button', { name: 'ใช้ข้อความนี้' }).click();
      }
      await page.waitForFunction(
        (sample) => document.querySelector('.caption-editor textarea')?.value.includes(sample),
        width > 700 ? 'four paws' : 'หมาก็เอาด้วย'
      );
      assert.equal(submissions, 1);
      if (width <= 700) {
        // Restore from the server even on a browser without the local draft.
        await page.evaluate(() => localStorage.clear());
        await page.reload();
        await page.goto(base + '/app?batch=1#revideo-ready=' + episode);
        const apply = dialog.getByRole('button', { name: 'ใช้และบันทึกทั้ง 5 ช่อง' });
        await apply.waitFor();
        await dialog.getByText('ที่มาของแท็กในแคปชัน', { exact: true }).waitFor();
        assert.equal(submissions, 1);
        if (process.env.CAPTION_TEST_ARTIFACT_DIR) {
          const fs = require('node:fs'),
            path = require('node:path');
          fs.mkdirSync(process.env.CAPTION_TEST_ARTIFACT_DIR, { recursive: true });
          await dialog
            .locator('.caption-editor')
            .screenshot({ path: path.join(process.env.CAPTION_TEST_ARTIFACT_DIR, 'apply-all.png') });
        }
        await apply.evaluate((b) => {
          b.click();
          b.click();
        });
        await dialog.getByText('ใช้และบันทึกแคปชันแล้ว 5 ช่อง', { exact: true }).waitFor();
        const [eps] = await Promise.all([
          page
            .waitForResponse((r) => r.ok() && r.url().endsWith('/app/api/episodes?tab=ready'))
            .then((r) => r.json()),
          page.goto(base + '/app?applied=1#revideo-ready=' + episode),
        ]);
        await field.waitFor();
        const clip = eps.episodes.find((e) => e.id === episode);
        assert.equal(clip.caption_request_id, null);
        assert.ok(['instagram', 'facebook', 'tiktok', 'twitter', 'youtube'].every((p) => clip.captions[p]));
        assert.match(clip.captions.youtube, /คู่เต้นเป็นน้องหมา/);
        assert.equal(await apply.count(), 0);
        assert.equal(applications, 1);
        assert.equal(submissions, 1);
      }
      if (process.env.CAPTION_TEST_ARTIFACT_DIR) {
        const fs = require('node:fs'),
          path = require('node:path');
        fs.mkdirSync(process.env.CAPTION_TEST_ARTIFACT_DIR, { recursive: true });
        await dialog.locator('.caption-editor').screenshot({
          path: path.join(process.env.CAPTION_TEST_ARTIFACT_DIR, width > 700 ? 'desktop.png' : 'mobile.png'),
        });
      }
      await field.fill('รูปของฉัน · Instagram #เต้นกับหมา');
      await (width > 700 ? thai : english).check();
      assert.equal(await field.inputValue(), 'รูปของฉัน · Instagram #เต้นกับหมา');
      assert.equal(submissions, 1);
      await dialog.getByRole('button', { name: 'Facebook', exact: true }).click();
      const facebook = dialog.getByRole('textbox', { name: 'แคปชัน Facebook' });
      if (width > 700) assert.equal(await facebook.inputValue(), 'ร่างอีกช่อง #เพื่อน');
      else assert.match(await facebook.inputValue(), /คู่เต้น/);
      await facebook.fill('เล่าให้เพื่อนฟัง · Facebook #สี่ขา');
      await dialog.getByRole('button', { name: 'คัดลอก', exact: true }).click();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        'เล่าให้เพื่อนฟัง · Facebook #สี่ขา'
      );
      await dialog.getByRole('button', { name: 'บันทึกแคปชัน' }).click();
      await dialog.getByText('บันทึกแคปชันแล้ว', { exact: true }).waitFor();
      if (width > 700) {
        await page.reload();
        await page.goto(base + '/app?reopen=1#revideo-ready=' + episode);
        await dialog.getByRole('button', { name: 'Instagram', exact: true }).click();
        assert.ok(await thai.isChecked());
        assert.equal(
          await page.getByRole('textbox', { name: 'แคปชัน Instagram' }).inputValue(),
          'รูปของฉัน · Instagram #เต้นกับหมา'
        );
      }
      // Posting from the editor saves the last hand edit before it loads Buffer's channels.
      await dialog.getByRole('button', { name: 'Instagram', exact: true }).click();
      await field.fill('ฉบับส่ง Buffer · IG #คู่เต้น');
      await dialog.getByRole('button', { name: 'โพสต์คลิปนี้' }).click();
      await dialog.getByRole('checkbox', { name: /Instagram/ }).check();
      await dialog.getByRole('checkbox', { name: /Facebook/ }).check();
      assert.equal(
        await dialog.getByRole('textbox', { name: 'ข้อความสำหรับ Instagram' }).inputValue(),
        'ฉบับส่ง Buffer · IG #คู่เต้น'
      );
      assert.equal(
        await dialog.getByRole('textbox', { name: 'ข้อความสำหรับ Facebook' }).inputValue(),
        'เล่าให้เพื่อนฟัง · Facebook #สี่ขา'
      );
      await dialog.getByRole('button', { name: 'ตรวจทานก่อนโพสต์' }).click();
      await dialog.getByRole('button', { name: 'ยืนยันและโพสต์' }).waitFor();
      if (width <= 700) {
        await dialog.getByRole('button', { name: 'ยืนยันและโพสต์' }).click();
        await dialog.getByText('ส่งไป Buffer แล้ว', { exact: true }).waitFor();
      }
      await page.keyboard.press('Escape');
      assert.equal(await dialog.count(), 0);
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
