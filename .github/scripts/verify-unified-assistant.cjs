const {chromium}=require('playwright');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({headless:true});
 try {
  const ctx=await browser.newContext({serviceWorkers:'block',viewport:{width:1280,height:900},locale:'en-US'});
  const page=await ctx.newPage();
  let calls=0;
  await page.route('**/api/groq-proxy',route=>{
    if(route.request().method()!=='POST') return route.continue();
    calls++;return route.fulfill({status:429,contentType:'application/json',headers:{'Retry-After':'30'},body:'{"error":{"message":"Test rate limit"}}'});
  });
  await page.goto(process.env.SITE_URL+'/?verify-unified='+Date.now(),{waitUntil:'domcontentloaded'});
  const button=page.locator('#assistant-btn');
  await button.waitFor();
  assert.equal(await button.count(),1);
  assert.equal(await page.locator('#ai-search-btn').count(),0);
  assert.equal(await button.evaluate(el=>getComputedStyle(el).position),'fixed');
  assert.ok(await button.evaluate(el=>innerHeight-el.getBoundingClientRect().bottom<70),'Assistant not bottom-docked');
  await button.click();
  await page.locator('#assistant-mic').waitFor();
  await page.locator('#assistant-input').fill('Can I see the IT service health dashboard?');
  await page.locator('#assistant-send').click();
  await page.locator('.assistant-page-link').first().waitFor({timeout:15000});
  assert.equal(calls,1,'Rate limit generated duplicate AI requests');
  assert.ok(await page.locator('.assistant-page-link[href="/dashboards/custom-html/its-service-health.html"]').count());
  assert.match(await page.locator('.assistant-message').last().innerText(),/temporarily at capacity/i);
  console.log('PASS: one bottom-right assistant, voice input, grounded search cards, and honest single-request rate-limit fallback.');
  await ctx.close();
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});
