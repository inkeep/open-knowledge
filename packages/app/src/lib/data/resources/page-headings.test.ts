import { publicApiNotFoundResource } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainApiQuery,
  brainApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadata,
  documentMetadataAnswer,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { ResourceError } from '../resource-error';
import { pageHeadings } from './page-headings';

const BRAIN_ID = 'project-1';
const NOTES = documentMetadata('notes.md');

let cursors: (string | null)[];
let limits: (string | null)[];

function serve(answer: (cursor: string | null, query: URLSearchParams) => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const lookedUp = documentMetadataAnswer(input);
      if (lookedUp !== null) return lookedUp;
      if (brainApiRoute(input) !== `documents/${NOTES.id}/headings`)
        return new Response(null, { status: 404 });
      const query = brainApiQuery(input);
      const cursor = query.get('cursor');
      cursors.push(cursor);
      limits.push(query.get('limit'));
      return answer(cursor, query);
    }),
  );
}

function load(docName = 'notes') {
  return pageHeadings.source.load({ signal: new AbortController().signal }, docName);
}

const heading = (text: string) => ({ level: 2, text, slug: text.toLowerCase() });

beforeEach(() => {
  cursors = [];
  limits = [];
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(() => {
  __resetPageListCacheForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
});

describe('page headings resource', () => {
  test('reads every page in order', async () => {
    const pages = new Map<string | null, { items: unknown[]; nextCursor: string | null }>([
      [null, { items: [heading('One'), heading('Two')], nextCursor: 'second' }],
      ['second', { items: [heading('Three')], nextCursor: null }],
    ]);
    serve((cursor) => Response.json({ document: NOTES, ...pages.get(cursor) }));
    const read = await load();
    expect(read.items.map(({ text }) => text)).toEqual(['One', 'Two', 'Three']);
    expect(read.nextCursor).toBeNull();
    expect(cursors).toEqual([null, 'second']);
    expect(limits).toEqual(['100', '100']);
  });

  test('reads again from the first page when the document changed between pages', async () => {
    let changed = false;
    serve((cursor) => {
      if (cursor !== null) {
        changed = true;
        return publicApiError(412, 'PRECONDITION_FAILED', 'The document changed.');
      }
      return Response.json(
        changed
          ? { document: NOTES, items: [heading('New')], nextCursor: null }
          : { document: NOTES, items: [heading('Old')], nextCursor: 'next' },
      );
    });
    const read = await load();
    expect(read.items.map(({ text }) => text)).toEqual(['New']);
    expect(cursors).toEqual([null, 'next', null]);
  });

  test('stops reading again after a document that keeps changing', async () => {
    serve((cursor) =>
      cursor === null
        ? Response.json({ document: NOTES, items: [heading('Old')], nextCursor: 'next' })
        : publicApiError(412, 'PRECONDITION_FAILED', 'The document changed.'),
    );
    await expect(load()).rejects.toMatchObject({ status: 412 });
    expect(cursors).toEqual([null, 'next', null, 'next', null, 'next']);
  });

  test('reports a page the listing does not have as a document missing from the server', async () => {
    serve(() => Response.json({ document: NOTES, items: [], nextCursor: null }));
    const failure = await load('missing').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ResourceError);
    expect(publicApiNotFoundResource((failure as ResourceError).cause)).toBe('document');
  });
});
