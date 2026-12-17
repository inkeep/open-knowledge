import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { subscribePreviewTabPromotion } from '@/editor/preview-tab-promotion';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

function renderPanel(documentPath: string) {
  const onUserEdit = vi.fn();
  onTestFinished(subscribePreviewTabPromotion(onUserEdit));

  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  onTestFinished(() => websocketProvider.destroy());
  const provider = new HocuspocusProvider({ websocketProvider, name: documentPath });
  onTestFinished(() => provider.destroy());
  const source = provider.document.getText('source');
  source.insert(0, '---\ntitle: Draft\n---\n');

  renderWithI18n(
    <TooltipProvider>
      <PropertyProvider>
        <PropertyPanel provider={provider} />
      </PropertyProvider>
    </TooltipProvider>,
  );
  return {
    onUserEdit,
    readSource: () => readFmMap(source.toString()),
    title: page.getByRole('textbox', { name: 'title value', exact: true }),
  };
}

describe('PropertyPanel — preview-tab promotion', () => {
  test('committing a property edit announces the doc as user-edited', async () => {
    const documentPath = 'promotion-commit-doc';
    const { onUserEdit, readSource, title } = renderPanel(documentPath);
    await expect.element(title).toHaveValue('Draft');

    await title.fill('Published');
    await expect.element(title).toHaveFocus();
    await userEvent.tab();

    expect(readSource()).toMatchObject({ title: 'Published' });
    expect(onUserEdit).toHaveBeenCalledWith(documentPath);
  });

  test('merely rendering the panel announces nothing', async () => {
    const { onUserEdit, title } = renderPanel('promotion-render-only-doc');

    await expect.element(title).toHaveValue('Draft');

    expect(onUserEdit).not.toHaveBeenCalled();
  });

  test('focusing and blurring without changing anything announces nothing', async () => {
    const { onUserEdit, readSource, title } = renderPanel('promotion-no-change-doc');
    await expect.element(title).toHaveValue('Draft');

    await title.click();
    await expect.element(title).toHaveFocus();
    await userEvent.tab();

    await expect.element(title, { timeout: 0 }).not.toHaveFocus();
    expect(readSource()).toMatchObject({ title: 'Draft' });
    expect(onUserEdit).not.toHaveBeenCalled();
  });
});
