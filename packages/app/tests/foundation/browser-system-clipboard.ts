import type { BrowserCommand } from 'vitest/node';

interface SystemClipboard {
  readonly text: string;
  readonly types: readonly string[];
}

declare module 'vitest/browser' {
  interface BrowserCommands {
    readSystemClipboard: () => Promise<SystemClipboard>;
    writeSystemClipboard: (text: string) => Promise<void>;
  }
}

const CLIPBOARD_PERMISSIONS = ['clipboard-read', 'clipboard-write'];

export const writeSystemClipboard: BrowserCommand<[string]> = async ({ context, page }, text) => {
  await context.grantPermissions(CLIPBOARD_PERMISSIONS);
  await page.bringToFront();
  try {
    await page.evaluate((value) => {
      if (!document.hasFocus()) window.focus();
      return navigator.clipboard.writeText(value);
    }, text);
  } finally {
    await context.clearPermissions();
  }
};

export const readSystemClipboard: BrowserCommand<[]> = async ({ context, page }) => {
  await context.grantPermissions(CLIPBOARD_PERMISSIONS);
  await page.bringToFront();
  try {
    return await page.evaluate(async () => {
      if (!document.hasFocus()) window.focus();
      const items = await navigator.clipboard.read();
      return {
        text: await navigator.clipboard.readText(),
        types: items.flatMap((item) => item.types),
      };
    });
  } finally {
    await context.clearPermissions();
  }
};
