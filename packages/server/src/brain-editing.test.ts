import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { createMissingBrainDocument } from './brain-editing.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocCreateResult } from './storage/providers.ts';

function missingPageApplication(result: DocCreateResult) {
  return {
    docRegistry: { resolveDocSpelling: () => undefined },
    documentReadService: { exists: () => false },
    sessionManager: { isClosingDocument: () => false },
    createDocument: async () => result,
  } as unknown as Parameters<typeof createMissingBrainDocument>[0];
}

const attribution = { actor: 'agent-test', session: 'session', summary: undefined };

test('an invalid destination refused by the catalog is an invalid request', async () => {
  await expect(
    createMissingBrainDocument(
      missingPageApplication({ ok: false, reason: 'invalid-name' }),
      'notes.md',
      attribution,
    ),
  ).rejects.toMatchObject({
    problem: { status: 400, type: 'urn:openknowledge:error:invalid-request' },
  });
});

test('a missing page whose name differs from an existing page only in letter case is refused as a case clash', async () => {
  const creating = createMissingBrainDocument(
    missingPageApplication({ ok: false, reason: 'case-clash', clashesWith: 'foo.md' }),
    'Foo.md',
    attribution,
  );

  await expect(creating).rejects.toMatchObject({
    problem: {
      status: 409,
      type: 'urn:openknowledge:error:name-collision',
      options: { extensions: { reason: 'case-clash', clashesWith: 'foo.md' } },
    },
  });
});

test('a missing page the registry creates is returned under its stored name', async () => {
  const created = await createMissingBrainDocument(
    missingPageApplication({
      ok: true,
      id: parseDocId('id-notes'),
      path: storedDocumentPath('notes.md'),
    }),
    'notes',
    attribution,
  );

  expect(created).toBe('notes.md');
});

test('an agent write to a file with two Markdown extensions creates the page page create would name from that file', async () => {
  const createdAs: string[] = [];
  const application = {
    ...missingPageApplication({
      ok: true,
      id: parseDocId('id-beta'),
      path: storedDocumentPath('beta.md.md'),
    }),
    createDocument: async (path: DocumentPath) => {
      createdAs.push(path);
      return { ok: true, id: parseDocId('id-beta'), path };
    },
  } as unknown as Parameters<typeof createMissingBrainDocument>[0];

  const created = await createMissingBrainDocument(application, 'beta.md.md', attribution);

  expect(created).toBe('beta.md.md');
  expect(createdAs).toEqual(['beta.md.md']);
});

function renamedAwayApplication(pages: readonly string[], created: string[]) {
  return {
    ...missingPageApplication({
      ok: true,
      id: parseDocId('id-gone'),
      path: storedDocumentPath('Gone.md'),
    }),
    documentReadService: { exists: (path: string) => pages.includes(path) },
    renamedOnDiskTo: (path: string) => (path === 'Gone.md' ? 'Gone-moved.md' : undefined),
    createDocument: async (path: DocumentPath) => {
      created.push(path);
      return { ok: true, id: parseDocId('id-gone'), path };
    },
  } as unknown as Parameters<typeof createMissingBrainDocument>[0];
}

test('an agent write that would create a page at a name renamed away on disk is refused with the name the page has now', async () => {
  const created: string[] = [];
  const creating = createMissingBrainDocument(
    renamedAwayApplication(['Gone-moved.md'], created),
    'Gone.md',
    attribution,
  );

  await expect(creating).rejects.toMatchObject({
    problem: {
      status: 409,
      type: 'urn:openknowledge:error:document-removed',
      title: 'Edit not applied: the document was renamed.',
      options: {
        detail: expect.stringContaining('re-read the document at Gone-moved.md'),
        extensions: { outcome: 'refused', saved: false, nextStep: 're-read' },
      },
    },
  });
  expect(created).toEqual([]);
});

test('an agent write at a name renamed away on disk creates the page once the page it was renamed to is gone', async () => {
  const created: string[] = [];
  const name = await createMissingBrainDocument(
    renamedAwayApplication([], created),
    'Gone.md',
    attribution,
  );

  expect(name).toBe('Gone.md');
  expect(created).toEqual(['Gone.md']);
});
