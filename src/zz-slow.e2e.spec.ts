import { test } from '@playwright/test';

test('slow e2e test', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await page.waitForTimeout(60000);
});
