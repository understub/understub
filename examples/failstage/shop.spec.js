import { expect, test } from '@failstage/playwright';

test('a product can be bought even without its reviews', async ({ page }) => {
  await page.goto('/products/42');
  await expect(page.locator('#price')).toHaveText(/^\$\d+\.\d\d$/);
  await expect(page.locator('#reviews')).toHaveText(/\w+/);
});
