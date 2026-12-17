import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type {
  BacklinksSuccess,
  FileEntry,
  ForwardLinksSuccess,
} from '@inkeep/openknowledge-core/schemas/api';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export const LINKS_PANEL_FOLDER: ReadonlyMap<string, Uint8Array> = new Map([
  ['src/app.ts', utf8('export const answer = 42;\n')],
  ['Makefile', utf8('build:\n\techo building\n')],
  ['config.yaml', utf8('name: fixture\n')],
  ['flow.mmd', utf8('graph TD\n  A --> B\n')],
  [
    'board.excalidraw',
    utf8(
      '{\n  "type": "excalidraw",\n  "version": 2,\n  "source": "fixture",\n  "elements": [],\n  "appState": {},\n  "files": {}\n}\n',
    ),
  ],
  ['target.md', utf8('---\nicon: 🎯\n---\n\n# Target\n\nTarget body.\n')],
  ['pageA.md', utf8('# Page A\n\nSee [[src/app.ts]] for the code.\n')],
  ['pageB.md', utf8('# Page B\n\nOpen [the app](src/app.ts) and [the target](target.md).\n')],
  [
    'pageC.md',
    utf8(
      '# Page C\n\nSee [[Makefile]], [the flow](flow.mmd), [the config](config.yaml) and [[board.excalidraw]].\n',
    ),
  ],
]);

export interface LinkedTextDocument {
  readonly documentPath: string;
  readonly linkedFrom: readonly string[];
}

export const LINKED_TEXT_DOCUMENTS: readonly LinkedTextDocument[] = [
  { documentPath: 'src/app.ts', linkedFrom: ['Page A', 'Page B'] },
  { documentPath: 'Makefile', linkedFrom: ['Page C'] },
  { documentPath: 'config.yaml', linkedFrom: ['Page C'] },
  { documentPath: 'flow.mmd', linkedFrom: ['Page C'] },
  { documentPath: 'board.excalidraw', linkedFrom: ['Page C'] },
];

const RECORDED_AT = '2026-12-10T18:26:54.758Z';

const recordedDocument = (
  path: string,
  title: string,
  documentType: 'markdown' | 'text',
  size: number,
): FileEntry => ({
  kind: 'document',
  id: generateResourceId('document'),
  brainId: generateResourceId('brain'),
  path,
  createdAt: RECORDED_AT,
  updatedAt: RECORDED_AT,
  title,
  documentType,
  size,
  version: `${crypto.randomUUID()}.1`,
  executable: false,
});

export const RECORDED_FILE_ITEMS: readonly FileEntry[] = [
  {
    kind: 'asset',
    id: generateResourceId('asset'),
    brainId: generateResourceId('brain'),
    path: '.ok-test-sandbox',
    createdAt: RECORDED_AT,
    updatedAt: RECORDED_AT,
    size: 0,
    contentType: 'text/plain',
    assetClass: 'text',
    mediaKind: 'text',
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    etag: '"sha256-e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"',
    executable: false,
    status: 'complete',
    assetReason: null,
  },
  recordedDocument('src/app.ts', 'src/app.ts', 'text', 26),
  recordedDocument('board.excalidraw', 'board.excalidraw', 'text', 117),
  recordedDocument('config.yaml', 'config.yaml', 'text', 14),
  recordedDocument('flow.mmd', 'flow.mmd', 'text', 19),
  recordedDocument('Makefile', 'Makefile', 'text', 22),
  recordedDocument('pageA.md', 'Page A', 'markdown', 43),
  recordedDocument('pageB.md', 'Page B', 'markdown', 66),
  recordedDocument('pageC.md', 'Page C', 'markdown', 102),
  {
    kind: 'folder',
    id: generateResourceId('folder'),
    brainId: generateResourceId('brain'),
    path: 'src',
    createdAt: RECORDED_AT,
    updatedAt: RECORDED_AT,
    hasChildren: true,
  },
  recordedDocument('target.md', 'Target', 'markdown', 43),
];

function recordedDocumentId(path: string): string {
  const index = [...LINKS_PANEL_FOLDER.keys()].indexOf(path);
  if (index < 0) throw new Error(`${path} is not in the Links tab fixture folder`);
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
}

function backlinksOf(backlinks: readonly (readonly [string, string])[]): BacklinksSuccess {
  return {
    items: backlinks.map(([path, title]) => ({
      id: recordedDocumentId(path),
      path,
      title,
      anchor: null,
    })),
    nextCursor: null,
    unindexedDocuments: [],
    unindexedDocumentCount: 0,
  };
}

export const RECORDED_BACKLINKS: ReadonlyMap<string, BacklinksSuccess> = new Map([
  [
    'src/app.ts',
    backlinksOf([
      ['pageA.md', 'Page A'],
      ['pageB.md', 'Page B'],
    ]),
  ],
  ['Makefile', backlinksOf([['pageC.md', 'Page C']])],
  ['config.yaml', backlinksOf([['pageC.md', 'Page C']])],
  ['flow.mmd', backlinksOf([['pageC.md', 'Page C']])],
  ['board.excalidraw', backlinksOf([['pageC.md', 'Page C']])],
  ['target.md', backlinksOf([['pageB.md', 'Page B']])],
]);

export const RECORDED_FORWARD_LINKS: ReadonlyMap<string, ForwardLinksSuccess> = new Map(
  [...RECORDED_BACKLINKS.keys()].map((path) => [path, { items: [], nextCursor: null, assets: [] }]),
);

function withoutHistory<Facts extends { readonly historyBytes: unknown }>(facts: Facts) {
  const { historyBytes: _historyBytes, ...rest } = facts;
  return rest;
}

export function fileItemFacts(item: FileEntry) {
  const {
    id: _id,
    brainId: _brainId,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...facts
  } = item;
  const stored = 'historyBytes' in facts ? withoutHistory(facts) : facts;
  if (stored.kind !== 'document') return stored;
  const { version: _version, ...documentFacts } = stored;
  return documentFacts;
}

export function backlinkFacts(response: BacklinksSuccess) {
  return {
    items: response.items.map(({ path, title, anchor }) => ({ path, title, anchor })),
    unindexedDocuments: response.unindexedDocuments,
    unindexedDocumentCount: response.unindexedDocumentCount,
  };
}
