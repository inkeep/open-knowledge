import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { publicationArtifactPath } from './publication.ts';

const key: DocKey = { workspaceId: 'long-name-workspace', docId: 'long-name-document' };
const encoder = new TextEncoder();
const CUSTODY = 'custody.sqlite';

function longestMultiByteStem(): string {
  const probe = mkdtempSync(join(tmpdir(), 'ok-long-name-probe-'));
  try {
    writeFileSync(join(probe, `${'漢'.repeat(252)}.md`), '');
    return '漢'.repeat(252);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw error;
    return '漢'.repeat(84);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const LONGEST_NAMES = [
  { letters: 'plain letters', stem: 'n'.repeat(252) },
  { letters: 'multi-byte letters', stem: longestMultiByteStem() },
];

function snapshot(source: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, source);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

let folder: string;
let custody: CustodyStore;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-long-names-')));
  custody = CustodyStore.open(join(folder, CUSTODY));
});

afterEach(() => {
  custody.close();
  rmSync(folder, { recursive: true, force: true });
});

function folderFiles(): string[] {
  return readdirSync(folder)
    .filter((name) => !name.startsWith(CUSTODY))
    .sort();
}

async function save(
  materializer: Materializer,
  relPath: string,
  content: string,
  seq: number,
  accounted: string | null,
): Promise<void> {
  expect(
    await materializer.materialize({
      key,
      relPath,
      absPath: join(folder, relPath),
      content,
      replicaUpdate: snapshot(content),
      seq,
      accountedBytes: accounted === null ? null : encoder.encode(accounted),
    }),
  ).toMatchObject({ kind: 'settled' });
  expect(await custody.readPublication(key)).toBeNull();
}

test.each(LONGEST_NAMES)(
  'folder sync saves a page at the longest file name this disk holds, in $letters, when it arrives and when it changes, and leaves no temporary file',
  async ({ stem }) => {
    const relPath = `${stem}.md`;
    const materializer = new Materializer({ boundFolder: folder, custody });

    await save(materializer, relPath, 'First.\n', 1, null);
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe('First.\n');

    await save(materializer, relPath, 'Second.\n', 2, 'First.\n');
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe('Second.\n');
    expect(folderFiles()).toEqual([relPath]);
  },
);

test.each(LONGEST_NAMES)(
  'folder sync recovers a save an older version recorded at the longest file name this disk holds, in $letters, before it could write any temporary file, and leaves the file as it was',
  async ({ stem }) => {
    const relPath = `${stem}.md`;
    writeFileSync(join(folder, relPath), 'Accounted.\n');
    custody.writePublication(key, {
      version: 2,
      id: randomUUID(),
      seq: 2,
      relPath,
      accountedBytes: encoder.encode('Accounted.\n'),
      incomingBytes: encoder.encode('Incoming.\n'),
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      publicationSucceeded: false,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: null,
      phase: 'prepared',
      holdReason: null,
    });

    const recovered = await new Materializer({ boundFolder: folder, custody }).recover(key);

    expect(recovered).toMatchObject({ kind: 'recovered', state: 'untouched', relPath });
    expect(readFileSync(join(folder, relPath), 'utf8')).toBe('Accounted.\n');
    expect(folderFiles()).toEqual([relPath]);
  },
);

test('folder sync records that a save it starts names its temporary files after the digest of the file name, and writes its draft under that name even when the page is called note.md', async () => {
  const relPath = 'note.md';
  const interrupted = new Error('interrupted after writing the publication draft');
  const materializer = new Materializer({
    boundFolder: folder,
    custody,
    fsAdapter: {
      ...daemonFsAdapter,
      async writeFile(path, content, options) {
        await daemonFsAdapter.writeFile(path, content, options);
        throw interrupted;
      },
    },
  });

  const failure = await materializer
    .materialize({
      key,
      relPath,
      absPath: join(folder, relPath),
      content: 'Saved.\n',
      replicaUpdate: snapshot('Saved.\n'),
      seq: 1,
      accountedBytes: null,
    })
    .catch((error: unknown) => error);

  expect(failure).toBe(interrupted);
  const record = await custody.readPublication(key);
  if (record === null) throw new Error('Expected the interrupted save to stay recorded');
  expect(record.shortArtifactNames).toBe(true);
  expect(folderFiles()).toEqual([
    publicationArtifactPath(relPath, { id: record.id, shortArtifactNames: true }, 'draft'),
  ]);
});

const WHOLE_PATH_LIMIT: Partial<Record<NodeJS.Platform, number>> = { darwin: 1024, linux: 4096 };

function nestedFolders(length: number): string {
  let relPath = '';
  for (;;) {
    const room = length - relPath.length - (relPath === '' ? 0 : 1);
    if (room <= 0) return relPath;
    relPath += `${relPath === '' ? '' : '/'}${'d'.repeat(Math.min(200, room))}`;
  }
}

test("folder sync fails a save with the disk's name-too-long error and leaves nothing in the folder when the folder path leaves the disk no room to create its temporary file", async (ctx) => {
  const limit = WHOLE_PATH_LIMIT[process.platform];
  ctx.skip(
    limit === undefined,
    'only macOS and Linux refuse a whole path this short; Windows paths reach 32767 units',
  );
  const folders = nestedFolders(limit - 40 - folder.length - 1);
  mkdirSync(join(folder, folders), { recursive: true });
  const relPath = `${folders}/a.md`;

  const failure = await new Materializer({ boundFolder: folder, custody })
    .materialize({
      key,
      relPath,
      absPath: join(folder, relPath),
      content: 'Saved.\n',
      replicaUpdate: snapshot('Saved.\n'),
      seq: 1,
      accountedBytes: null,
    })
    .catch((error: unknown) => error);

  expect(failure).toMatchObject({ code: 'ENAMETOOLONG' });
  expect(readdirSync(join(folder, folders))).toEqual([]);
});
