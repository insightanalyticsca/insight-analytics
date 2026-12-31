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
    const release = await page.locator('meta[name="ia-site-version"]').getAttribute('content');
    assert.match(release,/^cf-[0-9a-f]{12}$/);
    const version = await page.evaluate(()=>new Promise(resolve=>{const channel=new MessageChannel(); const timer=setTimeout(()=>resolve(null),3000);channel.port1.onmessage=e=>{clearTimeout(timer);resolve(e.data.version)};navigator.serviceWorker.controller.postMessage({type:'IA_GET_SW_VERSION'},[channel.port2]);}));
    assert.equal(version,release,'Page and active Worker releases differ');
    assert.equal(await page.locator('#sw-update-toast,#pb-force-refresh').count(),0,'False update notification at initial activation');
    const initial = navigations;
    assert.equal(initial,1,'Unexpected navigation during service-worker installation');
    await page.evaluate(() => {
      navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
      navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
    });
    await page.waitForTimeout(2000);
    assert.equal(navigations,initial,'Service-worker controller change triggered a reload');
    assert.equal(await page.locator('#sw-update-toast,#pb-force-refresh').count(),0,'Repeated controllerchange falsely announces an update');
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
    // Two real, deliberate pulls: exactly one navigation per pull, neither
    // a reinstall nor a false "Site updated" prompt.
    for(let n=0;n<2;n++){
      await Promise.all([
        page.waitForNavigation({waitUntil:'load',timeout:60000}),
        page.evaluate(()=>{
          const fire=(type,y)=>{const ev=new Event(type,{bubbles:true,cancelable:true});Object.defineProperty(ev,'touches',{value:type==='touchend'?[]:[{clientY:y}]});document.dispatchEvent(ev);};
          window.scrollTo(0,0);fire('touchstart',10);fire('touchmove',145);fire('touchend',145);
        })
      ]);
      await page.waitForTimeout(1800);
      assert.equal(navigations,initial+n+1,'Unexpected navigation on deliberate refresh');
      assert.equal(await page.locator('#sw-update-toast,#pb-force-refresh').count(),0,'Normal pull-to-refresh falsely announces an update');
    }
    // A real version mismatch is necessary and sufficient. Simulate the
    // handshake only, without changing any production SW or cache.
    await page.evaluate(()=>{
      const container=navigator.serviceWorker;
      const fake={postMessage(msg,ports){ports[0].postMessage({type:'IA_SW_VERSION',version:'test-new-release'});}};
      Object.defineProperty(container,'controller',{configurable:true,get:()=>fake});
      container.dispatchEvent(new Event('controllerchange'));
    });
    await page.locator('#sw-update-toast').waitFor({timeout:5000});
    await page.evaluate(()=>navigator.serviceWorker.dispatchEvent(new Event('controllerchange')));
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#sw-update-toast').count(),1,'New release must be announced once');
    assert.equal(navigations,initial+2,'Verified update triggered automatic navigation');
    await page.waitForSelector('#theme-toggle');
    console.log('PASS: initial activation and repeated controller events stay silent; two deliberate pulls reload once each without an update pill; verified new release announced once.');
    await context.close();
  } finally { await browser.close(); }
})().catch(error => {console.error(error);process.exit(1);});
