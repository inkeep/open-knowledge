import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import {
  DIRECTORY_PAGE_SIZE,
  type DirectoryPageRequest,
} from '../../src/components/file-tree-listing-source';
import { createNamespaceListingSource } from '../../src/components/file-tree-listing-sources';
import { withHarnessLocalHost } from './local-kind-characterization.test-helper';

const SKILL = '.agents/skills/example';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const FOLDER = new Map<string, Uint8Array>([
  ['index.md', utf8('# Index\n')],
  [
    `${SKILL}/SKILL.md`,
    utf8('---\nname: example\ndescription: An example skill\n---\n\n# Example\n'),
  ],
  [`${SKILL}/LOGO.PNG`, PNG_BYTES],
  [
    `${SKILL}/logo.svg`,
    utf8('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect/></svg>\n'),
  ],
]);

function folderRequest(path: string): DirectoryPageRequest {
  return {
    path,
    sort: { order: 'default', lexicographic: 'default', reverse: false },
    limit: DIRECTORY_PAGE_SIZE,
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  };
}

describe('the sidebar tree of a skill folder', () => {
  test('a skill-folder PNG carries the image kind and a skill-folder SVG carries none', async () => {
    await withHarnessLocalHost(FOLDER, async ({ port }) => {
      const client = createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: `http://127.0.0.1:${port}`,
        validation: 'full',
      });
      const source = createNamespaceListingSource(
        async () => client,
        () => 'local',
      );

      const result = await source.listPage(folderRequest(SKILL));

      if (result.kind !== 'page')
        throw new Error(`the skill folder listing answered ${result.kind}`);
      expect(
        result.page.entries.flatMap((entry) =>
          entry.kind === 'asset'
            ? [{ path: entry.path, assetExt: entry.assetExt, mediaKind: entry.mediaKind }]
            : [],
        ),
      ).toEqual([
        { path: `${SKILL}/LOGO.PNG`, assetExt: 'png', mediaKind: 'image' },
        { path: `${SKILL}/logo.svg`, assetExt: 'svg', mediaKind: null },
      ]);
    });
  });
});
