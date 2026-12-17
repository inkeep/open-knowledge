import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  call,
  deletePage,
  filesIn,
  makeFolderHostSandbox,
  movePage,
  onDisk,
  openState,
  settledOrRefusal,
  stopLikeACrash,
  stoppedSaveIn,
  unsettledObligations,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const disk = vi.hoisted(() => ({
  stopAt: undefined as string | undefined,
  beforeStop: undefined as (() => void) | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedExchange: async (from: string, to: string, exchange: () => Promise<boolean>) => {
      const exchanged = await server.tracedExchange(from, to, exchange);
      if (disk.stopAt !== undefined && to === disk.stopAt) {
        const beforeStop = disk.beforeStop;
        disk.stopAt = undefined;
        disk.beforeStop = undefined;
        beforeStop?.();
        throw new Error('the host stopped right after the page landed');
      }
      return exchanged;
    },
  };
});

const PAGES = { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' };
const AGENT_TEXT = '# A\n\nAgent line.\n';
const EDITED_OUTSIDE = '# A\n\nEdited outside.\n';

const PAGE_SWAP_HOLDS_A_STOPPED_SAVE = process.platform === 'darwin';

async function pageText(host: LocalFolderHost, documentPath: string): Promise<string | number> {
  const { status, body } = await call(
    host,
    'GET',
    `documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
  );
  return status === 200 ? body.content : status;
}

async function recoveryVersions(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ bytes: Uint8Array }>(
    'SELECT bytes FROM recovery_version',
    [],
  );
  return rows.map(({ bytes }) => Buffer.from(bytes).toString('utf8'));
}

async function liveDocId(host: LocalFolderHost, name: string): Promise<string | undefined> {
  const { rows } = await host.localBrain.project.db.query<{ doc_id: string }>(
    'SELECT doc_id FROM docs WHERE name = ? AND deleted_at IS NULL',
    [`${name}.md`],
  );
  return rows[0]?.doc_id;
}

async function pagesNamed(host: LocalFolderHost, name: string, deletedDocId: string) {
  const { rows } = await host.localBrain.project.db.query<{
    doc_id: string;
    deleted_at: number | null;
  }>('SELECT doc_id, deleted_at FROM docs WHERE name = ?', [`${name}.md`]);
  return {
    deletedPageStaysDeleted: rows.some(
      (row) => row.doc_id === deletedDocId && row.deleted_at !== null,
    ),
    pagesOfItsOwn: rows.filter((row) => row.doc_id !== deletedDocId && row.deleted_at === null)
      .length,
  };
}

async function settle(host: LocalFolderHost) {
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
}

async function filesState(host: LocalFolderHost) {
  return {
    ...(await openState(host)),
    unsettled: await unsettledObligations(host),
    settled: await settledOrRefusal(host),
  };
}

const SETTLED = { conflicts: [], publicationsInFlight: 0, unsettled: [], settled: 'ran' };

async function aPageSaveStoppedOnAnOutsideEdit() {
  const sandbox = await makeFolderHostSandbox(PAGES, 'ok-stopped-save-outside-edit-');
  onTestFinished(() => sandbox.close());
  onTestFinished(() => {
    disk.stopAt = undefined;
    disk.beforeStop = undefined;
  });
  const heldIntake = new Set<string>();
  const heldPublications = new Set<string>();
  const host = await sandbox.start({
    holdIntake: (relPath) => heldIntake.has(relPath),
    holdPublication: (relPath) => heldPublications.has(relPath),
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  const folder = join(sandbox.folder, 'sub');
  const page = join(folder, 'a.md');

  heldIntake.add('sub/a.md');
  disk.stopAt = page;
  disk.beforeStop = () => writeFileSync(page, EDITED_OUTSIDE);
  const { status, body } = await writeAt(
    host,
    'sub/a.md',
    { content: AGENT_TEXT, mode: 'replace' },
    { create: false },
  );
  expect({ status, saved: body.saved }).toEqual({ status: 200, saved: false });
  expect(disk.stopAt).toBeUndefined();
  expect({ ...(await openState(host)), files: filesIn(folder).length }).toEqual({
    conflicts: ['recovery-required'],
    publicationsInFlight: 1,
    files: 3,
  });

  return {
    sandbox,
    host,
    folder,
    page,
    pageId: await liveDocId(host, 'a'),
    releasePage: () => heldIntake.clear(),
    holdPublications: (...relPaths: string[]) => {
      for (const relPath of relPaths) heldPublications.add(relPath);
    },
  };
}

async function crashedWithTheSaveStillStopped(
  stopped: Awaited<ReturnType<typeof aPageSaveStoppedOnAnOutsideEdit>>,
) {
  const atTheStop = join(stopped.sandbox.root, 'database-at-the-stop.sqlite');
  await stopped.host.localBrain.project.db.query('VACUUM INTO ?', [atTheStop]);
  return stoppedSaveIn(await stopLikeACrash(stopped.sandbox, stopped.host, atTheStop));
}

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a page deleted in the app while its save is stopped on another app's edit stays deleted, and its file comes in as a page of its own holding that edit",
  async () => {
    const { host, folder, page, pageId, releasePage } = await aPageSaveStoppedOnAnOutsideEdit();
    if (pageId === undefined) throw new Error('missing page a');

    expect(await deletePage(host, 'sub/a.md')).toBe(200);
    releasePage();
    await settle(host);

    expect({
      folder: filesIn(folder),
      file: await onDisk(page),
      page: await pageText(host, 'sub/a'),
      ...(await pagesNamed(host, 'a', pageId)),
      ...(await filesState(host)),
    }).toEqual({
      folder: ['a.md', 'b.md'],
      file: EDITED_OUTSIDE,
      page: EDITED_OUTSIDE,
      deletedPageStaysDeleted: true,
      pagesOfItsOwn: 1,
      ...SETTLED,
    });
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a page renamed in the app while its save is stopped on another app's edit lands under its new name once its old file is removed by hand, keeping that edit as a recovery version",
  async () => {
    const { host, folder, page, releasePage } = await aPageSaveStoppedOnAnOutsideEdit();

    expect(await movePage(host, 'sub/a.md', 'sub/c.md')).toBe(200);
    await settle(host);
    expect({ folder: filesIn(folder), file: await onDisk(page) }).toEqual({
      folder: ['a.md', 'b.md'],
      file: EDITED_OUTSIDE,
    });

    rmSync(page);
    releasePage();
    await settle(host);

    expect({
      folder: filesIn(folder),
      renamed: await onDisk(join(folder, 'c.md')),
      page: await pageText(host, 'sub/c'),
      oldPage: await pageText(host, 'sub/a'),
      ...(await filesState(host)),
    }).toEqual({
      folder: ['b.md', 'c.md'],
      renamed: AGENT_TEXT,
      page: AGENT_TEXT,
      oldPage: 404,
      ...SETTLED,
    });
    expect(await recoveryVersions(host)).toContain(EDITED_OUTSIDE);
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a page whose file is removed by hand while its save is stopped on another app's edit gets its file back with the page's text, keeping that edit as a recovery version",
  async () => {
    const { host, folder, page, releasePage } = await aPageSaveStoppedOnAnOutsideEdit();

    rmSync(page);
    releasePage();
    await settle(host);

    expect({
      folder: filesIn(folder),
      file: await onDisk(page),
      page: await pageText(host, 'sub/a'),
      ...(await filesState(host)),
    }).toEqual({
      folder: ['a.md', 'b.md'],
      file: AGENT_TEXT,
      page: AGENT_TEXT,
      ...SETTLED,
    });
    expect(await recoveryVersions(host)).toContain(EDITED_OUTSIDE);
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a page deletion recorded while the page's save was stopped on another app's edit settles at the next start, and the file comes in as a page of its own holding that edit",
  async () => {
    const stopped = await aPageSaveStoppedOnAnOutsideEdit();
    const { sandbox, folder, page, pageId } = stopped;
    if (pageId === undefined) throw new Error('missing page a');
    stopped.holdPublications('sub/a.md');
    expect(await deletePage(stopped.host, 'sub/a.md')).toBe(200);

    expect(await crashedWithTheSaveStillStopped(stopped)).toEqual({
      publicationsInFlight: 1,
      unsettled: ['sub/a.md', 'sub/a.md deleted'],
    });
    expect(filesIn(folder)).toHaveLength(3);

    const host = await sandbox.start();
    await host.opening;
    await settle(host);

    expect({
      folder: filesIn(folder),
      file: await onDisk(page),
      page: await pageText(host, 'sub/a'),
      ...(await pagesNamed(host, 'a', pageId)),
      ...(await filesState(host)),
    }).toEqual({
      folder: ['a.md', 'b.md'],
      file: EDITED_OUTSIDE,
      page: EDITED_OUTSIDE,
      deletedPageStaysDeleted: true,
      pagesOfItsOwn: 1,
      ...SETTLED,
    });
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a page rename recorded while the page's save was stopped on another app's edit lands under its new name at the next start once its old file was removed by hand",
  async () => {
    const stopped = await aPageSaveStoppedOnAnOutsideEdit();
    const { sandbox, folder, page } = stopped;
    stopped.holdPublications('sub/a.md', 'sub/c.md');
    expect(await movePage(stopped.host, 'sub/a.md', 'sub/c.md')).toBe(200);

    expect(await crashedWithTheSaveStillStopped(stopped)).toEqual({
      publicationsInFlight: 1,
      unsettled: ['sub/a.md', 'sub/c.md', 'sub/c.md'],
    });
    expect(filesIn(folder)).toHaveLength(3);
    rmSync(page);

    const host = await sandbox.start();
    await host.opening;
    await settle(host);

    expect({
      folder: filesIn(folder),
      renamed: await onDisk(join(folder, 'c.md')),
      page: await pageText(host, 'sub/c'),
      oldPage: await pageText(host, 'sub/a'),
      ...(await filesState(host)),
    }).toEqual({
      folder: ['b.md', 'c.md'],
      renamed: AGENT_TEXT,
      page: AGENT_TEXT,
      oldPage: 404,
      ...SETTLED,
    });
    expect(await recoveryVersions(host)).toContain(EDITED_OUTSIDE);
  },
);

test.runIf(PAGE_SWAP_HOLDS_A_STOPPED_SAVE)(
  "a page whose file was removed by hand while its save was stopped on another app's edit gets its file back with the page's text at the next start, keeping that edit as a recovery version",
  async () => {
    const stopped = await aPageSaveStoppedOnAnOutsideEdit();
    const { sandbox, folder, page } = stopped;
    stopped.holdPublications('sub/a.md');
    rmSync(page);
    await stopped.host.localBrain.files.reconcile();

    expect(await crashedWithTheSaveStillStopped(stopped)).toEqual({
      publicationsInFlight: 1,
      unsettled: ['sub/a.md'],
    });
    expect({ files: filesIn(folder).length, file: await onDisk(page) }).toEqual({
      files: 2,
      file: null,
    });

    const host = await sandbox.start();
    await host.opening;
    await settle(host);

    expect({
      folder: filesIn(folder),
      file: await onDisk(page),
      page: await pageText(host, 'sub/a'),
      ...(await filesState(host)),
    }).toEqual({
      folder: ['a.md', 'b.md'],
      file: AGENT_TEXT,
      page: AGENT_TEXT,
      ...SETTLED,
    });
    expect(await recoveryVersions(host)).toContain(EDITED_OUTSIDE);
  },
);
