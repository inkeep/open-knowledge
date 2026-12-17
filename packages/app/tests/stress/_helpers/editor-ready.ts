import { expect, type Page } from '@playwright/test';
import { testDocumentPath } from './test-document-path.ts';

export async function waitForActiveEditor(page: Page, documentPath: string): Promise<void> {
  const expectedDocumentPath = testDocumentPath(documentPath);
  await expect
    .poll(
      () =>
        page.evaluate((expectedPath) => {
          if (window.__activeProvider?.configuration.name !== expectedPath) return false;
          const editor = window.__activeEditor;
          if (!editor?.isInitialized) return false;
          const dom = editor.view.dom;
          return dom.isConnected && dom.getClientRects().length > 0;
        }, expectedDocumentPath),
      {
        message: `Registered editor for document "${expectedDocumentPath}" is ready for file events`,
      },
    )
    .toBe(true);
}
