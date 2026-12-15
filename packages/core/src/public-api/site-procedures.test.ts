import { expect, test } from 'vitest';
import { createPublicApiClient } from './client.ts';
import { ERROR_STATUSES } from './errors/causes/index.ts';
import { publishBrainPage } from './site-procedures.ts';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const DOCUMENT_ID = '4f9b1c2e-0d6a-4b8e-9c3f-2a1d7e5b6c40';
const PAGE_ID = '9d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88';
const PUBLISHED_AT = '2026-12-01T10:00:00.000Z';

const SITE = {
  id: 'site-handbook',
  brainId: BRAIN_ID,
  canonicalHost: 'handbook-calm-river.openknowledge.page',
  url: 'https://handbook-calm-river.openknowledge.page',
  status: 'active',
  createdAt: '2026-11-30T10:00:00.000Z',
};

const PAGES = {
  items: [
    {
      id: PAGE_ID,
      documentId: DOCUMENT_ID,
      documentPath: 'roadmap.md',
      url: `https://handbook-calm-river.openknowledge.page/${PAGE_ID}`,
      title: 'Roadmap',
      status: 'published',
      liveSnapshotId: 'n1',
      liveSourceHash: 'a'.repeat(64),
      lastSnapshotId: 'n1',
      publishedAt: PUBLISHED_AT,
      publishedBy: { userId: 'user-dima', name: 'Dima', image: null, email: 'dima@example.test' },
      unpublishedAt: null,
      createdAt: PUBLISHED_AT,
    },
  ],
  nextCursor: null,
};

test('a rejected preview card is its own cause and malformed inputs still report issues', () => {
  const errors = publishBrainPage['~orpc'].errorMap;
  const { BAD_REQUEST } = errors;
  const malformed = { issues: [{ path: ['card'], message: 'Expected base64' }] };
  expect(Object.keys(errors)).toContain('CARD_REFUSED');
  expect(errors.CARD_REFUSED.data).toBeUndefined();
  expect(ERROR_STATUSES.CARD_REFUSED).toBe(400);
  expect(BAD_REQUEST.data.parse(malformed)).toEqual(malformed);
  expect(BAD_REQUEST.data.safeParse({ reason: 'card_refused', retryable: false }).success).toBe(
    false,
  );
});

test('a site read checked in full accepts site metadata on its own', async () => {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.example.test',
    fetch: async () => Response.json(SITE),
  });
  expect(await client.brains.site.get({ brainId: BRAIN_ID })).toEqual(SITE);
});

test('the site page list sends the document ID and validates the matching page', async () => {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.example.test',
    fetch: async (url) => {
      expect(new URL(url).searchParams.get('documentId')).toBe(DOCUMENT_ID);
      return Response.json(PAGES);
    },
  });
  expect(
    await client.brains.site.pages.list({ brainId: BRAIN_ID, documentId: DOCUMENT_ID }),
  ).toEqual(PAGES);
});

test('unpublish returns the current page, including its last publication and takedown time', async () => {
  const page = {
    ...PAGES.items[0],
    status: 'unpublished',
    liveSnapshotId: null,
    liveSourceHash: null,
    publishedBy: null,
    unpublishedAt: '2026-12-02T13:00:00.000Z',
  };
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.example.test',
    fetch: async () => Response.json(page),
  });
  expect(await client.brains.site.pages.unpublish({ brainId: BRAIN_ID, pageId: PAGE_ID })).toEqual(
    page,
  );
});
