import { expect, type Page } from '@playwright/test';

export async function waitForActiveEditor(page: Page, docName: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate((expectedDocName) => {
          if (window.__activeProvider?.configuration.name !== expectedDocName) return false;
          const editor = window.__activeEditor;
          if (!editor?.isInitialized) return false;
          const dom = editor.view.dom;
          return dom.isConnected && dom.getClientRects().length > 0;
        }, docName),
      { message: `Registered editor for document "${docName}" is ready for file events` },
    )
    .toBe(true);
}
