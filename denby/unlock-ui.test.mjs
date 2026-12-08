import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { accessServer } from './access.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
let clock = Date.now();
const server = accessServer({
  origin: 'http://127.0.0.1:18891', upstream: 'http://127.0.0.1:1',
  authorize: async () => ({ sub: 'ui-test', email: 'ui@example.test', exp: Date.now() / 1000 + 3600 }),
  ensureSession: async () => { throw Error('Locked pages must not contact T3'); },
  password: 'test-only-password', setupKey: 'test-only-signing-key', now: () => clock,
});
server.listen(18891, '127.0.0.1');
await once(server, 'listening');
const browser = await chromium.launch();
try {
  await mkdir('ui-screenshots', { recursive: true });
  for (const theme of ['light', 'dark']) {
    for (const width of [320, 393, 1440]) {
      clock += 61_000;
      const page = await browser.newPage({ viewport: { width, height: width < 500 ? 852 : 900 }, colorScheme: theme });
      const failures = [];
      page.on('console', event => { if (event.type() === 'error') failures.push(event.text()); });
      const response = await page.goto('http://127.0.0.1:18891/__access_unlock?next=%2F__setup');
      const policy = response.headers()['content-security-policy'];
      assert.match(policy, /style-src 'nonce-[A-Za-z0-9+/=]+'/);
      assert(!policy.includes('unsafe-inline'));
      assert.match(await page.locator('style').evaluate(element => element.nonce), /^[A-Za-z0-9+/=]+$/);
      const dimensions = await page.locator('#webui-password').evaluate(element => ({
        fontSize: getComputedStyle(element).fontSize,
        height: element.getBoundingClientRect().height,
        fits: document.documentElement.scrollWidth <= innerWidth,
        background: getComputedStyle(document.documentElement).backgroundColor,
        headingFont: getComputedStyle(document.querySelector('h1')).fontFamily,
      }));
      assert.equal(dimensions.fontSize, '16px');
      assert(dimensions.height >= 44);
      assert(dimensions.fits);
      assert(dimensions.headingFont.includes('sans-serif'));
      assert.equal(dimensions.background, theme === 'dark' ? 'rgb(9, 9, 11)' : 'rgb(250, 250, 250)');
      await page.screenshot({ path: 'ui-screenshots/unlock-' + theme + '-' + width + '.png', fullPage: true });
      await page.getByLabel('Password', { exact: true }).fill('incorrect');
      await Promise.all([
        page.waitForNavigation(),
        page.getByRole('button', { name: 'Unlock', exact: true }).click(),
      ]);
      assert.equal(await page.getByRole('alert').textContent(), 'Incorrect password.');
      assert.equal(await page.locator('#webui-password').getAttribute('aria-invalid'), 'true');
      assert(await page.locator('.error').evaluate(element => getComputedStyle(element).borderTopStyle === 'solid'));
      // The expected HTTP 401 for a wrong password can produce a network console error.
      assert(!failures.some(message => /Content Security Policy|Refused to apply inline style/i.test(message)));
      if (width === 393) await page.screenshot({ path: 'ui-screenshots/unlock-error-' + theme + '.png', fullPage: true });
      await page.close();
    }
  }
  console.log('PASS: unlock page layout, light/dark themes, nonce CSP and password error form at mobile and desktop sizes');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
