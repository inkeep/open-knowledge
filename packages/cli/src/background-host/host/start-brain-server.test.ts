import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  connectControlSocket,
  LEAVE_BRAIN_SERVER_START_REQUEST,
  LOCATE_BRAIN_REQUEST,
  readLocateBrainReply,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createHostHome,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';

const SHELL = resolve(import.meta.dirname, '../../../dist/public');

let hostHome: HostHome;
let hosts: HostProcess[];
let lockDirs: string[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
  lockDirs = [];
});

afterEach(async () => {
  try {
    await stopHostAndServers(hostHome.paths, lockDirs);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

test('the app opens a folder that was never served, then the same brain by its id, and asks where it lives, through the background process', async () => {
  const host = startHostProcess(hostHome);
  hosts.push(host);
  const { control: cli } = await host.confirmed();
  const folder = join(hostHome.home, 'notes');
  mkdirSync(folder);
  writeFileSync(join(folder, 'hello.md'), '# Hello\n');
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    initContent(folder);
  } finally {
    vi.unstubAllEnvs();
  }
  const serverOptions = { reactShellDistDir: SHELL, terminalAuthAvailable: false };
  const request = {
    mode: 'start-or-reuse',
    waiterId: 'window-1',
    target: { kind: 'folder', folder },
    serverOptions,
  };
  await expect(cli.request(START_BRAIN_SERVER_REQUEST, request)).rejects.toMatchObject({
    code: 'unsupported',
    message: expect.stringContaining('Only the app'),
  });
  cli.close();
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  try {
    const reply = readStartBrainServerReply(await app.request(START_BRAIN_SERVER_REQUEST, request));
    if (reply.kind !== 'ready') throw new Error(`expected ready, got ${JSON.stringify(reply)}`);
    lockDirs.push(reply.lockDir);
    expect(reply).toMatchObject({
      storage: 'folder',
      outcome: 'started',
      folder,
      server: { channel: 'cloud' },
    });
    const config = await fetch(`${reply.server.apiOrigin}/v1/brains/local/bootstrap`);
    expect(config.status).toBe(200);
    const { projectId: brainId } = (await config.json()) as { projectId?: string };
    expect(brainId).toEqual(expect.any(String));
    const byId = readStartBrainServerReply(
      await app.request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId: 'window-2',
        target: { kind: 'id', projectId: brainId },
        serverOptions,
      }),
    );
    expect(byId).toMatchObject({
      kind: 'ready',
      storage: 'folder',
      outcome: 'reused',
      folder,
      projectId: brainId,
      server: { pid: reply.server.pid },
    });
    expect(
      readLocateBrainReply(await app.request(LOCATE_BRAIN_REQUEST, { projectId: brainId })),
    ).toEqual({ kind: 'folder', folder });
    expect(await app.request(LEAVE_BRAIN_SERVER_START_REQUEST, { waiterId: 'window-2' })).toEqual({
      kind: 'not-waiting',
    });
  } finally {
    app.close();
  }
}, 120_000);
