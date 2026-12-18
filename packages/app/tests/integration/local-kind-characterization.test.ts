import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  characterizeLocalHost,
  compareLocalKindRows,
  describeLocalKindDifference,
  type ExpectedLocalKindChange,
  fileTreeOpening,
  LOCAL_KIND_FIXTURE,
  type LocalKindField,
  type LocalKindOpening,
  type LocalKindRow,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { pollUntil } from './test-harness';

const BASELINE_URL = new URL('./local-kind-baseline.fixture.json', import.meta.url);
const RECORD = process.env.OK_UPDATE_LOCAL_KIND_BASELINE === '1';

const FIELDS_OF_A_NEW_TEXT_DOCUMENT = [
  'route',
  'documentPath',
  'suffix',
  'markdownBridged',
  'opensAs',
  'linksOut',
  'linksIn',
  'tags',
] as const satisfies readonly LocalKindField[];

const EXPECTED_LOCAL_KIND_CHANGES: readonly ExpectedLocalKindChange[] = [
  ...['.gitignore', 'Dockerfile', 'Makefile'].flatMap((path) =>
    FIELDS_OF_A_NEW_TEXT_DOCUMENT.map((field) => ({
      path,
      field,
      because:
        'an extensionless text file is a document, and a page keeps a name it shares with a text file' as const,
    })),
  ),
  {
    path: 'test.py.md',
    field: 'opensAs',
    because:
      'an extensionless text file is a document, and a page keeps a name it shares with a text file',
  },
  {
    path: 'README.md',
    field: 'linksOut',
    because: 'a document is named by its full path',
    becomes: ['doc:notes.md'],
  },
  { path: 'notes.md', field: 'linksOut', because: 'a page can link to a text document' },
  ...['board.excalidraw', 'config.yaml', 'src/app.ts'].map((path) => ({
    path,
    field: 'linksIn' as const,
    because: 'a page can link to a text document' as const,
  })),
  ...FIELDS_OF_A_NEW_TEXT_DOCUMENT.filter((field) => field !== 'opensAs').map((field) => ({
    path: '.agents/skills/example/scripts/helper.py',
    field,
    because: 'a text file in a skill folder is a document' as const,
  })),
  ...[
    '.agents/skills/example/SKILL.md',
    'LICENSE.md',
    'README.md',
    'notes.md',
    'test.py.md',
  ].flatMap((path) => [
    {
      path,
      field: 'documentPath' as const,
      because: 'a document is named by its full path' as const,
      becomes: path,
    },
    {
      path,
      field: 'suffix' as const,
      because: 'a document is named by its full path' as const,
      becomes: '',
    },
  ]),
  ...['.agents/skills/example/SKILL.md', 'LICENSE.md', 'README.md', 'notes.md'].map((path) => ({
    path,
    field: 'opensAs' as const,
    because: 'a document is named by its full path' as const,
    becomes: { kind: 'document', documentPath: path, editor: 'markdown' },
  })),
  {
    path: 'README.md',
    field: 'linksOut',
    because: 'a document is named by its full path',
    becomes: ['doc:notes.md'],
  },
  {
    path: 'README.md',
    field: 'linksIn',
    because: 'a bare link names the document whose full name it spells',
    becomes: [],
  },
  ...['LICENSE', 'README'].flatMap((path) =>
    FIELDS_OF_A_NEW_TEXT_DOCUMENT.map((field) => ({
      path,
      field,
      because: 'a text file and a page that share a stem are separate documents' as const,
    })),
  ),
  ...FIELDS_OF_A_NEW_TEXT_DOCUMENT.filter((field) => field !== 'opensAs').map((field) => ({
    path: 'test.py',
    field,
    because: 'a text file and a page that share a stem are separate documents' as const,
  })),
  {
    path: 'notes.md',
    field: 'linksIn',
    because: 'a document is named by its full path',
    becomes: ['README.md'],
  },
];

const FOLDER_HOST_FILES_VIEW_CHANGES: readonly ExpectedLocalKindChange[] = [
  'crlf.ts',
  'src/app.ts',
].map((path) => ({
  path,
  field: 'route' as const,
  because: 'the folder host files view lists a code file as the page the project holds' as const,
  becomes: 'document',
}));

const EXPECTED_CHANGES_ON_THIS_HOST: readonly ExpectedLocalKindChange[] = [
  ...EXPECTED_LOCAL_KIND_CHANGES,
  ...FOLDER_HOST_FILES_VIEW_CHANGES,
];

function row(path: string, overrides: Partial<LocalKindRow> = {}): LocalKindRow {
  return {
    path,
    route: 'document',
    documentPath: path,
    suffix: '',
    markdownBridged: false,
    opensAs: { kind: 'document', documentPath: path, editor: 'text' },
    linksOut: [],
    linksIn: [],
    tags: [],
    ...overrides,
  };
}

describe('comparing a local characterization with its baseline', () => {
  test('a changed field is reported with its path and field', () => {
    const comparison = compareLocalKindRows(
      [row('Makefile'), row('notes.md')],
      [row('Makefile', { route: 'asset', tags: ['code-tag'] }), row('notes.md')],
      [],
    );
    expect(comparison.unexpected.map(describeLocalKindDifference)).toEqual([
      'Makefile route: "document" -> "asset"',
      'Makefile tags: [] -> ["code-tag"]',
    ]);
    expect(comparison.unobserved).toEqual([]);
  });

  test('a change on the expected list is accepted and an expected change that did not happen is reported', () => {
    const comparison = compareLocalKindRows(
      [row('Makefile'), row('src/app.ts')],
      [row('Makefile', { route: 'asset' }), row('src/app.ts')],
      [
        {
          path: 'Makefile',
          field: 'route',
          because:
            'an extensionless text file is a document, and a page keeps a name it shares with a text file',
        },
        { path: 'src/app.ts', field: 'linksIn', because: 'a page can link to a text document' },
      ],
    );
    expect(comparison.unexpected).toEqual([]);
    expect(comparison.unobserved).toEqual([
      { path: 'src/app.ts', field: 'linksIn', because: 'a page can link to a text document' },
    ]);
  });

  test('an expected change that names its new value accepts only that value', () => {
    const expected = [
      {
        path: 'Makefile',
        field: 'route' as const,
        because:
          'an extensionless text file is a document, and a page keeps a name it shares with a text file' as const,
        becomes: 'asset',
      },
    ];
    const asset = compareLocalKindRows(
      [row('Makefile')],
      [row('Makefile', { route: 'asset' })],
      expected,
    );
    expect(asset.unexpected).toEqual([]);
    expect(asset.unobserved).toEqual([]);
    const unlisted = compareLocalKindRows(
      [row('Makefile')],
      [row('Makefile', { route: 'unlisted' })],
      expected,
    );
    expect(unlisted.unexpected.map(describeLocalKindDifference)).toEqual([
      'Makefile route: "document" -> "unlisted"',
    ]);
    expect(unlisted.unobserved).toEqual(expected);
  });

  test('a path missing on either side is reported as a whole row', () => {
    const comparison = compareLocalKindRows([row('README')], [row('LICENSE')], []);
    expect(comparison.unexpected.map(({ path, field }) => `${path} ${field}`)).toEqual([
      'LICENSE row',
      'README row',
    ]);
  });
});

describe('local host outcomes for every file kind', () => {
  test('match the recorded baseline except for the expected changes', async () => {
    const first = await characterizeLocalHost();
    const second = await characterizeLocalHost();
    expect(second).toEqual(first);
    expect(first.map(({ path }) => path)).toEqual([...LOCAL_KIND_FIXTURE.keys()].sort());

    if (RECORD)
      writeFileSync(fileURLToPath(BASELINE_URL), `${JSON.stringify(first, null, 2)}\n`, 'utf-8');
    const baseline = JSON.parse(
      readFileSync(fileURLToPath(BASELINE_URL), 'utf-8'),
    ) as LocalKindRow[];
    const comparison = compareLocalKindRows(baseline, first, EXPECTED_CHANGES_ON_THIS_HOST);
    expect(comparison.unexpected.map(describeLocalKindDifference)).toEqual([]);
    expect(comparison.unobserved).toEqual([]);
  }, 120_000);
});

const svgBytes = (size: number): Uint8Array =>
  new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"/>\n`,
  );

const SIDEBAR_FIXTURE: ReadonlyMap<string, Uint8Array> = new Map([
  ...LOCAL_KIND_FIXTURE,
  ['icon.svg', svgBytes(4)],
  ['img/Logo.SVG', svgBytes(8)],
]);

const HOST_OPENED = 'opened';

async function hostAnswerToOpening(port: number, documentPath: string): Promise<string> {
  const doc = new Y.Doc();
  let refusal: string | undefined;
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: documentPath,
    document: doc,
  });
  provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
    refusal = reason;
  });
  try {
    await pollUntil(
      () => provider.isSynced || refusal !== undefined,
      15_000,
      25,
      `the local host to answer an open of ${documentPath}`,
    );
    return refusal ?? HOST_OPENED;
  } finally {
    provider.destroy();
    doc.destroy();
  }
}

describe('a file the local sidebar opens as a document', () => {
  test('is one the local host admits as a document', async () => {
    const { answers, svgOpenings } = await withHarnessLocalHost(
      SIDEBAR_FIXTURE,
      async ({ port }) => {
        const answered = new Map<string, string>();
        const svgOpened = new Map<string, LocalKindOpening>();
        for (const path of [...SIDEBAR_FIXTURE.keys()].sort()) {
          const opening = await fileTreeOpening(port, path);
          if (path.toLowerCase().endsWith('.svg')) svgOpened.set(path, opening);
          if (opening.kind !== 'document') continue;
          answered.set(path, await hostAnswerToOpening(port, opening.documentPath));
        }
        return { answers: answered, svgOpenings: svgOpened };
      },
    );

    expect(Object.fromEntries(svgOpenings)).toEqual({
      'arch.svg': { kind: 'asset' },
      'icon.svg': { kind: 'asset' },
      'img/Logo.SVG': { kind: 'asset' },
    });
    expect([...answers.keys()]).toEqual(
      expect.arrayContaining([
        'flow.mmd',
        'board.excalidraw',
        'Makefile',
        'Dockerfile',
        '.gitignore',
        'notes.md',
        'src/app.ts',
      ]),
    );
    const notAdmitted = [...answers]
      .filter(
        ([, answer]) =>
          answer !== HOST_OPENED && answer !== COLLABORATION_REJECTION.documentNotText,
      )
      .map(([path, answer]) => `${path}: ${answer}`);
    expect(notAdmitted).toEqual([]);
  }, 120_000);
});
