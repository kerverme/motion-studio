const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const [base,episode]=process.argv.slice(2);
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
  try{
    for(const [width,height] of [[1280,860],[390,844]]){
      const context=await browser.newContext({viewport:{width,height},permissions:['clipboard-read','clipboard-write']});
      const page=await context.newPage(),errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>{
        const url=new URL(route.request().url());
        if(url.origin!==base || url.pathname.startsWith('/media/'))return route.fulfill({status:204});
        return route.continue();
      });
      const login=await context.request.post(base+'/app/api/login',{headers:{'x-motion-ui':'1'},data:{password:'fixture'}});
      assert.equal(login.status(),200);
      await page.goto(base+'/app#revideo-ready='+episode);
      const dialog=page.getByRole('dialog',{name:'รายละเอียดคลิป'});
      const model=dialog.getByRole('combobox',{name:'สมอง OpenAI สำหรับแคปชัน'});
      await model.waitFor();
      const refresh=dialog.getByRole('button',{name:'อัปเดตรายชื่อโมเดล'});
      await Promise.all([page.waitForResponse(r=>r.url().endsWith('/openai-models?refresh=1')),refresh.click()]);
      await model.selectOption('gpt-7.1-nova');
      const box=await dialog.boundingBox();
      assert.ok(Math.abs(box.x+box.width/2-width/2)<2 && Math.abs(box.y+box.height/2-height/2)<2);
      assert.ok(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      const preview=await dialog.locator('video').boundingBox();
      const editor=await dialog.locator('.caption-editor').boundingBox();
      if(width>700)assert.ok(preview.x+preview.width<=editor.x);
      else assert.ok(preview.y+preview.height<=editor.y);
      await dialog.getByRole('button',{name:width>700?'สร้างแคปชัน Instagram':'สร้างทั้ง 5 ช่อง',exact:true}).dblclick();
      const field=dialog.getByRole('textbox',{name:'แคปชัน Instagram'});
      await page.waitForFunction(()=>document.querySelector('.caption-editor textarea')?.value.includes('ก้าวเล็ก'));
      await field.fill('รูปของฉัน · Instagram');
      await dialog.getByRole('button',{name:'Facebook',exact:true}).click();
      const facebook=dialog.getByRole('textbox',{name:'แคปชัน Facebook'});
      if(width>700)assert.equal(await facebook.inputValue(),'คนเต้นกับหมา');
      else assert.match(await facebook.inputValue(),/สี่ขา/);
      await facebook.fill('เล่าให้เพื่อนฟัง · Facebook');
      await dialog.getByRole('button',{name:'คัดลอก',exact:true}).click();
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'เล่าให้เพื่อนฟัง · Facebook');
      await dialog.getByRole('button',{name:'บันทึกแคปชัน'}).click();
      await dialog.getByText('บันทึกแคปชันแล้ว',{exact:true}).waitFor();
      if(width>700){
        await page.reload();await page.locator('.clip').filter({hasText:'Re:Video'}).click();
        assert.equal(await page.getByRole('textbox',{name:'แคปชัน Instagram'}).inputValue(),'รูปของฉัน · Instagram');
      }
      // Posting from the editor saves the last hand edit before it loads Buffer's channels.
      await dialog.getByRole('button',{name:'Instagram',exact:true}).click();
      await field.fill('ฉบับส่ง Buffer · IG');
      await dialog.getByRole('button',{name:'โพสต์คลิปนี้'}).click();
      await dialog.getByRole('checkbox',{name:/Instagram/}).check();
      await dialog.getByRole('checkbox',{name:/Facebook/}).check();
      assert.equal(await dialog.getByRole('textbox',{name:'ข้อความสำหรับ Instagram'}).inputValue(),'ฉบับส่ง Buffer · IG');
      assert.equal(await dialog.getByRole('textbox',{name:'ข้อความสำหรับ Facebook'}).inputValue(),'เล่าให้เพื่อนฟัง · Facebook');
      await dialog.getByRole('button',{name:'ตรวจทานก่อนโพสต์'}).click();
      await dialog.getByRole('button',{name:'ยืนยันและโพสต์'}).waitFor();
      await page.keyboard.press('Escape');assert.equal(await dialog.count(),0);
      assert.deepEqual(errors,[]);
      await context.close();
    }
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
