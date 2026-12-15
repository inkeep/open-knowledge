import { expect, type Page } from '@playwright/test';
import { testDocumentPath } from './test-document-path.ts';

export async function waitForActiveEditor(page: Page, docName: string): Promise<void> {
  const documentPath = testDocumentPath(docName);
  await expect
    .poll(
      () =>
        page.evaluate((expectedPath) => {
          if (window.__activeProvider?.configuration.name !== expectedPath) return false;
          const editor = window.__activeEditor;
          if (!editor?.isInitialized) return false;
          const dom = editor.view.dom;
          return dom.isConnected && dom.getClientRects().length > 0;
        }, documentPath),
      { message: `Registered editor for document "${documentPath}" is ready for file events` },
    )
    .toBe(true);
}
