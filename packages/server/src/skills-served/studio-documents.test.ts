import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { studioSkillDocuments } from './studio-documents.ts';

test('a refused skill file rename tells the caller which name to fix', async () => {
  const documents = studioSkillDocuments(
    {
      renameDocuments: async () => ({ ok: false, reason: 'invalid-name' }),
      deleteDocuments: undefined,
      editDocument: async () => {
        throw new Error('a rename edits no document');
      },
    },
    { actor: 'agent-test', session: 'session', refusalHandler: 'test' },
  );
  await expect(
    documents.renameFile('.claude/skills/pdf/a.md', '.claude/skills/pdf/CON.md', 'rename'),
  ).rejects.toMatchObject({
    problem: {
      status: 400,
      type: 'urn:openknowledge:error:invalid-request',
      title: expect.stringContaining('CON.md'),
    },
  });
});

test.each([
  { subject: 'folder', from: '.claude/skills/pdf', to: '.claude/skills/pdf-forms' },
  {
    subject: 'file',
    from: '.claude/skills/pdf/references/a.md',
    to: '.claude/skills/pdf/references/b.md',
  },
])(
  'a skill $subject rename names each linking page it left alone by its path in the brain',
  async ({ subject, from, to }) => {
    const application: Pick<
      BrainApplication,
      'renameDocuments' | 'deleteDocuments' | 'editDocument'
    > = {
      renameDocuments: async () => ({
        ok: true,
        renamed: [],
        cleanupFailures: [],
        links: {
          rewritten: [{ documentPath: storedDocumentPath('guides/forms.md'), rewrites: 1 }],
          skipped: [{ documentPath: storedDocumentPath('notes/busy.md'), reason: 'changing' }],
          notRewritten: { reason: 'storage_full', message: 'no room' },
        },
      }),
      deleteDocuments: undefined,
      editDocument: async () => {
        throw new Error('a rename edits no document');
      },
    };
    const documents = studioSkillDocuments(application, {
      actor: 'agent-test',
      session: 'session',
      refusalHandler: 'test',
    });

    const links =
      subject === 'folder'
        ? await documents.renameFolder(from, to, 'skill-rename')
        : await documents.renameFile(from, to, 'skill-file-rename');

    expect(links).toEqual({
      skipped: [{ path: 'notes/busy.md', reason: 'changing' }],
      notRewritten: { reason: 'storage_full', message: 'no room' },
    });
  },
);

test.each([
  { intent: 'into the trash', options: undefined, expected: {} },
  { intent: 'for good', options: { permanent: true } as const, expected: { permanent: true } },
])(
  'a skill folder deleted $intent asks the project for exactly that',
  async ({ options, expected }) => {
    const requests: unknown[] = [];
    const application: Pick<
      BrainApplication,
      'renameDocuments' | 'deleteDocuments' | 'editDocument'
    > = {
      renameDocuments: async () => {
        throw new Error('a delete renames nothing');
      },
      deleteDocuments: async (request) => {
        requests.push(request);
        return { ok: true, deleted: [] };
      },
      editDocument: async () => {
        throw new Error('a delete edits no document');
      },
    };
    const documents = studioSkillDocuments(application, {
      actor: 'agent-test',
      session: 'session',
      refusalHandler: 'test',
    });

    await documents.deleteFolder('.claude/skills/pdf', 'skill-delete: pdf', options);

    expect(requests).toEqual([
      expect.objectContaining({ scope: 'subtree', path: '.claude/skills/pdf', ...expected }),
    ]);
    if (options === undefined) expect(requests[0]).not.toHaveProperty('permanent');
  },
);
