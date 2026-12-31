const {chromium}=require('playwright');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try {
  const ctx=await browser.newContext({serviceWorkers:'block',locale:'en-US'});
  await ctx.addInitScript(()=>{
   localStorage.setItem('ia_translations_v35_%2F_ja',JSON.stringify({
    'dm.h3.1':'<a href="/デモ/市場.html" target="_blank" style="display:none" onclick="return false">ライブ市場ダッシュボード</a>',
    'dm.h3.2':'<a href="/デモ/データベース.html">データベース考古学</a>'
   }));
  });
  const page=await ctx.newPage();
  await page.goto(process.env.SITE_URL+'/?verify-links='+Date.now(),{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>typeof window.iaI18nSelect==='function');
  const original=await page.locator('[data-i18n="dm.h3.1"] a').getAttribute('href');
  const style=await page.locator('[data-i18n="dm.h3.1"] a').getAttribute('style');
  await page.evaluate(()=>{window.iaI18nSetEffect('none');window.iaI18nSelect('ja');});
  await page.waitForFunction(()=>document.querySelector('[data-i18n="dm.h3.1"] a')?.textContent.includes('ライブ市場'),null,{timeout:15000});
  const a=page.locator('[data-i18n="dm.h3.1"] a');
  assert.equal(await a.getAttribute('href'),original);
  assert.equal(await a.getAttribute('style'),style);
  assert.equal(await a.getAttribute('target'),null);
  assert.equal(await a.getAttribute('onclick'),null);
  assert.equal(await page.locator('[data-i18n="dm.h3.2"] a').getAttribute('href'),'/demos/database-archaeology.html');
  assert.equal(await page.locator('a[href="mailto:dev@insight-analytics.ca"]').first().getAttribute('href'),'mailto:dev@insight-analytics.ca');
  console.log('PASS: Japanese labels render while original URL, attributes and email link remain intact, even with deliberately corrupted translation cache.');
  await ctx.close();
 } finally{await browser.close();}
})().catch(err=>{console.error(err);process.exit(1)});
