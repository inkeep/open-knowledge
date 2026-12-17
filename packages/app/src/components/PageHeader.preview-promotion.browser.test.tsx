import { HocuspocusProvider } from '@hocuspocus/provider';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { subscribePreviewTabPromotion } from '@/editor/preview-tab-promotion';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PageHeader } from './PageHeader';

const COVER_PATH = '/preview-promotion-cover.svg';

beforeEach(async ({ onTestFinished }) => {
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: COVER_PATH,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
  });
});

afterEach(cleanup);

function makeProvider(documentPath: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1/collab',
    name: documentPath,
    autoConnect: false,
  });
  onTestFinished(() => provider.destroy());
  provider.document
    .getText('source')
    .insert(0, `---\ncover: ${location.origin}${COVER_PATH}\ncover_y: 0.5\n---\n`);
  return provider;
}

describe('PageHeader — preview-tab promotion', () => {
  test('committing a cover focal change announces the doc', async () => {
    const promoted = vi.fn();
    onTestFinished(subscribePreviewTabPromotion(promoted));
    renderWithI18n(<PageHeader provider={makeProvider('promotion-cover-doc')} />);
    const slider = page.getByRole('slider', { name: 'Cover focal position' });

    await expect.element(slider).toHaveAttribute('aria-valuenow', '50');
    slider.element().focus();
    await expect.element(slider).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');

    await expect.element(slider).toHaveAttribute('aria-valuenow', '55');
    expect(promoted.mock.calls).toEqual([['promotion-cover-doc']]);
  });

  test('merely rendering the header announces nothing', async () => {
    const promoted = vi.fn();
    onTestFinished(subscribePreviewTabPromotion(promoted));
    renderWithI18n(<PageHeader provider={makeProvider('promotion-cover-render-only')} />);

    await expect
      .element(page.getByRole('slider', { name: 'Cover focal position' }))
      .toHaveAttribute('aria-valuenow', '50');
    expect(promoted).not.toHaveBeenCalled();
  });
});
