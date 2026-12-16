import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { type LocalFolderBrain, startLocalFolderBrain } from './local-folder.ts';

let root: string;
let folder: string;
let brain: LocalFolderBrain | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-principal-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'heron.md'), '# Heron\n\nWades in the shallows.\n');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    await brain?.close();
  } finally {
    brain = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

async function countGitIdentityReads(): Promise<() => Promise<number>> {
  const path = process.env.PATH ?? '';
  const bin = join(root, 'bin');
  const log = join(root, 'git-identity-reads.log');
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\ncase " $* " in *" user.name "*) echo read >> '${log}';; esac\nPATH='${path}' exec git "$@"\n`,
  );
  await chmod(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}:${path}`);
  return async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;
}

test('a folder brain reads its git identity once while it opens, and keeps the stored principal', async (ctx) => {
  ctx.skip(
    process.platform === 'win32',
    'the git identity counter is a POSIX shell script found through a colon-separated PATH, which Windows cannot run',
  );
  const identityReads = await countGitIdentityReads();

  brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    serving: new Promise<void>(() => {}),
  });

  expect(await identityReads()).toBe(1);
  const stored = JSON.parse(
    await readFile(join(brainLockDir(folder), 'principal.json'), 'utf8'),
  ) as { id: string };
  expect(brain.localPrincipal.id).toBe(stored.id);
}, 60_000);
