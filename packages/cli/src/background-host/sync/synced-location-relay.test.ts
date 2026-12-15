import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  type ControlClient,
  type ControlServer,
  connectControlSocket,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import {
  createRemoteFolderBindingManager,
  createStagingRoots,
  STAGING_ROOTS_DIR,
  type SyncedItem,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CLI_ENTRY } from '../testing/host-process.test-helper.ts';
import { createHostBrainCredentials, type HostBrainCredentials } from './brain-credentials.ts';
import { type HostSync, startHostSync } from './sync.ts';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_URL = `${ORIGIN}/projects/0b7a3c52-5d8e-4f61-9a2b-3c4d5e6f7a81`;
const PRINCIPAL = 'principal-a';
const ITEM: SyncedItem = { kind: 'asset', relPath: 'media/pic.png' };
const UNREACHABLE = `Could not reach ${ORIGIN}. Check your internet connection and try again.`;

let home: string;
let credentials: HostBrainCredentials | undefined;
let sync: HostSync | undefined;
let control: ControlServer | undefined;
let app: ControlClient | undefined;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-host-relay-')));
  chmodSync(home, 0o700);
});

afterEach(async () => {
  app?.close();
  app = undefined;
  await control?.close();
  control = undefined;
  await sync?.close();
  sync = undefined;
  credentials?.close();
  credentials = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function startHostWithSilentCloud(options: { readonly firstSignInFails: boolean }) {
  const signIns: string[] = [];
  const hostCredentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: (origin) => {
        signIns.push(origin);
        if (options.firstSignInFails && signIns.length === 1)
          return Promise.reject(new Error(UNREACHABLE));
        return new Promise<never>(() => undefined);
      },
    },
    fetch: async () => {
      throw new Error(`unexpected principal lookup for ${BRAIN_URL}`);
    },
    log: () => undefined,
  });
  credentials = hostCredentials;
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const folder = join(home, 'Synced');
  mkdirSync(folder);
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl: BRAIN_URL, folder, principalId: null }],
    }),
  );
  const hostSync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => undefined,
    credentials: hostCredentials,
    appConnection: () => undefined,
    publish: () => undefined,
  });
  sync = hostSync;
  const socket = { home, controlSocketPath: join(home, 'control.sock') };
  control = await serveControlSocket(socket, {
    hello: () => ({ pid: process.pid, port: 0, version: 'test', host: 'app' }),
    handlers: hostSync.handlers,
  });
  const client = await connectControlSocket(socket.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  app = client;
  const folderBindings = createRemoteFolderBindingManager({
    request: (kind, params) => client.request(kind, params),
    roots: {
      loadBindings: () => [],
      currentPrincipal: () => PRINCIPAL,
      stagingRoots: createStagingRoots(join(paths.dataDir, STAGING_ROOTS_DIR)),
      realpath: (path) => path,
      logger: { error: () => undefined },
    },
    subscribe: () => () => undefined,
  });
  return { signIns, credentials: hostCredentials, sync: hostSync, folderBindings };
}

type Host = Awaited<ReturnType<typeof startHostWithSilentCloud>>;

function settlement<T>(promise: Promise<T>) {
  const seen: { outcome?: { readonly value: T } | { readonly error: unknown } } = {};
  void promise.then(
    (value) => {
      seen.outcome = { value };
    },
    (error: unknown) => {
      seen.outcome = { error };
    },
  );
  return seen;
}

const SIGN_IN_STATES = [
  {
    state: 'while the sign-in fetch started when folder sync started is still in flight',
    firstSignInFails: false,
    arrange: async (host: Host) => {
      void host.sync.start();
      await vi.waitFor(() => expect(host.signIns).toEqual([ORIGIN]), { timeout: 5_000 });
    },
  },
  {
    state: 'after a sign-in fetch failed and before it is retried',
    firstSignInFails: true,
    arrange: async (host: Host) => {
      await host.credentials.ensure(BRAIN_URL);
      expect(host.signIns).toEqual([ORIGIN]);
      expect(host.credentials.refreshFailed(BRAIN_URL)).toBe(true);
    },
  },
];

for (const { state, firstSignInFails, arrange } of SIGN_IN_STATES)
  test(`the background host settles a synced-location query without waiting on the cloud sign-in, ${state}`, async () => {
    const host = await startHostWithSilentCloud({ firstSignInFails });
    await arrange(host);
    expect(host.credentials.currentCredential(BRAIN_URL)).toBeNull();

    const located = settlement(host.folderBindings.syncedLocation(BRAIN_URL, ITEM));

    await vi.waitFor(() => expect(located.outcome).toEqual({ value: { kind: 'not-bound' } }), {
      timeout: 5_000,
    });
    expect(host.credentials.currentCredential(BRAIN_URL)).toBeNull();
  });
