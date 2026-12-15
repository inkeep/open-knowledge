import { describe, expect, test } from 'vitest';
import { characterizeLocalHost } from './local-kind-characterization.test-helper';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const TEXT_BYTES = 'Plain text\r\n\t[[notes]] stays text\n# not a heading';
const PAGE_SOURCE = '# The page\n\nPage **body**.\n';

const PAIRS = [
  { text: 'README', page: 'README.md' },
  { text: 'test.py', page: 'test.py.md' },
] as const;

describe.each(PAIRS)('the text file $text beside the page $page on the local host', (pair) => {
  test('imported together, the page holds the name and the text file opens read-only with its own bytes', async () => {
    const rows = await characterizeLocalHost(
      new Map([
        [pair.page, utf8(PAGE_SOURCE)],
        [pair.text, utf8(TEXT_BYTES)],
      ]),
    );
    expect(rows.find((row) => row.path === pair.page)).toMatchObject({
      route: 'document',
      docName: pair.text,
      suffix: '.md',
      markdownBridged: true,
    });
    expect(rows.find((row) => row.path === pair.text)).toMatchObject({
      route: 'asset',
      docName: null,
      opensAs: { kind: 'asset' },
    });
  });
});
