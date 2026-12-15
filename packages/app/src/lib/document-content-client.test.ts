import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { readDocumentContent } from '@/lib/document-content-client';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const BRAIN_ID = 'project-1';

let readPaths: (string | null)[];

beforeEach(() => {
  readPaths = [];
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = brainApiQuery(input).get('path');
      readPaths.push(brainApiRoute(input) === 'documents/content' ? path : `other:${path}`);
      return Response.json({
        content: `# ${path}\n`,
        document: { id: `id-${path}`, path, documentType: 'markdown' },
      });
    }),
  );
});

afterEach(() => {
  __resetPageListCacheForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
});

describe('readDocumentContent', () => {
  test('reads each document with one request to the path the listing names', async () => {
    publishListedDocuments({
      'guides/setup': 'guides/setup.mdx',
      'pair/foo.md': 'pair/foo.md',
      'pair/foo.mdx': 'pair/foo.mdx',
      'beta.md': 'beta.md.md',
    });
    expect(await readDocumentContent('guides/setup', 'test')).toBe('# guides/setup.mdx\n');
    expect(await readDocumentContent('pair/foo.md', 'test')).toBe('# pair/foo.md\n');
    expect(await readDocumentContent('pair/foo.mdx', 'test')).toBe('# pair/foo.mdx\n');
    expect(await readDocumentContent('beta.md', 'test')).toBe('# beta.md.md\n');
    expect(readPaths).toEqual(['guides/setup.mdx', 'pair/foo.md', 'pair/foo.mdx', 'beta.md.md']);
  });

  test('a name the listing does not hold fails as a missing document without a request', async () => {
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' });
    await expect(readDocumentContent('guides/other', 'test')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'document' },
    });
    expect(readPaths).toEqual([]);
  });
});
