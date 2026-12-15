import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextViewer } from './TextViewer';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function answerAssetText(path: string, answer: () => Response): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL) => {
    if (assetRoutePath(input) === path) return answer();
    return Response.json({ unexpected: String(input) }, { status: 418 });
  }) as typeof globalThis.fetch;
}

async function errorPaneText(container: HTMLElement, fileName: string): Promise<string> {
  await expect.element(page.getByText(`Couldn't load ${fileName}`)).toBeInTheDocument();
  expect(container.querySelector('[data-text-viewer-state="error"]')).not.toBeNull();
  return container.textContent ?? '';
}

describe('TextViewer — human-readable load errors', () => {
  test('TextViewer host contract names the CodeMirror textbox after a successful load', async () => {
    const { container } = renderWithI18n(
      <TextViewer
        loadText={async () => ({ ok: true, text: 'plain text' })}
        fileName="notes.txt"
        extension="txt"
      />,
    );

    const textbox = page.getByRole('textbox', { name: /\S/ });
    await expect.element(textbox).toBeInTheDocument();
    const content = container.querySelector('.cm-content');
    expect(content).not.toBeNull();
    expect(textbox.element()).toBe(content);
  });

  test('a too-large refusal renders a size-limit explanation, not a bare status code', async () => {
    globalThis.fetch = answerAssetText(
      'fishing-log/Morning_Activity.gpx',
      () => new Response(new Uint8Array(ASSET_TEXT_MAX_BYTES + 1).fill(0x61)),
    );
    const { container } = renderWithI18n(
      <TextViewer
        assetPath="fishing-log/Morning_Activity.gpx"
        fileName="Morning_Activity.gpx"
        extension="gpx"
      />,
    );

    const text = await errorPaneText(container, 'Morning_Activity.gpx');
    expect(text).toContain('too large to open in the built-in text editor');
    expect(text).toContain('1 MiB limit');
    expect(text).not.toContain('HTTP 413');
    expect(text).not.toContain('HTTP 400');
  });

  test('404 renders a not-found explanation', async () => {
    globalThis.fetch = answerAssetText(
      'gone.csv',
      () => new Response('Asset not found.', { status: 404 }),
    );
    const { container } = renderWithI18n(
      <TextViewer assetPath="gone.csv" fileName="gone.csv" extension="csv" />,
    );

    expect(await errorPaneText(container, 'gone.csv')).toContain('could not be found');
  });

  test('an unmapped status keeps the diagnostic code for debuggability', async () => {
    globalThis.fetch = answerAssetText(
      'weird.bin',
      () => new Response('Service unavailable', { status: 503 }),
    );
    const { container } = renderWithI18n(
      <TextViewer assetPath="weird.bin" fileName="weird.bin" extension="bin" />,
    );

    const text = await errorPaneText(container, 'weird.bin');
    expect(text).toContain('Something went wrong opening this file');
    expect(text).toContain('HTTP 503');
  });
});
