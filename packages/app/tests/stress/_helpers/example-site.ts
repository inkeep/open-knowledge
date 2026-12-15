import type { Page } from '@playwright/test';

export async function answerExampleSite(page: Page): Promise<void> {
  await page.context().route('https://example.com/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Link target</title>',
    }),
  );
}
