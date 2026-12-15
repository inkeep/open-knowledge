import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 15_000, interval: 50 };

let root: string;
let folder: string;
let host: LocalFolderHost | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-disk-acks-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'notes.md'), '# Notes\n\nOn disk.\n');
  await writeFile(join(folder, 'other.md'), '# Other\n\nAlso on disk.\n');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await host?.close();
  host = undefined;
  await rm(root, { recursive: true, force: true });
});

function startHost(): Promise<LocalFolderHost> {
  return startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
}

async function settledProjections(): Promise<number> {
  const brains = join(root, 'state', 'brains');
  const stored = (await readdir(brains, { recursive: true })).filter((path) =>
    path.endsWith('project.sqlite'),
  );
  const db = new DatabaseSync(join(brains, stored[0] ?? ''), { readOnly: true });
  try {
    const row = db
      .prepare(
        'SELECT SUM(settled_at IS NOT NULL) AS settled, SUM(settled_at IS NULL) AS pending FROM local_projection_obligations WHERE superseded_by IS NULL',
      )
      .get() as { settled: number | null; pending: number | null };
    return (row.pending ?? 0) === 0 ? (row.settled ?? 0) : 0;
  } finally {
    db.close();
  }
}

async function diskAcks(running: LocalFolderHost): Promise<Record<string, string>> {
  const response = await fetch(`${running.url}/v1/brains/local/server/status`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  const info = (await response.json()) as { savedStateVectors: Record<string, string> };
  return info.savedStateVectors;
}

test('a reopened folder reads no saved acknowledgements at boot and restores a page only when it loads', async () => {
  host = await startHost();
  await expect.poll(settledProjections, POLL).toBeGreaterThanOrEqual(2);
  await host.close();
  host = undefined;

  const restoreAll = vi.spyOn(LocalProjectionJournal, 'settledDiskAcks');
  const restoreOne = vi.spyOn(LocalProjectionJournal, 'settledDiskAck');
  host = await startHost();

  expect(restoreAll).not.toHaveBeenCalled();
  expect(restoreOne).not.toHaveBeenCalled();
  expect(await diskAcks(host)).toEqual({});

  await host.runtime.hocuspocus.openDirectConnection('notes.md');

  const acks = await diskAcks(host);
  expect(Object.keys(acks)).toEqual(['notes.md']);
  expect(acks['notes.md']).toMatch(/^[A-Za-z0-9+/]+=*$/);
  expect(restoreAll).not.toHaveBeenCalled();
  expect(restoreOne).toHaveBeenCalledTimes(1);
});
