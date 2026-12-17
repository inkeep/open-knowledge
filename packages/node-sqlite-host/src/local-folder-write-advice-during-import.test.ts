import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { linkTablesReadiness } from '@inkeep/openknowledge-sqlite-storage/link-tables/readiness';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

interface WriteAdvice {
  readonly brokenLinks?: unknown;
  readonly warnings?: unknown;
  readonly hints?: unknown;
}

const IMPORT_WINDOW = { kind: 'not-ready', condition: 'import-window' };

let root: string;
let brain: LocalFolderBrain | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-write-advice-during-import-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
});

afterEach(async () => {
  try {
    await brain?.close();
  } finally {
    brain = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

async function startFolder(writeAdviceWarmMs?: number) {
  const folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(join(folder, 'notes'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'solo.md'), '# Solo\n');
  await writeFile(join(folder, 'notes', 'INDEX.md'), '# Notes\n');
  await writeFile(join(folder, 'notes', 'source.md'), '# Source\n\nSee [[notes/linked]].\n');
  await writeFile(join(folder, 'notes', 'linked.md'), '# Linked\n');
  await writeFile(join(folder, 'notes', 'orphan.md'), '# Orphan\n');
  await mkdir(join(folder, 'drafts'), { recursive: true });
  await writeFile(join(folder, 'drafts', 'orphan.md'), '# Draft\n');
  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    serving: new Promise<void>(() => {}),
    ...(writeAdviceWarmMs === undefined ? {} : { writeAdviceWarmMs }),
  });
  await brain.opening;
  const running = brain;
  const { db } = running.localBrain.project;
  const readiness = () => db.transaction((tx) => linkTablesReadiness(tx, db.now()));
  const mirroredHeads = async () =>
    (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]?.n;
  const write = async (documentPath: string, text: string): Promise<WriteAdvice> => {
    const response = await writeDocumentAt(
      'http://127.0.0.1/v1/brains/local',
      `${documentPath}.md`,
      { content: `${text}\n\nSee [[missing-page]].\n`, mode: 'replace' },
      {
        headers: { [SESSION_ID_HEADER]: 'advice' },
        send: (url, init) => running.fetch(new Request(url, asCli(init))),
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const { brokenLinks, warnings, hints } = (await response.json()) as WriteAdvice;
    return { brokenLinks, warnings, hints };
  };
  const drainThroughLinkRead = async () => {
    const backlinks = await running.fetch(
      new Request('http://127.0.0.1/v1/brains/local/links/backlinks?path=notes/linked.md', {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(backlinks.status, await backlinks.clone().text()).toBe(200);
    expect(await readiness()).toEqual({ kind: 'ready' });
  };
  await running.settleStoreWrites();
  expect(await readiness()).toEqual(IMPORT_WINDOW);
  expect(await mirroredHeads()).toBe(0);
  return { folder, running, readiness, write, drainThroughLinkRead };
}

const PAGES = ['solo', 'notes/linked', 'notes/orphan'];

function expectEqualAdviceForPagesWithoutTheHint(during: WriteAdvice[], after: WriteAdvice[]) {
  const [soloDuring, linkedDuring, orphanDuring] = during;
  const [soloAfter, linkedAfter, orphanAfter] = after;
  expect(soloDuring?.brokenLinks).toEqual([
    expect.objectContaining({ resolvedTo: 'missing-page', reason: 'no_such_document' }),
  ]);
  expect(soloDuring).toEqual(soloAfter);
  expect(linkedDuring).toEqual(linkedAfter);
  expect(orphanAfter?.hints).toEqual([
    expect.objectContaining({
      kind: 'orphan',
      candidates: [expect.objectContaining({ path: 'notes/INDEX.md' })],
    }),
  ]);
  return { orphanDuring, orphanAfter };
}

test('an agent write whose link warm cannot mirror every waiting page within its cap answers the advice it answers after the drain, except the hub hint for an unlinked page, which the first write after the drain gives', async () => {
  const { readiness, write, drainThroughLinkRead } = await startFolder(0);

  const during: WriteAdvice[] = [];
  for (const page of PAGES) during.push(await write(page, 'Written while the import mirrors.'));
  expect(await readiness()).toEqual(IMPORT_WINDOW);

  await drainThroughLinkRead();
  const after: WriteAdvice[] = [];
  for (const page of PAGES) after.push(await write(page, 'Written once the import has mirrored.'));

  const { orphanDuring, orphanAfter } = expectEqualAdviceForPagesWithoutTheHint(during, after);
  expect(orphanDuring).toEqual({ ...orphanAfter, hints: [] });
}, 60_000);

test('an agent write whose link warm mirrors every waiting page within its cap answers exactly the advice it answers after the drain, hub hint included', async () => {
  const { readiness, write, drainThroughLinkRead } = await startFolder(1_000);

  const during: WriteAdvice[] = [];
  for (const page of PAGES) during.push(await write(page, 'Written while the import mirrors.'));
  expect(await readiness()).toEqual({ kind: 'ready' });

  await drainThroughLinkRead();
  const after: WriteAdvice[] = [];
  for (const page of PAGES) after.push(await write(page, 'Written once the import has mirrored.'));

  const { orphanDuring, orphanAfter } = expectEqualAdviceForPagesWithoutTheHint(during, after);
  expect(orphanDuring).toEqual(orphanAfter);
}, 60_000);

test('a hub saved from outside the app opens no import window, so the next agent write gives an unlinked page in its folder the hint without warming', async () => {
  const { folder, running, readiness, write, drainThroughLinkRead } = await startFolder(0);
  await drainThroughLinkRead();
  expect((await write('drafts/orphan', 'No hub here yet.')).hints).toEqual([]);

  await writeFile(join(folder, 'drafts', 'README.md'), '# Drafts\n');
  await running.localBrain.files.reconcile();
  expect(
    running.localBrain.storage.docRegistry.idForPath(storedDocumentPath('drafts/README.md')),
  ).toBeDefined();
  expect(await readiness()).toEqual({ kind: 'ready' });

  expect((await write('drafts/orphan', 'Saved next to a hub.')).hints).toEqual([
    expect.objectContaining({
      kind: 'orphan',
      candidates: [expect.objectContaining({ path: 'drafts/README.md' })],
    }),
  ]);
}, 60_000);
