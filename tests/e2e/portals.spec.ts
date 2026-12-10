import { test, expect } from '@playwright/test';
for (const [port, title] of [
  [3100, 'Pide. Aparta. Paga. Recoge.'],
  [3101, 'PIYRE Comercios'],
  [3102, 'PIYRE Administración'],
] as const) {
  test('sandbox portal ' + port, async ({ page }) => {
    await page.goto('http://127.0.0.1:' + port);
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('Sin dinero real');
  });
}
