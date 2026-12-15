import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { DownloadButton } from '@/components/download-button';
import { DownloadSplitButton } from '@/components/download-split-button';

describe('the docs download button before hydration', () => {
  test.each([
    ['docs-content', renderToStaticMarkup(<DownloadButton />)],
    [
      'docs-sidebar',
      renderToStaticMarkup(<DownloadSplitButton cta="docs-sidebar" variant="compact" />),
    ],
  ] as const)('offers one neutral picker link for %s without a menu trigger', (cta, html) => {
    expect(html).toContain('>Download<');
    expect(html).toContain('aria-label="Download"');
    expect(html.match(/href="[^"]*"/g)).toEqual([
      `href="https://openknowledge.ai/download?utm_content=${cta}"`,
    ]);
    expect(html).not.toContain('<button');
  });
});
