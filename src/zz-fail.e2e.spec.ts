import { expect, test } from '@playwright/test';

test('deliberately failing e2e test', async ({ page }) => {
  await page.goto('/token-generator');
  await expect(page).toHaveTitle('This title does not exist', { timeout: 3000 });
});
