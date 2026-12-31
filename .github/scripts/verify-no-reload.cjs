const { chromium } = require('playwright');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext({serviceWorkers: 'allow', viewport: {width:390,height:844}, isMobile:true, hasTouch:true});
    const page = await context.newPage();
    let navigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
    await page.goto(process.env.SITE_URL + '/?verify-reload=' + Date.now(), {waitUntil:'load',timeout:60000});
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, {timeout:60000});
    await page.waitForTimeout(1500);
    const initial = navigations;
    assert.equal(initial,1,'Unexpected navigation during service-worker installation');
    await page.evaluate(() => {
      navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
      navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
    });
    await page.waitForTimeout(2000);
    assert.equal(navigations,initial,'Service-worker controller change triggered a reload');
    // A short pull and a canceled gesture must never reload.
    await page.evaluate(() => {
      const fire = (type,y) => {
        const ev = new Event(type,{bubbles:true,cancelable:true});
        Object.defineProperty(ev,'touches',{value:type==='touchend'||type==='touchcancel'?[]:[{clientY:y}]});
        document.dispatchEvent(ev);
      };
      window.scrollTo(0,0);
      fire('touchstart',10); fire('touchmove',25); fire('touchend',25);
      fire('touchstart',10); fire('touchmove',140); fire('touchcancel',140);
    });
    await page.waitForTimeout(2000);
    assert.equal(navigations,initial,'Short or canceled touch gesture triggered a reload');
    await page.waitForSelector('#theme-toggle');
    console.log('PASS: service worker enabled, first activation and repeated controller changes do not reload; short and canceled gestures do not reload.');
    await context.close();
  } finally { await browser.close(); }
})().catch(error => {console.error(error);process.exit(1);});
