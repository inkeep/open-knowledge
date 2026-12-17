import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { Pdf } from '@/editor/components/Pdf';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetPreview } from './AssetPreview';

const requestedUrls: string[] = [];
const originalUrl = window.location.href;
const originalState = window.history.state;

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    requestedUrls.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

await import('pdfjs-dist');

afterEach(() => {
  cleanup();
  requestedUrls.length = 0;
  window.history.replaceState(originalState, '', originalUrl);
});

describe('PDF request URL', () => {
  test('the sidebar preview of a cloud project applies the project prefix once and keeps the name in the query', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    renderWithI18n(<AssetPreview assetPath="docs/paper.pdf" mediaKind="pdf" />);
    await waitFor(() =>
      expect(requestedUrls).toEqual(['/v1/brains/p1/assets/download?path=docs%2Fpaper.pdf']),
    );
  });

  test('the sidebar preview of a local project keeps the asset API URL', async () => {
    window.history.replaceState(null, '', '/');
    renderWithI18n(<AssetPreview assetPath="docs/paper.pdf" mediaKind="pdf" />);
    await waitFor(() =>
      expect(requestedUrls).toEqual(['/v1/brains/local/assets/download?path=docs%2Fpaper.pdf']),
    );
  });

  test('the editor block of a cloud project applies the project prefix once and keeps the name in the query', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    renderWithI18n(<Pdf src="/docs/paper.pdf" />);
    await waitFor(() =>
      expect(requestedUrls).toEqual(['/v1/brains/p1/assets/download?path=%2Fdocs%2Fpaper.pdf']),
    );
  });

  test('the editor block of a local project requests the document path', async () => {
    window.history.replaceState(null, '', '/');
    renderWithI18n(<Pdf src="/docs/paper.pdf" />);
    await waitFor(() => expect(requestedUrls).toEqual(['/docs/paper.pdf']));
  });
});
