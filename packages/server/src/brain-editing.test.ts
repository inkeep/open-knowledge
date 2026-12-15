import { expect, test } from 'vitest';
import { createMissingBrainDocument } from './brain-editing.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocCreateResult, DocName } from './storage/providers.ts';

function missingPageApplication(result: DocCreateResult) {
  return {
    docExtensions: createDocExtensions(),
    docRegistry: { resolveDocSpelling: () => undefined },
    documentReadService: { exists: () => false },
    sessionManager: { isClosingDocument: () => false },
    createDocument: async () => result,
  } as unknown as Parameters<typeof createMissingBrainDocument>[0];
}

const attribution = { actor: 'agent-test', session: 'session', summary: undefined };

test('a missing page whose name differs from an existing page only in letter case is refused as a case clash', async () => {
  const creating = createMissingBrainDocument(
    missingPageApplication({ ok: false, reason: 'case-clash', clashesWith: 'foo.md' }),
    'Foo',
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
    missingPageApplication({ ok: true, id: parseDocId('id-notes'), name: 'notes' as DocName }),
    'notes',
    'notes.md',
    attribution,
  );

  expect(created).toBe('notes');
});

test('an agent write to a file with two Markdown extensions creates the page page create would name from that file', async () => {
  const createdAs: Array<[string, string]> = [];
  const application = {
    ...missingPageApplication({ ok: true, id: parseDocId('id-beta'), name: 'beta.md' as DocName }),
    createDocument: async (name: string, suffix: string) => {
      createdAs.push([name, suffix]);
      return { ok: true, id: parseDocId('id-beta'), name: name as DocName };
    },
  } as unknown as Parameters<typeof createMissingBrainDocument>[0];

  const created = await createMissingBrainDocument(
    application,
    'beta.md',
    'beta.md.md',
    attribution,
  );

  expect(created).toBe('beta.md');
  expect(createdAs).toEqual([['beta.md', '.md']]);
});

function renamedAwayApplication(pages: readonly string[], created: string[]) {
  return {
    ...missingPageApplication({ ok: true, id: parseDocId('id-gone'), name: 'Gone' as DocName }),
    documentReadService: { exists: (name: string) => pages.includes(name) },
    renamedOnDiskTo: (name: string) => (name === 'Gone' ? 'Gone-moved' : undefined),
    createDocument: async (name: string) => {
      created.push(name);
      return { ok: true, id: parseDocId('id-gone'), name: name as DocName };
    },
  } as unknown as Parameters<typeof createMissingBrainDocument>[0];
}

test('an agent write that would create a page at a name renamed away on disk is refused with the name the page has now', async () => {
  const created: string[] = [];
  const creating = createMissingBrainDocument(
    renamedAwayApplication(['Gone-moved'], created),
    'Gone',
    'Gone.md',
    attribution,
  );

  await expect(creating).rejects.toMatchObject({
    problem: {
      status: 409,
      type: 'urn:openknowledge:error:doc-removed',
      title: 'Edit not applied: the document was renamed.',
      options: {
        detail: expect.stringContaining('re-read the document at Gone-moved'),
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
    'Gone',
    'Gone.md',
    attribution,
  );

  expect(name).toBe('Gone');
  expect(created).toEqual(['Gone']);
});
