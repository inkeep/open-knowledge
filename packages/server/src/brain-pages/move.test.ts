import { randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { TEMPLATE_NAME_DETAIL } from '../brain-document-name.ts';
import type { StoreRenameResult } from '../services/store-file-ops.ts';
import { HOSTED_READ_ONLY_SKILL_NAMES, INTERNAL_BUNDLE_SKILL_NAMES } from '../skill-bundles.ts';
import { type DocId, parseDocId } from '../storage/doc-id.ts';
import type { DocRenameRequest, DocRenameResult, FolderNode } from '../storage/providers.ts';
import type { PageWrite } from './context.ts';
import { moveBrainPath } from './move.ts';

const AMBIGUOUS_GRAPH: readonly FolderNode[] = [
  { path: '', childFolders: ['notes'], docs: [storedDocumentPath('notes.md')] },
  { path: 'notes', childFolders: [], docs: [storedDocumentPath('notes/inner.md')] },
];

function page(
  graph: readonly FolderNode[],
  rename: (request: DocRenameRequest, ids: ReadonlyMap<string, DocId>) => StoreRenameResult,
  readOnlySkillNames: ReadonlySet<string> = INTERNAL_BUNDLE_SKILL_NAMES,
): PageWrite {
  const ids = new Map(
    graph.flatMap((node) => node.docs).map((name) => [name, parseDocId(randomUUID())] as const),
  );
  const application: Pick<BrainApplication, 'renameDocuments' | 'readOnlySkillNames'> & {
    readonly docRegistry: Pick<
      BrainApplication['docRegistry'],
      'folderGraph' | 'idForPath' | 'pathForId'
    >;
  } = {
    docRegistry: {
      folderGraph: () => graph,
      idForPath: (name) => ids.get(name),
      pathForId: () => undefined,
    },
    readOnlySkillNames,
    renameDocuments: async (request) => rename(request, ids),
  };
  return {
    application: application as BrainApplication,
    attribution: { actor: 'person', session: 's', summary: undefined },
    writerKey: 'person',
    requestId: 'request-1',
  };
}

function renamed(request: DocRenameRequest, ids: ReadonlyMap<string, DocId>): DocRenameResult {
  return {
    ok: true,
    renamed: [
      {
        id: ids.get(request.from) ?? parseDocId(randomUUID()),
        from: storedDocumentPath(request.from),
        to: storedDocumentPath(request.to),
      },
    ],
  };
}

describe('moveBrainPath — bare-path scope against the registry namespace', () => {
  test('an ambiguous bare name moves the folder: the verb receives subtree scope', async () => {
    const requests: DocRenameRequest[] = [];
    const result = await moveBrainPath(
      page(AMBIGUOUS_GRAPH, (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      }),
      { fromPath: 'notes', toPath: 'archive' },
    );
    expect(requests.map(({ scope, from, to }) => ({ scope, from, to }))).toEqual([
      { scope: 'subtree', from: 'notes', to: 'archive' },
    ]);
    expect(result.renamed).toEqual([{ fromPath: 'notes', toPath: 'archive' }]);
  });

  test('a doc path selects the doc even when a folder shares its stem', async () => {
    const requests: DocRenameRequest[] = [];
    await moveBrainPath(
      page(AMBIGUOUS_GRAPH, (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      }),
      { fromPath: 'notes.md', toPath: 'plan.md' },
    );
    expect(requests.map(({ scope, from, to }) => ({ scope, from, to }))).toEqual([
      { scope: 'doc', from: 'notes.md', to: 'plan.md' },
    ]);
  });

  test('a doc path with no folder beside it moves the doc and keeps its extension', async () => {
    const requests: DocRenameRequest[] = [];
    await moveBrainPath(
      page(
        [{ path: '', childFolders: [], docs: [storedDocumentPath('guide.md')] }],
        (request, ids) => {
          requests.push(request);
          return renamed(request, ids);
        },
      ),
      { fromPath: 'guide.md', toPath: 'howto' },
    );
    expect(requests.map(({ scope, from, to }) => ({ scope, from, to }))).toEqual([
      { scope: 'doc', from: 'guide.md', to: 'howto.md' },
    ]);
  });

  test('a doc path beside a stored file named by its stem moves the doc', async () => {
    const requests: DocRenameRequest[] = [];
    await moveBrainPath(
      page(
        [
          {
            path: '',
            childFolders: [],
            docs: [storedDocumentPath('guide.md')],
            assets: [{ path: 'guide' }],
          },
        ],
        (request, ids) => {
          requests.push(request);
          return renamed(request, ids);
        },
      ),
      { fromPath: 'guide.md', toPath: 'howto.md' },
    );
    expect(requests.map(({ scope, from, to }) => ({ scope, from, to }))).toEqual([
      { scope: 'doc', from: 'guide.md', to: 'howto.md' },
    ]);
  });

  test('an explicit file kind moves the doc even when a folder shadows the name', async () => {
    const requests: DocRenameRequest[] = [];
    await moveBrainPath(
      page(AMBIGUOUS_GRAPH, (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      }),
      { kind: 'file', fromPath: 'notes.md', toPath: 'archive' },
    );
    expect(requests.map(({ scope }) => scope)).toEqual(['doc']);
  });

  test('an explicit folder kind moves the folder even when a doc shares the name', async () => {
    const requests: DocRenameRequest[] = [];
    await moveBrainPath(
      page(AMBIGUOUS_GRAPH, (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      }),
      { kind: 'folder', fromPath: 'notes', toPath: 'archive' },
    );
    expect(requests.map(({ scope }) => scope)).toEqual(['subtree']);
  });
});

describe('moveBrainPath — a text document renamed to a name that is not a document', () => {
  const TEXT_GRAPH: readonly FolderNode[] = [
    { path: '', childFolders: ['notes'], docs: [] },
    { path: 'notes', childFolders: [], docs: [storedDocumentPath('notes/app.ts')] },
  ];

  test.each(['asset', 'file'] as const)(
    'a %s-kind rename of notes/app.ts to notes/app.bak is refused, names why and renames nothing',
    async (kind) => {
      const requests: DocRenameRequest[] = [];
      await expect(
        moveBrainPath(
          page(TEXT_GRAPH, (request, ids) => {
            requests.push(request);
            return renamed(request, ids);
          }),
          { kind, fromPath: 'notes/app.ts', toPath: 'notes/app.bak' },
        ),
      ).rejects.toMatchObject({
        problem: {
          status: 400,
          type: 'urn:openknowledge:error:invalid-request',
          title:
            'notes/app.ts is a text document, so it can’t be renamed to notes/app.bak, which would make it a stored file. Nothing was renamed. Choose a name with a code, config, text or diagram extension, or use exec mv, which stores it as a file without its history.',
        },
      });
      expect(requests).toEqual([]);
    },
  );

  test('a rename of notes/app.ts to another text name still renames the document', async () => {
    const requests: DocRenameRequest[] = [];
    await moveBrainPath(
      page(TEXT_GRAPH, (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      }),
      { kind: 'file', fromPath: 'notes/app.ts', toPath: 'notes/app2.ts' },
    );
    expect(requests.map(({ scope, from, to }) => ({ scope, from, to }))).toEqual([
      { scope: 'doc', from: 'notes/app.ts', to: 'notes/app2.ts' },
    ]);
  });
});

describe('moveBrainPath — links the move left alone are reported in fixed sentences', () => {
  test.each([
    {
      notRewritten: { reason: 'failed', message: 'storage went away' },
      detail: 'Rewriting the links failed.',
    },
    {
      notRewritten: { reason: 'too_many_linking_documents', cap: 5_000 },
      detail: 'The move would need to update links in more than the limit of 5,000 documents.',
    },
    {
      notRewritten: { reason: 'too_much_linking_text', cap: 5_000 },
      detail:
        'The move would need to update links in documents holding more than the limit of 32 MiB of text.',
    },
    {
      notRewritten: { reason: 'storage_full', message: 'no room' },
      detail: 'The brain has run out of storage space.',
    },
    {
      notRewritten: { reason: 'storage_refused', message: 'fence moved' },
      detail: 'Storage stopped accepting writes for the brain.',
    },
    {
      notRewritten: { reason: 'access_refused', refusal: new Error('denied') },
      detail: 'Your brain access could not be confirmed while the links were being rewritten.',
    },
  ] as const)(
    '$notRewritten.reason answers a sentence that names no cause',
    async ({ notRewritten, detail }) => {
      const result = await moveBrainPath(
        page(AMBIGUOUS_GRAPH, (request, ids) => ({
          ...renamed(request, ids),
          links: {
            rewritten: [],
            skipped: [{ documentPath: storedDocumentPath('notes/inner.md'), reason: 'unreadable' }],
            notRewritten,
          },
        })),
        { kind: 'file', fromPath: 'notes.md', toPath: 'archive' },
      );
      expect(result.skippedDocs).toEqual([{ path: 'notes/inner.md', reason: 'unreadable' }]);
      expect(result.linksNotRewritten).toEqual({ reason: notRewritten.reason, detail });
    },
  );
});

describe('moveBrainPath — refusals read as sentences', () => {
  const DOCUMENT_ALREADY_EXISTS = 'urn:openknowledge:error:document-already-exists';
  const DOCUMENT_NOT_FOUND = 'urn:openknowledge:error:document-not-found';
  test.each([
    [
      'a taken destination',
      { kind: 'file', fromPath: 'notes.md', toPath: 'archive' },
      'duplicate',
      409,
      DOCUMENT_ALREADY_EXISTS,
      'Destination already exists.',
    ],
    [
      'a reserved name',
      { kind: 'file', fromPath: 'notes.md', toPath: 'archive' },
      'reserved-name',
      400,
      'urn:openknowledge:error:reserved-document-name',
      'Reserved document names cannot be renamed.',
    ],
    [
      'a folder moved into itself',
      { kind: 'folder', fromPath: 'notes', toPath: 'notes/inner/archive' },
      'into-own-subtree',
      400,
      'urn:openknowledge:error:invalid-request',
      'Cannot move a folder into its own subtree.',
    ],
    [
      'a missing file',
      { kind: 'file', fromPath: 'notes.md', toPath: 'archive' },
      'not-found',
      404,
      DOCUMENT_NOT_FOUND,
      'File does not exist.',
    ],
    [
      'a missing folder',
      { kind: 'folder', fromPath: 'notes', toPath: 'archive' },
      'not-found',
      404,
      DOCUMENT_NOT_FOUND,
      'Folder does not exist.',
    ],
    [
      'a vanished registry folder with no kind',
      { fromPath: 'notes', toPath: 'archive' },
      'not-found',
      404,
      DOCUMENT_NOT_FOUND,
      'Folder does not exist.',
    ],
    [
      'a vanished registry document with no kind',
      { fromPath: 'notes/inner.md', toPath: 'archive' },
      'not-found',
      404,
      DOCUMENT_NOT_FOUND,
      'File does not exist.',
    ],
    [
      'an unknown path with no kind',
      { fromPath: 'notes/gone.md', toPath: 'archive' },
      'not-found',
      404,
      DOCUMENT_NOT_FOUND,
      'Source does not exist.',
    ],
  ] as const)(
    '%s answers with a sentence title',
    async (_label, input, reason, status, type, title) => {
      const refusal = moveBrainPath(
        page(AMBIGUOUS_GRAPH, () => ({ ok: false, reason }) as DocRenameResult),
        input,
      );
      await expect(refusal).rejects.toMatchObject({ problem: { status, type, title } });
    },
  );
});

test('a move of a __template__/ name is refused as reserved, with the reserved-name detail', async () => {
  const requests: DocRenameRequest[] = [];
  await expect(
    moveBrainPath(
      page([{ path: '', childFolders: [], docs: [] }], (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      }),
      { kind: 'file', fromPath: '__template__/notes/daily', toPath: 'notes/daily' },
    ),
  ).rejects.toMatchObject({
    problem: {
      status: 400,
      type: 'urn:openknowledge:error:reserved-document-name',
      title: "'__template__/notes/daily' is a reserved document name.",
      options: { detail: TEMPLATE_NAME_DETAIL },
    },
  });
  expect(requests).toEqual([]);
});

test.each(['.claude/skills/openknowledge', '.agents/skills/openknowledge-write-skill'])(
  'a folder moved onto the built-in skill folder %s is refused as reserved',
  async (toPath) => {
    const requests: DocRenameRequest[] = [];
    await expect(
      moveBrainPath(
        page(
          [
            { path: '', childFolders: ['.claude'], docs: [] },
            { path: '.claude', childFolders: ['.claude/skills'], docs: [] },
            { path: '.claude/skills', childFolders: ['.claude/skills/squatter'], docs: [] },
            {
              path: '.claude/skills/squatter',
              childFolders: [],
              docs: [storedDocumentPath('.claude/skills/squatter/SKILL.md')],
            },
          ],
          (request, ids) => {
            requests.push(request);
            return renamed(request, ids);
          },
        ),
        { kind: 'folder', fromPath: '.claude/skills/squatter', toPath },
      ),
    ).rejects.toMatchObject({
      problem: { status: 400, type: 'urn:openknowledge:error:reserved-document-name' },
    });
    expect(requests).toEqual([]);
  },
);

test.each([
  { fromPath: 'notes', toPath: '.claude' },
  { fromPath: 'notes/skills', toPath: '.agents/skills' },
])(
  'moving $fromPath to $toPath, which would carry a folder onto a built-in skill folder, is refused as reserved',
  async ({ fromPath, toPath }) => {
    const requests: DocRenameRequest[] = [];
    await expect(
      moveBrainPath(
        page(
          [
            { path: '', childFolders: ['notes'], docs: [] },
            { path: 'notes', childFolders: ['notes/skills'], docs: [] },
            { path: 'notes/skills', childFolders: ['notes/skills/openknowledge'], docs: [] },
            {
              path: 'notes/skills/openknowledge',
              childFolders: [],
              docs: [storedDocumentPath('notes/skills/openknowledge/SKILL.md')],
            },
          ],
          (request, ids) => {
            requests.push(request);
            return renamed(request, ids);
          },
        ),
        { kind: 'folder', fromPath, toPath },
      ),
    ).rejects.toMatchObject({
      problem: { status: 400, type: 'urn:openknowledge:error:reserved-document-name' },
    });
    expect(requests).toEqual([]);
  },
);

test('the built-in skill folder can still be moved away', async () => {
  const requests: DocRenameRequest[] = [];
  await moveBrainPath(
    page(
      [
        { path: '', childFolders: ['.claude'], docs: [] },
        { path: '.claude', childFolders: ['.claude/skills'], docs: [] },
        { path: '.claude/skills', childFolders: ['.claude/skills/openknowledge'], docs: [] },
        {
          path: '.claude/skills/openknowledge',
          childFolders: [],
          docs: [storedDocumentPath('.claude/skills/openknowledge/SKILL.md')],
        },
      ],
      (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      },
    ),
    { kind: 'folder', fromPath: '.claude/skills/openknowledge', toPath: '.claude/skills/my-guide' },
  );
  expect(requests.map(({ scope }) => scope)).toEqual(['subtree']);
});

test('a hosted brain lets a folder move onto the write-skill folder it does not install', async () => {
  const requests: DocRenameRequest[] = [];
  await moveBrainPath(
    page(
      [
        { path: '', childFolders: ['.agents'], docs: [] },
        { path: '.agents', childFolders: ['.agents/skills'], docs: [] },
        { path: '.agents/skills', childFolders: ['.agents/skills/draft'], docs: [] },
        {
          path: '.agents/skills/draft',
          childFolders: [],
          docs: [storedDocumentPath('.agents/skills/draft/SKILL.md')],
        },
      ],
      (request, ids) => {
        requests.push(request);
        return renamed(request, ids);
      },
      HOSTED_READ_ONLY_SKILL_NAMES,
    ),
    {
      kind: 'folder',
      fromPath: '.agents/skills/draft',
      toPath: '.agents/skills/openknowledge-write-skill',
    },
  );
  expect(requests.map(({ scope }) => scope)).toEqual(['subtree']);
});

test.each(['aux/page.md', ' /x.md', 'a//b.md', 'what?.md', 'bad.', 'a'.repeat(254)])(
  'rejects destination %s before moving',
  async (toPath) => {
    await expect(
      moveBrainPath(page(AMBIGUOUS_GRAPH, renamed), { fromPath: 'notes.md', toPath }),
    ).rejects.toMatchObject({ problem: { status: 400 } });
  },
);
test('a legacy name can be renamed to a portable path', async () => {
  const fromPath = storedDocumentPath('bad?.md');
  const toPath = 'notes..v2.md';
  const write = page([{ path: '', childFolders: [], docs: [fromPath] }], renamed);
  expect((await moveBrainPath(write, { fromPath, toPath })).renamed).toEqual([
    { fromPath, toPath },
  ]);
});
