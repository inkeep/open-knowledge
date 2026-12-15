import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextViewer } from './TextViewer';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function serveTextRead(answer: () => Promise<Response>): void {
  globalThis.fetch = ((input: RequestInfo | URL) =>
    assetRoutePath(input) === null
      ? Promise.resolve(new Response('Not found', { status: 404 }))
      : answer()) as typeof globalThis.fetch;
}

async function errorPane(): Promise<HTMLElement> {
  const { container } = renderWithI18n(
    <TextViewer assetPath="logs/app.log" fileName="app.log" extension="log" />,
  );
  await expect.element(page.getByText("Couldn't load app.log")).toBeInTheDocument();
  expect(container.querySelector('[data-text-viewer-state="error"]')).not.toBeNull();
  return container;
}

function openFileButton(container: HTMLElement): Element | null {
  return container.querySelector('[data-testid="viewer-open-file"]');
}

describe('TextViewer read failures', () => {
  test('a missing file reads as not found and offers no open', async () => {
    serveTextRead(async () => new Response('Asset not found.', { status: 404 }));
    const container = await errorPane();
    expect(container.textContent).toContain('This file could not be found.');
    expect(openFileButton(container)).toBeNull();
  });

  test('a read that fails before an answer shows the failure message', async () => {
    serveTextRead(async () => {
      throw new Error('socket hang up');
    });
    const container = await errorPane();
    expect(container.textContent).toContain('socket hang up');
    expect(openFileButton(container)).not.toBeNull();
  });
});
