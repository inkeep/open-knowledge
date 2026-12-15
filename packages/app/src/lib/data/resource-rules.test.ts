import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from './query-client';
import {
  defineResource,
  invalidateChannelResources,
  isResourceFresh,
  loadResource,
} from './resource';
import { backlinks } from './resources/backlinks';
import { forwardLinks } from './resources/forward-links';
import { hubs } from './resources/hubs';
import { orphans } from './resources/orphans';
import { v1 } from './sources';

describe('resource definitions', () => {
  test('every resource module defines a read under its own name that matches its API scope', () => {
    const modules = import.meta.glob(['./resources/*.ts', '!./resources/*.test.ts'], {
      eager: true,
    });
    expect(Object.keys(modules).length).toBeGreaterThan(0);
  });

  test('a definition is refused for a write, an API scope mismatch or a reused name', () => {
    expect(() =>
      defineResource({
        name: 'create-comment',
        version: 1,
        scope: 'project',
        source: v1(
          (api) => api.brains.comments.create,
          ({ brainId }) => ({
            brainId,
            docId: 'doc',
            target: { kind: 'document' },
            visibility: 'shared',
            body: 'hi',
          }),
        ),
      }),
    ).toThrow('create-comment: brains.comments.create is not a read');
    expect(() =>
      defineResource({
        name: 'account-settings',
        version: 1,
        scope: 'project',
        source: v1(
          (api) => api.me.settings.get,
          (_connection) => undefined,
        ),
      }),
    ).toThrow('account-settings: account procedure me.settings.get in project scope');
    expect(() =>
      defineResource({
        name: 'shared-settings',
        version: 1,
        scope: 'app',
        source: v1(
          (api) => api.me.settings.get,
          (_connection) => undefined,
        ),
      }),
    ).toThrow('shared-settings: account procedure me.settings.get in app scope');
    expect(() =>
      defineResource({
        name: 'headings',
        version: 1,
        scope: 'account',
        source: v1(
          (api) => api.brains.documents.headings.list,
          ({ brainId }) => ({ brainId, documentId: 'doc' }),
        ),
      }),
    ).toThrow('headings: project procedure brains.documents.headings.list in account scope');
    expect(() =>
      defineResource({ name: 'backlinks', version: 1, scope: 'app', fetch: async () => null }),
    ).toThrow('backlinks: the name is taken');
  });
});

describe('derived-view channels', () => {
  const ANSWERS: Readonly<Record<string, unknown>> = {
    '/v1/brains/local/links/backlinks': {
      items: [],
      unindexedDocuments: [],
      unindexedDocumentCount: 0,
    },
    '/v1/brains/local/links/forward': { items: [], assets: [] },
    '/v1/brains/local/links/orphans': { items: [] },
    '/v1/brains/local/links/hubs': { items: [] },
  };

  beforeEach(() => {
    vi.stubGlobal('window', { location: new URL('http://local/') });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string) => {
        const { pathname, searchParams } = new URL(String(url));
        const takesPath = pathname.endsWith('/backlinks') || pathname.endsWith('/forward');
        const answer =
          !takesPath || searchParams.get('path') === 'notes.md' ? ANSWERS[pathname] : undefined;
        return answer === undefined ? new Response(null, { status: 404 }) : Response.json(answer);
      }),
    );
  });

  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  async function staleAfter(channels: readonly DerivedViewChannel[]): Promise<string[]> {
    await loadResource(backlinks, {}, 'notes.md');
    await loadResource(forwardLinks, {}, 'notes.md');
    await loadResource(orphans, {}, 'both');
    await loadResource(hubs, {}, 50);
    invalidateChannelResources(channels);
    return [
      ...(isResourceFresh(backlinks, 'notes.md') ? [] : ['backlinks']),
      ...(isResourceFresh(forwardLinks, 'notes.md') ? [] : ['forward-links']),
      ...(isResourceFresh(orphans, 'both') ? [] : ['orphans']),
      ...(isResourceFresh(hubs, 50) ? [] : ['hubs']),
    ];
  }

  test.each<[readonly DerivedViewChannel[], readonly string[]]>([
    [['files'], ['backlinks', 'forward-links', 'orphans', 'hubs']],
    [['backlinks'], ['backlinks', 'forward-links']],
    [['local-targets'], ['backlinks', 'forward-links']],
    [['graph'], ['orphans', 'hubs']],
  ])('a %j signal marks %j stale', async (channels, stale) => {
    expect(await staleAfter(channels)).toEqual(stale);
  });
});

describe('paged link resources', () => {
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  test('the Links panel backlinks read every page, asking for the next one only with the cursor the server issued', async () => {
    const backlink = (name: string) => ({
      id: `doc_${name.padStart(26, '0')}`,
      path: `${name}.md`,
      title: name,
      anchor: null,
    });
    const unindexed = { unindexedDocuments: [], unindexedDocumentCount: 0 };
    const asked: (string | null)[] = [];
    vi.stubGlobal('window', { location: new URL('http://local/') });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string) => {
        const cursor = new URL(String(url)).searchParams.get('cursor');
        asked.push(cursor);
        if (cursor === null)
          return Response.json({ items: [backlink('b')], nextCursor: 'issued', ...unindexed });
        if (cursor === 'issued')
          return Response.json({ items: [backlink('a')], nextCursor: null, ...unindexed });
        return new Response(null, { status: 400 });
      }),
    );
    expect(await loadResource(backlinks, {}, 'notes.md')).toMatchObject({
      items: [backlink('a'), backlink('b')],
      nextCursor: null,
    });
    expect(asked).toEqual([null, 'issued']);
  });
});
