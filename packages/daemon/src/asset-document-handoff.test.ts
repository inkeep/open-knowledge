import { describe, expect, test } from 'vitest';
import {
  type HandoffListing,
  handoffBase,
  storedFilesReplacedByDocuments,
} from './asset-document-handoff.ts';
import {
  type AssetId,
  type AssetRecord,
  type AssetSettlement,
  type PathFold,
  pathFold,
  type RelPath,
  sha256Bytes,
} from './asset-model.ts';

const encoder = new TextEncoder();
const SETTLED = 'export const answer = 42;\r\n';
const SETTLED_SHA = sha256Bytes(encoder.encode(SETTLED));

function settled(assetId: string, relPath: string, extra: Partial<AssetSettlement> = {}) {
  const settlement: AssetSettlement = {
    assetId: assetId as AssetId,
    relPath: relPath as RelPath,
    relPathFold: pathFold(relPath),
    sha256: SETTLED_SHA,
    byteLength: SETTLED.length,
    hints: null,
    seq: 1,
    ...extra,
  };
  return settlement;
}

function record(assetId: string, path: string): AssetRecord {
  return { assetId: assetId as AssetId, path: path as RelPath, sha256: SETTLED_SHA };
}

function listing(overrides: Partial<HandoffListing>): HandoffListing {
  return { assets: [], uploads: [], documents: [], ...overrides };
}

const NO_UPLOADS: ReadonlySet<PathFold> = new Set();

describe('which stored files the cloud replaced with a document at the same path', () => {
  const app = settled('asset-app', 'src/app.ts');
  const document = { docName: 'src/app.ts', relPath: 'src/app.ts' };

  test('a settled file whose record is gone and whose path a document holds is handed off', () => {
    expect(
      storedFilesReplacedByDocuments([app], NO_UPLOADS, listing({ documents: [document] })),
    ).toEqual([{ settlement: app, docName: 'src/app.ts', relPath: 'src/app.ts' }]);
  });

  test('a page whose path differs from its document name is handed off under its document name', () => {
    const readme = settled('asset-readme', 'README.md');
    expect(
      storedFilesReplacedByDocuments(
        [readme],
        NO_UPLOADS,
        listing({ documents: [{ docName: 'README', relPath: 'README.md' }] }),
      ),
    ).toEqual([{ settlement: readme, docName: 'README', relPath: 'README.md' }]);
  });

  test('nothing is handed off while the record, another record, an upload or a pending upload holds the path', () => {
    const cases: readonly [HandoffListing, ReadonlySet<PathFold>][] = [
      [
        listing({ documents: [document], assets: [record('asset-app', 'src/moved.ts')] }),
        NO_UPLOADS,
      ],
      [
        listing({ documents: [document], assets: [record('asset-other', 'src/app.ts')] }),
        NO_UPLOADS,
      ],
      [
        listing({
          documents: [document],
          uploads: [{ path: 'src/app.ts' as RelPath, state: 'incomplete' }],
        }),
        NO_UPLOADS,
      ],
      [listing({ documents: [document] }), new Set([pathFold('src/app.ts')])],
    ];
    for (const [cloud, uploads] of cases) {
      expect(storedFilesReplacedByDocuments([app], uploads, cloud)).toEqual([]);
    }
  });

  test('nothing is handed off for a document at another spelling or a file kept under another cloud spelling', () => {
    expect(
      storedFilesReplacedByDocuments(
        [app],
        NO_UPLOADS,
        listing({ documents: [{ docName: 'src/App.ts', relPath: 'src/App.ts' }] }),
      ),
    ).toEqual([]);
    expect(
      storedFilesReplacedByDocuments(
        [settled('asset-app', 'src/app.ts', { cloudPath: 'src/App.ts' as RelPath })],
        NO_UPLOADS,
        listing({ documents: [document] }),
      ),
    ).toEqual([]);
    expect(
      storedFilesReplacedByDocuments(
        [settled('asset-app', 'src/app.ts', { cloudSpellingUnknown: true })],
        NO_UPLOADS,
        listing({ documents: [document] }),
      ),
    ).toEqual([]);
  });
});

describe('the base a handed-off file starts from', () => {
  const local = (text: string) => ({ text, bytes: encoder.encode(text) });

  async function* history(...texts: string[]) {
    yield* texts;
  }

  test('equal local and cloud texts need no base', async () => {
    expect(
      await handoffBase(SETTLED_SHA, local('changed on both\n'), 'changed on both\n', history()),
    ).toEqual({ kind: 'same' });
  });

  test('an unedited local file is the base when only the cloud changed', async () => {
    expect(
      await handoffBase(SETTLED_SHA, local(SETTLED), `${SETTLED}cloud\r\n`, history()),
    ).toEqual({ kind: 'base', text: SETTLED });
  });

  test('the unchanged cloud text is the base when only the local file changed', async () => {
    expect(
      await handoffBase(SETTLED_SHA, local(`${SETTLED}local\r\n`), SETTLED, history()),
    ).toEqual({ kind: 'base', text: SETTLED });
  });

  test('a byte order mark counts toward the settled digest', async () => {
    const marked = `\uFEFF${SETTLED}`;
    expect(await handoffBase(SETTLED_SHA, local(marked), `${SETTLED}cloud\r\n`, history())).toEqual(
      { kind: 'unknown' },
    );
  });

  test('changes on both sides leave no known base without history', async () => {
    expect(
      await handoffBase(
        SETTLED_SHA,
        local(`${SETTLED}local\r\n`),
        `${SETTLED}cloud\r\n`,
        history(),
      ),
    ).toEqual({ kind: 'unknown' });
  });

  test('a version holding the settled text is the base when both sides changed', async () => {
    async function* newestFirst() {
      yield `${SETTLED}cloud\r\n`;
      yield SETTLED;
      throw new Error('read past the settled version');
    }
    expect(
      await handoffBase(
        SETTLED_SHA,
        local(`${SETTLED}local\r\n`),
        `${SETTLED}cloud\r\n`,
        newestFirst(),
      ),
    ).toEqual({ kind: 'base', text: SETTLED });
  });

  test('a version that differs from the settled text is not a base', async () => {
    expect(
      await handoffBase(
        SETTLED_SHA,
        local(`${SETTLED}local\r\n`),
        `${SETTLED}cloud\r\n`,
        history(`${SETTLED}held\r\n`),
      ),
    ).toEqual({ kind: 'unknown' });
  });
});
