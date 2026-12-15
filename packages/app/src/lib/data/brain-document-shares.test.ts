import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { QueryClient } from '@tanstack/react-query';
import { expect, onTestFinished, test, vi } from 'vitest';
import { sharedDocument } from '@/lib/data/brain-document-shares.test-helper';
import {
  type BrainDocumentShare,
  brainDocumentSharesReadOptions,
  peopleWithSharedFiles,
} from './brain-document-shares';

function share(documentId: string, sharedAt: string): BrainDocumentShare {
  return {
    document: sharedDocument('brain', documentId, documentId),
    person: { userId: 'user_1', name: 'Ada', email: 'ada@example.com', kind: 'guest' },
    role: 'viewer',
    sharedBy: null,
    grantVersion: 'grant_1',
    sharedAt,
    createdAt: sharedAt,
  };
}

test('a changed list of shares restarts at page one and discards grants from the previous snapshot', async () => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
  onTestFinished(() => vi.unstubAllGlobals());
  const scope = { accountId: 'user_me', brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd' };
  const row = share('00000000-0000-4000-8000-000000000001', '2026-12-04T19:00:44Z');
  const current = { ...row, grantVersion: 'replacement' };
  const cursors: (string | null)[] = [];
  const accountApi = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: async (...args: Parameters<typeof fetch>) => {
      const cursor = new URL(new Request(...args).url).searchParams.get('cursor');
      cursors.push(cursor);
      if (cursor !== null)
        return Response.json(
          { defined: true, code: 'CONFLICT', message: 'Shares changed.' },
          { status: 409 },
        );
      return cursors.length === 1
        ? Response.json({ items: [row], nextCursor: 'next' })
        : Response.json({ items: [current], nextCursor: null });
    },
  });

  const read = await new QueryClient().query(brainDocumentSharesReadOptions({ accountApi }, scope));

  expect(cursors).toEqual([null, 'next', null]);
  expect(read.items).toEqual([current]);
});

test('lists each person’s shared files newest first when share times differ in precision', () => {
  const people = peopleWithSharedFiles([
    share('second', '2026-12-04T19:00:44Z'),
    share('newest', '2026-12-04T19:00:44.5Z'),
    share('oldest', '2026-12-04T19:00:43.999Z'),
  ]);

  expect(people.map(({ files }) => files.map((file) => file.documentId))).toEqual([
    ['newest', 'second', 'oldest'],
  ]);
});

test.each([
  ['markdown', 'Plans/Q4.mdx', 'Plans/Q4', 'Q4'],
  ['text', 'Data/quarter.csv', 'Data/quarter.csv', 'quarter.csv'],
])(
  'uses the path of a shared %s document for its link and label',
  (documentType, path, link, name) => {
    const row = share('one', '2026-12-04T19:00:44Z');
    const [person] = peopleWithSharedFiles([
      { ...row, document: { ...row.document, path, documentType } },
    ]);
    expect(person?.files).toMatchObject([{ documentId: 'one', path: link, name }]);
  },
);
