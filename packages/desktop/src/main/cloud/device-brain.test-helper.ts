import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DocumentSchema } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { type DeviceBrainId, DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { onTestFinished } from 'vitest';

export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
export const OTHER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9QzwAEjDAGNzYAAO8kBf6l1C4UAAAAAElFTkSuQmCC',
  'base64',
);

export const deckWith = (body: string) => `---\nslides: true\n---\n\n${body}\n`;

export interface DeviceBrain {
  readonly origin: string;
  readonly brainId: DeviceBrainId;
  documentId(path: string): Promise<string>;
  write(path: string, bytes: string | Uint8Array): Promise<void>;
  restartOnAnotherPort(): Promise<void>;
}

export async function documentIdAt(origin: string, brainId: string, path: string): Promise<string> {
  const url = new URL(`/v1/brains/${brainId}/documents/lookup`, origin);
  url.searchParams.set('path', path);
  const response = await fetch(url, { headers: { [CONNECTION_TYPE_HEADER]: 'desktop' } });
  if (!response.ok)
    throw new Error(`Looking up ${path} answered ${response.status}: ${await response.text()}`);
  return DocumentSchema.parse(await response.json()).id;
}

async function holdPort(origin: string): Promise<Server> {
  const { hostname, port } = new URL(origin);
  const hold = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    hold.once('error', reject);
    hold.listen(Number(port), hostname, resolve);
  });
  return hold;
}

export interface DeviceBrainIdle {
  readonly idleShutdownMs: number;
  readonly onIdle: () => void;
}

export async function deviceBrain(
  files: Readonly<Record<string, string | Uint8Array>>,
  idle: DeviceBrainIdle | null = null,
): Promise<DeviceBrain> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-device-deck-')));
  const folder = join(root, 'notes');
  const write = async (path: string, bytes: string | Uint8Array) => {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), bytes);
  };
  let close = async () => {};
  onTestFinished(async () => {
    try {
      await close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  await write('.openknowledge/config.yml', '');
  for (const [path, bytes] of Object.entries(files)) await write(path, bytes);
  const start = async () => {
    const host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
      agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
      ...(idle === null
        ? { idleShutdownMs: null }
        : { idleShutdownMs: idle.idleShutdownMs, onIdle: idle.onIdle }),
    });
    close = () => host.close();
    await host.opening;
    return {
      origin: host.url,
      brainId: DeviceBrainIdSchema.parse(host.localBrain.project.projectId),
    };
  };
  let running = await start();
  const brainId = running.brainId;
  return {
    get origin() {
      return running.origin;
    },
    brainId,
    documentId: (path) => documentIdAt(running.origin, brainId, path),
    write,
    async restartOnAnotherPort() {
      const previous = running.origin;
      await close();
      close = async () => {};
      const hold = await holdPort(previous);
      try {
        running = await start();
      } finally {
        await new Promise<void>((resolve) => hold.close(() => resolve()));
      }
      if (running.brainId !== brainId)
        throw new Error(`The restarted brain changed id: ${brainId} -> ${running.brainId}`);
      if (running.origin === previous)
        throw new Error(`The restarted brain kept its origin ${previous}`);
    },
  };
}
