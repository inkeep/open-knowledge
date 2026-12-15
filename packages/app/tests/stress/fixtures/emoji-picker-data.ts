import type { Page } from '@playwright/test';

const emojiDataUrl = 'https://cdn.jsdelivr.net/npm/emojibase-data@latest/en';

export async function stubEmojiPickerData(page: Page): Promise<void> {
  await page.route(`${emojiDataUrl}/data.json`, (route) =>
    route.fulfill({
      json: [
        { emoji: '😀', label: 'grinning face', group: 0, version: 1 },
        { emoji: '🙂', label: 'slightly smiling face', group: 0, version: 1 },
      ],
    }),
  );
  await page.route(`${emojiDataUrl}/messages.json`, (route) =>
    route.fulfill({
      json: {
        groups: [{ key: 'smileys-emotion', message: 'smileys & emotion', order: 0 }],
        subgroups: [],
        skinTones: [
          { key: 'light', message: 'light skin tone' },
          { key: 'medium-light', message: 'medium-light skin tone' },
          { key: 'medium', message: 'medium skin tone' },
          { key: 'medium-dark', message: 'medium-dark skin tone' },
          { key: 'dark', message: 'dark skin tone' },
        ],
      },
    }),
  );
}
