import { test, expect } from '@playwright/test';
for (const port of [3100, 3101, 3102]) {
  test('strict CSP and XSS blocking ' + port, async ({ page }) => {
    const response = await page.goto('http://127.0.0.1:' + port);
    expect(response).not.toBeNull();
    const headers = response!.headers();
    const csp = headers['content-security-policy']!;
    expect(csp).toContain("'strict-dynamic'");
    expect(csp).not.toContain("'unsafe-inline'");
    const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(await page.locator('script[nonce]').count()).toBeGreaterThan(0);
    const marked = await page.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = "document.documentElement.setAttribute('data-xss','executed')";
      document.head.appendChild(script);
      return document.documentElement.getAttribute('data-xss');
    });
    expect(marked).toBeNull();
    const next = await page.reload();
    expect(next!.headers()['content-security-policy']).not.toContain("'nonce-" + nonce + "'");
  });
}
