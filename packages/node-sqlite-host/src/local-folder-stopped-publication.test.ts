import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { makeFolderHostSandbox, movePage } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const landing = vi.hoisted(() => ({
  stopAt: undefined as string | undefined,
  beforeStop: undefined as (() => void) | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      await server.tracedRename(from, to, publish);
      if (landing.stopAt === undefined || to !== landing.stopAt) return;
      const beforeStop = landing.beforeStop;
      landing.stopAt = undefined;
      landing.beforeStop = undefined;
      beforeStop?.();
      throw new Error('the host stopped right after the page landed at its new name');
    },
  };
});

const SAVED = '# Old\n\nShared paragraph.\n\nTail.\n';
const EDITED_OUTSIDE = '# Old\n\nShared paragraph, edited outside.\n\nTail.\n';
const RECOVERY_REFUSED = 'publication-recovery-refused:';
const TOUCHED_AT = new Date('2031-01-01T00:00:00Z');

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  return rows.map(({ reason }) => reason);
}

async function publicationsInFlight(host: LocalFolderHost): Promise<number> {
  const { rows } = await host.localBrain.project.db.query<{ count: number }>(
    "SELECT count(*) AS count FROM pending_op WHERE op_id = 'ok:publication:v1'",
    [],
  );
  return Number(rows[0]?.count);
}

function onDisk(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function documentText(host: LocalFolderHost, docName: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function renameStoppedAfterLanding(
  changeOldFile: (paths: { readonly oldFile: string; readonly root: string }) => void,
) {
  const sandbox = await makeFolderHostSandbox({ 'old.md': SAVED }, 'ok-stopped-publication-');
  onTestFinished(() => sandbox.close());
  const heldIntake = new Set(['old.md']);
  const host = await sandbox.start({ holdIntake: (relPath) => heldIntake.has(relPath) });
  const oldFile = join(sandbox.folder, 'old.md');
  const newFile = join(sandbox.folder, 'renamed.md');
  onTestFinished(() => {
    landing.stopAt = undefined;
    landing.beforeStop = undefined;
  });
  landing.stopAt = newFile;
  landing.beforeStop = () => changeOldFile({ oldFile, root: sandbox.root });

  expect(await movePage(host, 'old.md', 'renamed.md')).toBe(200);
  await host.localBrain.files.reconcile();

  expect(landing.stopAt).toBeUndefined();
  return { host, oldFile, newFile, releaseIntake: () => heldIntake.clear() };
}

async function expectPublicationInFlight(host: LocalFolderHost, newFile: string): Promise<void> {
  expect({ inFlight: await publicationsInFlight(host), renamed: await onDisk(newFile) }).toEqual({
    inFlight: 1,
    renamed: SAVED,
  });
}

test('a renamed page whose publication stopped after its old file was edited reaches its new name once the edit is undone', async () => {
  const { host, oldFile, newFile, releaseIntake } = await renameStoppedAfterLanding(({ oldFile }) =>
    writeFileSync(oldFile, EDITED_OUTSIDE),
  );
  await expectPublicationInFlight(host, newFile);
  expect(await openConflicts(host)).toEqual(['rename-versus-external-edit']);

  await writeFile(oldFile, SAVED);
  releaseIntake();
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    inFlight: await publicationsInFlight(host),
    old: await onDisk(oldFile),
    renamed: await onDisk(newFile),
    page: await documentText(host, 'renamed'),
  }).toEqual({ conflicts: [], inFlight: 0, old: null, renamed: SAVED, page: SAVED });
});

test('a renamed page whose publication stopped after its old file was only touched reaches its new name', async () => {
  const { host, oldFile, newFile, releaseIntake } = await renameStoppedAfterLanding(({ oldFile }) =>
    utimesSync(oldFile, TOUCHED_AT, TOUCHED_AT),
  );

  releaseIntake();
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    inFlight: await publicationsInFlight(host),
    old: await onDisk(oldFile),
    renamed: await onDisk(newFile),
    page: await documentText(host, 'renamed'),
  }).toEqual({ conflicts: [], inFlight: 0, old: null, renamed: SAVED, page: SAVED });
});

test('a stopped publication keeps an old file whose text differs, and the edit comes in at the new name once file sync reads it', async () => {
  const { host, oldFile, newFile, releaseIntake } = await renameStoppedAfterLanding(({ oldFile }) =>
    writeFileSync(oldFile, EDITED_OUTSIDE),
  );
  await expectPublicationInFlight(host, newFile);

  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
  expect({
    conflicts: await openConflicts(host),
    inFlight: await publicationsInFlight(host),
    old: await onDisk(oldFile),
  }).toEqual({ conflicts: ['rename-versus-external-edit'], inFlight: 1, old: EDITED_OUTSIDE });

  releaseIntake();
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    old: await onDisk(oldFile),
    renamed: await onDisk(newFile),
    page: await documentText(host, 'renamed'),
  }).toEqual({ conflicts: [], old: null, renamed: EDITED_OUTSIDE, page: EDITED_OUTSIDE });
});

for (const { replacement, replace, stillThere } of [
  {
    replacement: 'a link to a file holding the saved text',
    replace: ({ oldFile, root }: { readonly oldFile: string; readonly root: string }) => {
      const target = join(root, 'saved-copy.md');
      writeFileSync(target, SAVED);
      rmSync(oldFile);
      symlinkSync(target, oldFile);
    },
    stillThere: async (oldFile: string) => (await lstat(oldFile)).isSymbolicLink(),
  },
  {
    replacement: 'a folder',
    replace: ({ oldFile }: { readonly oldFile: string; readonly root: string }) => {
      rmSync(oldFile);
      mkdirSync(oldFile);
    },
    stillThere: async (oldFile: string) => (await lstat(oldFile)).isDirectory(),
  },
]) {
  test(`a stopped publication leaves ${replacement} at the old name in place`, async () => {
    const { host, oldFile, newFile } = await renameStoppedAfterLanding(replace);
    await expectPublicationInFlight(host, newFile);

    await host.localBrain.files.reconcile();

    expect({
      stillThere: await stillThere(oldFile),
      inFlight: await publicationsInFlight(host),
      refused: (await openConflicts(host)).some((reason) => reason.startsWith(RECOVERY_REFUSED)),
    }).toEqual({ stillThere: true, inFlight: 1, refused: true });
  });
}
