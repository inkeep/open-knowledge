import { cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { MermaidFileViewer } = await import('./MermaidFileViewer.tsx');

const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  URL.createObjectURL = originalCreateObjectUrl;
  URL.revokeObjectURL = originalRevokeObjectUrl;
});

test('in a browser tab, Open file on a .mmd opens its text in a new tab, read from the path download route', async () => {
  const textReads: string[] = [];
  let answer = () => new Response('Service unavailable', { status: 503 });
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = assetRoutePath(input);
    if (path === null) return Promise.resolve(new Response('Not found', { status: 404 }));
    textReads.push(path);
    return Promise.resolve(answer());
  }) as typeof globalThis.fetch;
  const tab = { opener: window as unknown, location: { href: '' }, close: vi.fn() };
  const openSpy = vi.fn(() => tab);
  const createObjectUrl = vi.fn((_: Blob) => 'blob:http://localhost/huge-mmd');
  window.open = openSpy as unknown as typeof window.open;
  URL.createObjectURL = createObjectUrl;
  URL.revokeObjectURL = () => {};

  const { container } = renderWithI18n(
    <MermaidFileViewer assetPath="diagrams/huge.mmd" fileName="huge.mmd" extension="mmd" />,
  );
  await waitFor(() =>
    expect(container.querySelector('[data-mermaid-file-viewer-state="error"]')).not.toBeNull(),
  );
  answer = () => new Response('graph TD; a-->b');
  fireEvent.click(container.querySelector('[data-testid="viewer-open-file"]') as HTMLElement);

  await waitFor(() => expect(tab.location.href).toBe('blob:http://localhost/huge-mmd'));
  expect(openSpy.mock.calls).toEqual([['about:blank', '_blank']]);
  expect(tab.opener).toBeNull();
  expect(tab.close).not.toHaveBeenCalled();
  expect(textReads).toEqual(['diagrams/huge.mmd', 'diagrams/huge.mmd']);
  const blob = createObjectUrl.mock.calls[0]?.[0];
  expect(blob?.type).toBe('text/plain;charset=utf-8');
  expect(await blob?.text()).toBe('graph TD; a-->b');
});
