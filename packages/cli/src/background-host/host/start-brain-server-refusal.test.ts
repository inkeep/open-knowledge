import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { brainLocatorFileName, LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import {
  connectControlSocket,
  LOCATOR_VERSION_CEILING,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import { NewerBrainLocatorError } from '@inkeep/openknowledge-local-brain';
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

let hostHome: HostHome;
let hosts: HostProcess[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
});

afterEach(async () => {
  try {
    await stopHostAndServers(hostHome.paths);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

function setUpFolder(name: string): string {
  const folder = join(hostHome.home, name);
  mkdirSync(folder);
  writeFileSync(join(folder, 'hello.md'), '# Hello\n');
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    initContent(folder);
  } finally {
    vi.unstubAllEnvs();
  }
  return folder;
}

function cloudBrainMarker(folder: string): string {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    return join(
      brainStateRoot(folder, hostHome.home),
      OPENKNOWLEDGE_DIR,
      LOCAL_DIR,
      brainLocatorFileName(),
    );
  } finally {
    vi.unstubAllEnvs();
  }
}

function writeBrainMarker(folder: string, contents: string): void {
  const marker = cloudBrainMarker(folder);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, contents);
}

test("a folder a newer build opened is refused with the server's own message on every start and never paused, while a start that fails for a reason the server cannot name is still paused", async () => {
  const host = startHostProcess(hostHome);
  hosts.push(host);
  (await host.confirmed()).control.close();
  const newerFormat = LOCATOR_VERSION_CEILING + 1;
  const openedByNewerBuild = setUpFolder('opened-by-newer-build');
  writeBrainMarker(
    openedByNewerBuild,
    JSON.stringify({
      formatVersion: newerFormat,
      projectId: randomUUID(),
      generation: randomUUID(),
    }),
  );
  const unreadableMarker = setUpFolder('unreadable-marker');
  writeBrainMarker(unreadableMarker, '{}');
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  let waits = 0;
  const start = async (folder: string) =>
    readStartBrainServerReply(
      await app.request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId: `window-${++waits}`,
        target: { kind: 'folder', folder },
        serverOptions: { terminalAuthAvailable: false },
      }),
    );
  try {
    let startsBeforePause = 0;
    for (;;) {
      const reply = await start(unreadableMarker);
      if (reply.kind === 'failed' && reply.failure.kind === 'crash-loop') break;
      expect(reply).toMatchObject({
        kind: 'failed',
        failure: {
          kind: 'start-timeout',
          exited: true,
          exitCode: 1,
          stderrTail: expect.stringContaining('Failed to start:'),
        },
      });
      startsBeforePause++;
      expect(
        startsBeforePause,
        'a start that fails for a reason the server cannot name pauses the project after a few tries',
      ).toBeLessThan(10);
    }
    const refusal = {
      kind: 'failed',
      failure: {
        kind: 'project-open-refused',
        message: new NewerBrainLocatorError(newerFormat).message,
      },
    };
    for (let started = 0; started <= startsBeforePause; started++)
      expect(await start(openedByNewerBuild)).toEqual(refusal);
  } finally {
    app.close();
  }
}, 120_000);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder whose brain locator this account cannot read is refused with that cause on every start and never paused as a crash loop',
  async () => {
    const host = startHostProcess(hostHome);
    hosts.push(host);
    (await host.confirmed()).control.close();
    const folder = setUpFolder('unreadable-locator');
    writeBrainMarker(folder, '{}');
    const marker = cloudBrainMarker(folder);
    chmodSync(marker, 0o000);
    expect(() => readFileSync(marker)).toThrow(expect.objectContaining({ code: 'EACCES' }));
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    try {
      for (let started = 1; started <= 4; started++)
        expect(
          readStartBrainServerReply(
            await app.request(START_BRAIN_SERVER_REQUEST, {
              mode: 'start-or-reuse',
              waiterId: `window-${started}`,
              target: { kind: 'folder', folder },
              serverOptions: { terminalAuthAvailable: false },
            }),
          ),
        ).toEqual({
          kind: 'failed',
          failure: {
            kind: 'project-open-refused',
            message: expect.stringContaining(marker),
          },
        });
    } finally {
      app.close();
    }
  },
  120_000,
);
