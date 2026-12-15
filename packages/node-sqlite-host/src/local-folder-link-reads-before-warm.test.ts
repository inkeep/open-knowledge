import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { linkTablesReadiness } from '@inkeep/openknowledge-sqlite-storage/link-tables/readiness';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';

let root: string;
let brain: LocalFolderBrain | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-link-reads-before-warm-')));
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

test('a folder host that is not serving yet mirrors no heads and indexes no links until a link read warms them and answers the full set', async () => {
  const folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'heron.md'), '# Heron\n\nSee [[pelican]] and [[egret]]. #wader\n');
  await writeFile(join(folder, 'egret.md'), '# Egret\n\nOften near [[pelican]]. #wader\n');
  await writeFile(join(folder, 'pelican.md'), '# Pelican\n\nA pouch for scooping fish.\n');
  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    serving: new Promise<void>(() => {}),
  });
  await brain.opening;
  const running = brain;
  const { db } = running.localBrain.project;
  const linkState = async () => ({
    readiness: await db.transaction((tx) => linkTablesReadiness(tx, db.now())),
    mirroredHeads: (await db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]
      ?.n,
  });
  await running.settleStoreWrites();
  expect(await linkState()).toEqual({
    readiness: { kind: 'not-ready', condition: 'import-window' },
    mirroredHeads: 0,
  });
  const read = async (path: string) => {
    const response = await running.fetch(
      new Request(`http://127.0.0.1/v1/brains/local/${path}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };

  const backlinks = (await read('links/backlinks?path=pelican.md')) as {
    items: { path: string }[];
  };
  const forward = (await read('links/forward?path=heron.md')) as {
    items: { kind: string; path?: string }[];
  };

  expect(await linkState()).toEqual({ readiness: { kind: 'ready' }, mirroredHeads: 3 });
  expect(backlinks.items.map((entry) => entry.path).sort()).toEqual(['egret.md', 'heron.md']);
  expect(forward.items.map((entry) => `${entry.kind}:${entry.path}`).sort()).toEqual([
    'document:egret.md',
    'document:pelican.md',
  ]);
}, 60_000);
