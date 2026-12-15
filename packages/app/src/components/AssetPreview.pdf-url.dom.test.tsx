import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const requestedUrls: string[] = [];

vi.doMock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    requestedUrls.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

vi.doMock('@/lib/config-provider', () => ({
  useConfigContext: () => ({ merged: {}, projectLocalSynced: true, projectLocalBinding: null }),
}));

const { AssetPreview } = await import('./AssetPreview');
const { Pdf } = await import('@/editor/components/Pdf');

afterEach(() => {
  cleanup();
  requestedUrls.length = 0;
  window.history.replaceState(null, '', '/');
});

describe('PDF request URL', () => {
  test('the sidebar preview of a cloud project applies the project prefix once and keeps the name in the query', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    render(<AssetPreview assetPath="docs/paper.pdf" mediaKind="pdf" />);
    await waitFor(() =>
      expect(requestedUrls).toEqual(['/v1/brains/p1/assets/download?path=docs%2Fpaper.pdf']),
    );
  });

  test('the sidebar preview of a local project keeps the asset API URL', async () => {
    render(<AssetPreview assetPath="docs/paper.pdf" mediaKind="pdf" />);
    await waitFor(() =>
      expect(requestedUrls).toEqual(['/v1/brains/local/assets/download?path=docs%2Fpaper.pdf']),
    );
  });

  test('the editor block of a cloud project applies the project prefix once and keeps the name in the query', async () => {
    window.history.replaceState(null, '', '/projects/p1/');
    render(<Pdf src="/docs/paper.pdf" />);
    await waitFor(() =>
      expect(requestedUrls).toEqual(['/v1/brains/p1/assets/download?path=%2Fdocs%2Fpaper.pdf']),
    );
  });

  test('the editor block of a local project requests the document path', async () => {
    render(<Pdf src="/docs/paper.pdf" />);
    await waitFor(() => expect(requestedUrls).toEqual(['/docs/paper.pdf']));
  });
});
