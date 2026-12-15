import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { readServerLock, releaseServerLock } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { runStop } from './stop.ts';

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(
  retirable: boolean,
): Promise<{ readonly host: LocalFolderHost; readonly retired: Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-stop-retire-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  let host: LocalFolderHost | undefined;
  const { promise: closed, resolve: retired } = Promise.withResolvers<void>();
  const exitAfterRetire = async () => {
    if (host === undefined) return;
    await host.close('retire');
    releaseServerLock(host.lockDir);
    retired();
  };
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
    ...(retirable ? { onRetireRequested: () => void exitAfterRetire() } : {}),
  });
  hosts.push(host);
  return { host, retired: closed };
}

function selfChannelOf(lockDir: string): Parameters<typeof runStop>[0]['selfChannel'] {
  return readServerLock(lockDir)?.channel as Parameters<typeof runStop>[0]['selfChannel'];
}

test('ok stop retires a host that publishes a retire secret and sends it no signal', async () => {
  const { host, retired } = await bootFolder(true);
  const killed: Array<[number, string]> = [];
  const outcome = await runStop({
    lockDir: host.lockDir,
    selfChannel: selfChannelOf(host.lockDir),
    kill: (pid, signal) => killed.push([pid, signal]),
    log: () => {},
    error: () => {},
  });
  await retired;
  expect(killed).toEqual([]);
  expect(outcome.stopped).toEqual([{ name: 'server', pid: process.pid, port: host.port }]);
  expect(outcome.failed).toEqual([]);
  expect(readServerLock(host.lockDir)).toBeNull();
  expect(existsSync(join(host.lockDir, 'shutdown-receipt.json'))).toBe(true);
});

test('ok stop signals a host that publishes no retire secret', async () => {
  const { host } = await bootFolder(false);
  const killed: Array<[number, string]> = [];
  const outcome = await runStop({
    lockDir: host.lockDir,
    selfChannel: selfChannelOf(host.lockDir),
    kill: (pid, signal) => killed.push([pid, signal]),
    log: () => {},
    error: () => {},
  });
  expect(killed).toEqual([[process.pid, 'SIGTERM']]);
  expect(outcome.stopped).toHaveLength(1);
});
