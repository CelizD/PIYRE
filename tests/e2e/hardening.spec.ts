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
    // A parser-inserted script models an HTML injection. Playwright evaluate runs
    // through DevTools and is not a reliable simulation of an untrusted script.
    const attackUrl = 'http://127.0.0.1:' + port + '/?csp-injection=1';
    await page.route(attackUrl, async (route) => {
      const actual = await route.fetch();
      const html = await actual.text();
      expect(html).toContain('</head>');
      await route.fulfill({
        response: actual,
        body: html.replace(
          '</head>',
          '<script>document.documentElement.setAttribute("data-xss","executed")</script></head>',
        ),
      });
    });
    const injected = await page.goto(attackUrl);
    expect(injected!.headers()['content-security-policy']).toContain("'strict-dynamic'");
    expect(await page.locator('html').getAttribute('data-xss')).toBeNull();
    await page.unroute(attackUrl);
    const next = await page.reload();
    expect(next!.headers()['content-security-policy']).not.toContain("'nonce-" + nonce + "'");
  });
}
