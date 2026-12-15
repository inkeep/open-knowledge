import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { linkedFilePath } from './linked-document-path';

function listing(paths: Readonly<Record<string, string>>, assetPaths?: ReadonlySet<string>) {
  return {
    documentIndex: documentIndexOf(
      new Map(Object.entries(paths).map(([docName, path]) => [docName, storedDocumentPath(path)])),
      true,
    ),
    ...(assetPaths === undefined ? {} : { assetPaths }),
  };
}

describe('linkedFilePath', () => {
  test('sends each listed document by the exact path its listing names', () => {
    const listed = listing({
      'foo.mdx': 'foo.mdx',
      'beta.md': 'beta.md.md',
      draft: 'draft.mdx',
      'config.json': 'config.json',
    });
    expect(linkedFilePath('foo.mdx', listed)).toBe('foo.mdx');
    expect(linkedFilePath('beta.md', listed)).toBe('beta.md.md');
    expect(linkedFilePath('draft', listed)).toBe('draft.mdx');
    expect(linkedFilePath('config.json', listed)).toBe('config.json');
  });

  test('sends an asset by its own path', () => {
    expect(linkedFilePath('images/logo.png', listing({}, new Set(['images/logo.png'])))).toBe(
      'images/logo.png',
    );
  });

  test('names no path for a document the listing does not name yet', () => {
    expect(linkedFilePath('notes/renamed', listing({}))).toBe(undefined);
  });
});
