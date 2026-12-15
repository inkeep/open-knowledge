import type { Page } from '@playwright/test';

export async function recordToasts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = window as unknown as { __okToasts?: string[] };
    store.__okToasts = [];
    const lastText = new WeakMap<Element, string>();
    const read = () => {
      for (const toast of document.querySelectorAll(
        '[data-slot="toast-viewport"] [data-slot="notice-card"]',
      )) {
        const text = toast.textContent?.trim() ?? '';
        if (text === '' || lastText.get(toast) === text) continue;
        lastText.set(toast, text);
        store.__okToasts?.push(text);
      }
    };
    new MutationObserver(read).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    read();
  });
}

export function toastsShown(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const recorded = (window as unknown as { __okToasts?: string[] }).__okToasts;
    if (!recorded) throw new Error('The toast recorder is missing from this page');
    return recorded;
  });
}
