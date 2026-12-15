import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  type CloudFolderBinding,
  createAssetHandoffQueue,
  createFolderBindingManager,
  type FolderHostIncomingMessage,
  type FolderHostOutgoingMessage,
  type StagingRoot,
  stagingRootFor,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createHostBrainCredentials } from './brain-credentials.ts';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_ID = '11111111-2222-3333-4444-555555555555';
const BRAIN = `${ORIGIN}/projects/${BRAIN_ID}`;

class FakeHost {
  readonly received: FolderHostIncomingMessage[] = [];
  #onMessage: ((message: unknown) => void) | null = null;
  #onExit: ((code: number | null) => void) | null = null;

  postMessage(message: FolderHostIncomingMessage): void {
    this.received.push(message);
  }

  on(event: 'message' | 'exit', cb: (arg: never) => void): void {
    if (event === 'message') this.#onMessage = cb as (message: unknown) => void;
    else this.#onExit = cb as unknown as (code: number | null) => void;
  }

  kill(): boolean {
    this.#onExit?.(0);
    return true;
  }

  send(message: FolderHostOutgoingMessage): void {
    this.#onMessage?.(message);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('rejections reported to the host credentials keep counting toward the restart backoff, and signing out clears it', async () => {
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  let minted = 0;
  const credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        minted += 1;
        const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        return {
          kind: 'token' as const,
          token: {
            accessToken: `${part({ alg: 'none' })}.${part({ sub: 'principal-a', n: minted })}.signature`,
            expiresAt: Date.now() + 24 * 3_600_000,
            clientId: 'c',
            issuer: 'i',
          },
        };
      },
      onAccountChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
    },
    fetch: (async () =>
      Response.json({
        kind: 'cloud',
        id: 'brain-a',
        name: 'Notes',
        status: 'ready',
        ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
      })) as typeof fetch,
  });
  const hosts: FakeHost[] = [];
  const bindings: CloudFolderBinding[] = [];
  const recordedRoots: StagingRoot[] = [];
  const createdDirs = new Set<string>();
  let handoffState = {};
  const manager = createFolderBindingManager({
    folderCreation: {
      create: (folder) => {
        createdDirs.add(folder);
        return true;
      },
      removeEmpty: (folder) => {
        createdDirs.delete(folder);
      },
    },
    promptFolder: async () => '/Users/me/Documents/Notes',
    folderState: () => 'exists-empty',
    discoverBrainRoot: async () => 'outside-project',
    realpath: (folder) => folder,
    probeContentFolderPublication: async () => {},
    mkdir: (path) => {
      createdDirs.add(path);
    },
    statKind: () => 'directory',
    custodyState: async (_brainUrl, folder) =>
      createdDirs.has(`/state/${encodeURIComponent(folder)}`) ? 'present' : 'absent',
    confirmSeedFolder: async () => true,
    hasCloudDocuments: async () => true,
    forkHost: () => {
      const host = new FakeHost();
      hosts.push(host);
      return host;
    },
    hostEntry: '/cli.js',
    stateDirFor: async (_brainUrl, folder) => `/state/${encodeURIComponent(folder)}`,
    brainIdFor: () => BRAIN_ID,
    currentCredential: (brainUrl) => credentials.currentCredential(brainUrl),
    currentPrincipal: (brainUrl) => credentials.currentPrincipal(brainUrl),
    signInWithoutWindow: async () => 'unreachable',
    reportCredentialRejected: (brainUrl) => credentials.rejected(brainUrl),
    onAuthState: (listener) => credentials.onAuthState(listener),
    onNetworkUp: () => () => undefined,
    openPath: async () => '',
    loadBindings: () => bindings,
    persistBinding: (binding) => {
      bindings.splice(0, bindings.length, { ...binding });
    },
    forgetBinding: () => {
      bindings.splice(0, bindings.length);
    },
    persistUndrained: () => undefined,
    defaultFolderParent: () => '/Users/me/Documents',
    stagingRoots: {
      locate: (brainUrl, principalId) => stagingRootFor('/staging', brainUrl, principalId),
      record: (root) => {
        recordedRoots.push(root);
      },
      recorded: (root) => recordedRoots.some((kept) => kept.root === root.root),
      forget: () => undefined,
      list: () => recordedRoots,
    },
    handoffs: createAssetHandoffQueue({
      load: () => handoffState,
      save: (next) => {
        handoffState = next;
      },
      logger: { warn: () => undefined },
    }),
    now: () => Date.now(),
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    shutdownTimeoutMs: 1,
    retiredBindings: { list: () => [], retire: () => undefined, forget: () => undefined },
    disableCustody: async () => 'held',
    reenableCustody: async () => 'not-held',
  });
  try {
    await credentials.ensure(BRAIN);
    expect(await manager.bind(BRAIN, 'Notes')).toMatchObject({ ok: true });
    const settleLatest = () => {
      const host = hosts.at(-1);
      host?.send({ type: 'ready' });
      host?.send({ type: 'event', event: { kind: 'server-index', total: 3 } });
    };
    const reject = async () => {
      const count = hosts.length;
      hosts.at(-1)?.send({ type: 'credential-rejected', message: 'Cloud authentication failed.' });
      await vi.advanceTimersByTimeAsync(100);
      return count;
    };
    settleLatest();

    let count = await reject();
    await vi.waitFor(() => expect(hosts).toHaveLength(count + 1));
    settleLatest();

    count = await reject();
    expect(hosts).toHaveLength(count);
    expect(manager.getState(BRAIN)).toMatchObject({ pauseReason: 'auth' });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(hosts).toHaveLength(count + 1));
    settleLatest();

    notify?.(ORIGIN, false);
    await vi.advanceTimersByTimeAsync(100);
    expect(manager.getState(BRAIN)).toMatchObject({ pauseReason: 'signed-out' });
    count = hosts.length;
    notify?.(ORIGIN, true);
    await vi.waitFor(() => expect(hosts).toHaveLength(count + 1));
    settleLatest();

    count = await reject();
    await vi.waitFor(() => expect(hosts).toHaveLength(count + 1));
  } finally {
    vi.useRealTimers();
    await manager.stopAll();
    manager.dispose();
    credentials.close();
  }
});
