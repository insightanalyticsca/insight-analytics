const { chromium } = require('playwright');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', serviceWorkers: 'block' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error('Browser error:', error.message); });
    page.on('requestfailed', request => console.error('Request failed:', request.url(), request.failure()?.errorText));
    await page.goto(process.env.SITE_URL + '/?verify=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#theme-toggle');
    await page.waitForFunction(() => ['light','dark'].includes(document.documentElement.dataset.theme));
    const theme = () => page.evaluate(() => ({
      mode: document.documentElement.dataset.theme,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      bg: getComputedStyle(document.body).backgroundColor,
      fg: getComputedStyle(document.body).color,
      rootBg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
    }));
    const before = await theme();
    await page.locator('#theme-toggle').click();
    await page.waitForFunction(mode => document.documentElement.dataset.theme !== mode, before.mode);
    const after = await theme();
    assert.equal(after.mode, before.mode === 'dark' ? 'light' : 'dark');
    assert.equal(after.scheme, after.mode);
    assert.notDeepEqual([after.bg, after.fg, after.rootBg], [before.bg, before.fg, before.rootBg], 'Computed theme palette did not change');
    await page.locator('#theme-toggle').click();
    await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, before.mode);
    console.log('PASS: light/dark toggles change CSS palette and native color scheme.');
    await page.locator('#assistant-btn').click();
    await page.waitForSelector('.assistant-panel.open');
    await page.waitForSelector('#assistant-status.state-ready, #assistant-status.state-live', { timeout: 45000 });
    // Wait for the auto-generated greeting to finish before sending the next turn.
    await page.waitForFunction(() => !document.querySelector('.assistant-message.streaming') && !document.querySelector('#assistant-send').disabled, null, {timeout: 100000});
    const replies = page.locator('.assistant-message');
    const previous = await replies.count();
    await page.locator('#assistant-input').fill('What does Insight Analytics do?');
    const responsePromise = page.waitForResponse(r => r.url().endsWith('/api/groq-proxy') && r.request().method() === 'POST' && r.request().postData()?.includes('What does Insight Analytics do?'), {timeout: 100000});
    await page.locator('#assistant-send').click();
    const response = await responsePromise;
    let aiFailure = null;
    console.log('Assistant live provider:', response.headers()['x-ia-ai-provider'] || 'not reported');
    if (response.status() !== 200) aiFailure = 'AI upstream returned HTTP ' + response.status();
    await page.waitForFunction(n => {
      const nodes = document.querySelectorAll('.assistant-message');
      const last = nodes[nodes.length - 1];
      return nodes.length > n && last && !last.classList.contains('streaming');
    }, previous, {timeout: 100000});
    const lastReply = replies.last();
    if ((await lastReply.getAttribute('class')).includes('error')) aiFailure ||= 'Assistant returned an error';
    if ((await lastReply.locator('.msg-stream').innerText()).trim().length <= 15) aiFailure ||= 'Expected a nonempty actual streamed answer';
    console.log(aiFailure ? 'FAIL: ' + aiFailure : 'PASS: AI assistant completed a real streamed reply.');
    await page.locator('#assistant-close').click();
    await page.locator('.ia-lang-btn').click();
    await page.locator('.ia-lang-item[data-lang="en"]').click();
    await page.waitForFunction(() => document.querySelector('.ia-lang-code')?.textContent.trim() === 'EN');
    const original = await page.locator('h1').first().innerText();
    await page.locator('.ia-lang-btn').click();
    await page.locator('.ia-lang-item[data-lang="fr"]').click();
    await page.waitForFunction(() => document.querySelector('.ia-lang-code')?.textContent.trim() === 'FR');
    await page.waitForFunction(text => document.querySelector('h1')?.innerText.trim() !== text.trim(), original, { timeout: 90000 });
    console.log('PASS: language selector triggers visible French translation.');
    await page.locator('.ia-lang-btn').click();
    await page.locator('.ia-lang-item[data-lang="en"]').click();
    await page.locator('#dashboard-iframe').scrollIntoViewIfNeeded();
    const cases = [
      ['executive','executive-meridian-universal.html'],
      ['retail','executive-operations-universal.html'],
      ['it-ops','its-service-health.html'],
      ['payments','executive-customer-payments.html'],
      ['ebill','executive-ebill-performance.html']
    ];
    for (const [key, file] of cases) {
      await page.locator('.dash-tab[data-dash="' + key + '"]').click();
      await page.waitForFunction(file => {
        const frame = document.querySelector('#dashboard-iframe');
        if (!frame || !frame.src) return false;
        const path = new URL(frame.src);
        const expected = '/dashboards/custom-html/' + file;
        if (path.origin !== location.origin || path.pathname !== expected) return false;
        try {
          const doc = frame.contentDocument;
          const actual = frame.contentWindow.location.pathname;
          return doc && doc.readyState !== 'loading' &&
            (actual === expected || actual === expected.replace(/\.html$/, ''));
        } catch (_) { return false; }
      }, file, {timeout: 30000});
      const frame = page.frameLocator('#dashboard-iframe');
      const charts = frame.locator('.universal-canvas [data-chart-id], .canvas-grid .canvas-tile');
      await charts.first().waitFor({timeout: 45000});
      assert.ok(await charts.count() > 0, key + ': no chart tiles');
      if (key === 'it-ops') {
        // The uptime visual is an HTML data table and ticket visuals are HTML KPI cards.
        const uptime = frame.frameLocator('[data-visual-id="its-uptime"] iframe');
        await uptime.locator('.main-table tbody .svc-row').first().waitFor({timeout: 30000});
        for (const id of ['its-ticket-volume-open', 'its-ticket-volume-close']) {
          const ticket = frame.frameLocator('[data-visual-id="' + id + '"] iframe');
          const value = ticket.locator('.ticket-value');
          await value.waitFor({timeout: 30000});
          assert.match((await value.innerText()).trim(), /\d/, id + ': missing rendered KPI');
        }
      } else {
        await frame.locator('.universal-canvas [data-chart-id] canvas, .universal-canvas [data-chart-id] svg').first().waitFor({timeout: 30000});
      }
      console.log('PASS: ' + key + ' dashboard renders charts from Cloudflare, not GitHub Pages.');
    }
    if (errors.length) console.log('Browser reported errors (review separately):', errors);
    await context.close();
    assert.equal(aiFailure, null, aiFailure || 'AI verification passed');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
