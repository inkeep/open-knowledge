import { I18nProvider } from '@lingui/react';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import { loadMermaid } from '@/lib/mermaid-renderer';
import { AssetPreview } from './AssetPreview';
import { REPLACE_MODES, stubListedAssetReplace } from './listed-asset-replace.test-helper';
import { PageListProvider, usePageList } from './PageListContext';
import { TooltipProvider } from './ui/tooltip';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('./listed-asset-replace.test-helper')).brainListingFake,
);

const path = 'notes/flow.mmd';

describe.each(REPLACE_MODES)(
  '%s: the asset preview of a file whose bytes are replaced under the same path',
  (mode) => {
    test('the Mermaid file preview reads the new contents once the listing reports them, and nothing new while they are unchanged', async ({
      onTestFinished,
    }) => {
      const locationBefore = location.href;
      const stub = stubListedAssetReplace(mode, { [path]: 'flowchart LR\nA[Old harbor] --> B' });
      onTestFinished(() => {
        cleanup();
        stub.uninstall();
        history.replaceState(null, '', locationBefore);
      });

      const { result } = renderHook(usePageList, {
        wrapper: ({ children }) => (
          <I18nProvider i18n={i18n}>
            <TooltipProvider>
              <PageListProvider>
                {children}
                <AssetPreview assetPath={path} mediaKind="mermaid" />
              </PageListProvider>
            </TooltipProvider>
          </I18nProvider>
        ),
      });
      const publication = { path, read: () => result.current.assetVersions.get(path) };
      const preview = page.getByRole('region', { name: 'flow.mmd' });
      const oldLabel = preview.getByText('Old harbor', { exact: true });
      const newLabel = preview.getByText('New harbor', { exact: true });
      await expect.element(oldLabel).toBeVisible();
      expect(oldLabel.element().closest('.mw-svg-host > svg')).not.toBeNull();
      await waitFor(() => expect(result.current.loading).toBe(false));
      await stub.announceFilesChanged(publication);
      const reads = stub.textReads(path);
      expect(reads).toBeGreaterThan(0);

      await stub.announceFilesChanged(publication);
      expect(stub.textReads(path)).toBe(reads);
      await expect.element(oldLabel).toBeVisible();

      const renderer = await loadMermaid(document);
      const render = renderer.render.bind(renderer);
      const release = Promise.withResolvers<void>();
      const drawing = vi.spyOn(renderer, 'render').mockImplementationOnce(async (...args) => {
        await release.promise;
        return render(...args);
      });
      try {
        stub.replaceBytes(path, 'flowchart LR\nA[New harbor] --> B');
        await stub.announceFilesChanged(publication);
        await waitFor(() => expect(stub.textReads(path)).toBeGreaterThan(reads));
        await expect.poll(() => drawing.mock.calls.length).toBeGreaterThan(0);
        expect(newLabel.query()).toBeNull();
      } finally {
        release.resolve();
        drawing.mockRestore();
      }
      await expect.element(newLabel).toBeVisible();
      expect(newLabel.element().closest('.mw-svg-host > svg')).not.toBeNull();
      expect(oldLabel.query()).toBeNull();
    });
  },
);
