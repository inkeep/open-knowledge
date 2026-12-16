import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { loadRemovedDocsJournal } from '@inkeep/openknowledge-server';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { leftoversNaming } from '@inkeep/openknowledge-sqlite-storage/doclog/erase-leftovers.test-helper';
import { afterEach, expect, test } from 'vitest';
import { fileActionsByPath } from '../../server/src/file-actions-by-path.test-helper.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import { type HostProcess, startHostProcess } from './killed-host.test-helper.ts';

const WAIT = { timeoutMs: 60_000 };

const sandboxes: FolderHostSandbox[] = [];
const hostProcesses: HostProcess[] = [];

afterEach(async () => {
  for (const hostProcess of hostProcesses.splice(0)) {
    hostProcess.child.kill('SIGKILL');
    await hostProcess.exit;
  }
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

function fileActionsAt(url: string) {
  return fileActionsByPath(async (method, path, body) => {
    const response = await fetch(`${url}/v1/brains/local/${path}`, {
      method,
      headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
  });
}

async function deletePage(url: string, path: string): Promise<string> {
  const deleted = await fileActionsAt(url).delete({ kind: 'file', path });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const trashEntryId: string = deleted.body.trashEntry.id;
  const docId = /^doc:(.+):\d+$/.exec(trashEntryId)?.[1];
  if (docId === undefined) throw new Error(`not a page entry: ${trashEntryId}`);
  return docId;
}

test.each(['step-before-json', 'erase-before-handoff'] as const)(
  'a host killed at %s finishes the erase on the next start and leaves no trace of the page',
  async (pause) => {
    const sandbox = await makeFolderHostSandbox(
      { 'plan.md': '# Plan\n\nPrivate words.\n', 'kept.md': '# Kept\n' },
      'ok-killed-mid-erase-',
    );
    sandboxes.push(sandbox);
    const { hostProcess, url } = await startHostProcess(sandbox.root, hostProcesses, {
      OK_TEST_ERASE_PAUSE: pause,
    });
    const docId = await deletePage(url, 'plan.md');
    const emptied = await fetch(`${url}/v1/brains/local/trash`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'DELETE',
    });
    expect(emptied.status).toBe(200);
    await waitWithinTestBudget(
      'the host to park at the erase pause',
      () => hostProcess.paused() === pause,
      WAIT,
    );
    hostProcess.child.kill('SIGKILL');
    expect(await hostProcess.exit).toEqual({ code: null, signal: 'SIGKILL' });

    const host = await sandbox.start();
    await host.opening;
    const subject = {
      kind: 'doc',
      id: docId,
      brainId: host.localBrain.project.projectId,
      names: ['plan'],
      linkIds: [],
    } as const;
    const journal = join(brainLockDir(sandbox.folder), 'removed-docs.json');
    await waitWithinTestBudget(
      'the erase to finish after the restart',
      async () => {
        host.localBrain.eraser.wake();
        await host.localBrain.eraser.idle();
        return Object.keys(await leftoversNaming(host.localBrain.project.db, subject)).length === 0;
      },
      WAIT,
    );

    expect(
      await leftoversNaming(host.localBrain.project.db, subject, {
        removedDocsRecords: async () =>
          loadRemovedDocsJournal(sandbox.folder).map(([name]) => name),
      }),
    ).toEqual({});
    expect(readFileSync(journal, 'utf8')).not.toContain('"plan"');
    expect(host.localBrain.storage.docRegistry.list()).toEqual(['kept.md']);
  },
);

test('a host killed between the catalog restore and the move back of the files finishes the move on the next start', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'trip/notes.md': '# Notes\n', 'trip/map.png': 'map bytes', 'kept.md': '# Kept\n' },
    'ok-killed-mid-restore-',
  );
  sandboxes.push(sandbox);
  const { hostProcess, url } = await startHostProcess(sandbox.root, hostProcesses, {
    OK_TEST_ERASE_PAUSE: 'restore-after-catalog',
  });
  const deleted = await fileActionsAt(url).delete({ kind: 'folder', path: 'trip' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const trashEntryId: string = deleted.body.trashEntry.id;
  expect(existsSync(join(sandbox.folder, 'trip'))).toBe(false);
  void fetch(`${url}/v1/brains/local/trash/${encodeURIComponent(trashEntryId)}/restore`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: '{}',
  }).catch(() => undefined);
  await waitWithinTestBudget(
    'the host to park after the catalog restore',
    () => hostProcess.paused() === 'restore-after-catalog',
    WAIT,
  );
  hostProcess.child.kill('SIGKILL');
  expect(await hostProcess.exit).toEqual({ code: null, signal: 'SIGKILL' });
  expect(existsSync(join(sandbox.folder, 'trip', 'map.png'))).toBe(false);

  const host = await sandbox.start();
  await host.opening;
  await host.settleProjection(5000);

  expect(readFileSync(join(sandbox.folder, 'trip', 'map.png'), 'utf8')).toBe('map bytes');
  expect(readFileSync(join(sandbox.folder, 'trip', 'notes.md'), 'utf8')).toBe('# Notes\n');
  const retried = await fetch(
    `${host.url}/v1/brains/local/trash/${encodeURIComponent(trashEntryId)}/restore`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: '{}',
    },
  );
  expect(await retried.json()).toMatchObject({ restoredPath: 'trip', filesMissing: false });
});
