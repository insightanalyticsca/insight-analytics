const {chromium}=require('playwright');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1280,height:820},locale:'en-US',serviceWorkers:'block'});
  const page=await context.newPage();
  const results=[];
  page.on('response',async r=>{
    if(!r.url().includes('/translate')||r.request().method()!=='POST')return;
    try{const req=r.request().postDataJSON();if(req.lang!=='it')return;const d=await r.json();results.push({status:r.status(),sent:Object.keys(req.strings).length,returned:Object.keys(d.translations||{}).length,error:d.error?.message?.slice(0,180)});}catch(e){}
  });
  await page.goto(process.env.SITE_URL+'/?italian-scroll='+Date.now(),{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>typeof window.iaI18nSelect==='function');
  await page.evaluate(()=>{window.iaI18nSetEffect('none');window.iaI18nSelect('it');});
  const keys=['hero.sub','pr.p.1','pr.p.2','sv.p.2','whatwedo.c1.pain','od.p.3','oc.today.body.1'];
  const failures=[];
  for(const key of keys){
    const el=page.locator('[data-i18n="'+key+'"]').first();
    await el.scrollIntoViewIfNeeded();
    try{
      await page.waitForFunction(k=>{
        const e=document.querySelector('[data-i18n="'+k+'"]');
        if(!e)return false;
        const t=document.createElement('template');t.innerHTML=e.dataset.i18nOriginal||'';
        const norm=s=>s.replace(/\s+/g,' ').trim().toLowerCase();
        return norm(t.content.textContent||'')!==norm(e.textContent||'')&&e.textContent.trim().length>8;
      },key,{timeout:45000});
      console.log('PASS Italian body copy:',key,(await el.innerText()).slice(0,100));
    }catch(e){failures.push(key);console.log('FAIL untranslated Italian body copy:',key,JSON.stringify(await page.evaluate(k=>window.iaI18nDebugKeyInfo(k),key)));}
  }
  console.log('Italian request summary:',JSON.stringify(results));
  assert.deepEqual(failures,[],'Untranslated body copy after scrolling');
  await context.close();
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
