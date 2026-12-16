import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import './idb-preload';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WebSocketStatus } from '@hocuspocus/provider';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { invalidateSyncPromise, SyncAccessError, syncPromise } from '../../src/editor/sync-promise';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import {
  agentWriteMd,
  cliFetch,
  createRestartableServer,
  fetchPrincipalId,
  pollUntil,
  type RestartableServer,
  seedPoolServerInstanceId,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  const results = await Promise.allSettled(
    cleanups
      .splice(0)
      .reverse()
      .map(async (cleanup) => cleanup()),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
});

const scenarios = [
  { identity: 'different', held: true },
  { identity: 'same', held: true },
  { identity: 'unknown', held: true },
  { identity: 'different', held: false },
  { identity: 'same', held: false },
  { identity: 'unknown', held: false },
] as const;

test.each(scenarios)(
  'keeps brain A edits out of brain B with identity=$identity and held=$held',
  async ({ identity, held }) => {
    const servers: RestartableServer[] = [];
    const roots = new Set<string>();
    let pool: ProviderPool | undefined;
    let session: CollaborationSession | undefined;
    let openingName: string | undefined;
    cleanups.push(async () => {
      if (openingName !== undefined) invalidateSyncPromise(openingName);
      await pool?.awaitMismatchSettled();
      pool?.dispose();
      session?.dispose();
      const stopped = await Promise.allSettled(servers.map((server) => server.shutdown()));
      vi.unstubAllEnvs();
      for (const result of stopped) if (result.status === 'rejected') throw result.reason;
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    });
    vi.stubEnv('VITE_OK_PERF_SYNC_TIMEOUT_MS', '120000');
    const start = async (contentDir?: string, port?: number) => {
      const server = await createRestartableServer({ keepContentDir: true, contentDir, port });
      servers.push(server);
      if (contentDir === undefined) roots.add(dirname(server.contentDir));
      return server;
    };
    const a = await start();
    const bBefore = await start();
    const principalA = await fetchPrincipalId(a);
    const principalB = await fetchPrincipalId(bBefore);
    expect(principalA).not.toBe(principalB);
    const { projectId: brainId } = z
      .object({ projectId: z.string() })
      .parse(await (await cliFetch(`http://127.0.0.1:${a.port}/v1/brains/local/bootstrap`)).json());
    const suffix = randomUUID();
    const sharedName = `shared-${suffix}.md`;
    const onlyAName = `only-a-${suffix}.md`;
    openingName = `opening-${suffix}.md`;
    for (const name of [sharedName, onlyAName, openingName])
      writeFileSync(join(a.contentDir, name), `# Brain A ${name}\n`);
    writeFileSync(join(bBefore.contentDir, sharedName), '# Brain B\n');
    await bBefore.shutdown();
    if (identity === 'same')
      copyFileSync(
        join(brainLockDir(a.contentDir), 'principal.json'),
        join(brainLockDir(bBefore.contentDir), 'principal.json'),
      );
    const tabIdentity =
      identity === 'unknown' ? undefined : { principalId: principalA, tabSessionId: suffix };
    session = new CollaborationSession(
      `ws://127.0.0.1:${a.port}/collab`,
      new CollaborationLifecycle(),
      {
        localBrainId: brainId,
        tabIdentity,
        websocket: { WebSocketPolyfill: WebSocket },
      },
    );
    const pageSession = session;
    pool = new ProviderPool(4, session.url, {
      session,
      accountId: tabIdentity?.principalId,
      storageNamespace: a.contentDir,
      storageScope: localBrainScope(brainId),
      backgroundSync: !held,
    });
    const pagePool = pool;
    if (tabIdentity !== undefined) pool.setTabIdentity(tabIdentity);
    await seedPoolServerInstanceId(a, pool);
    pool.setVisibleDocNames(new Set([sharedName, onlyAName]));
    const shared = pool.open(sharedName);
    const onlyA = pool.open(onlyAName);
    if (shared?.kind !== 'active' || onlyA?.kind !== 'active')
      throw new Error('Missing page entries');
    pool.setActive(sharedName);
    await pollUntil(
      () => shared.provider.isSynced && onlyA.provider.isSynced,
      10000,
      25,
      'both brain A pages synced',
    );
    const type = (entry: typeof shared, marker: string) => {
      const source = entry.provider.document.getText('source');
      source.insert(source.length, `\n${marker}\n`);
    };
    const read = (server: RestartableServer, name: string) =>
      readFileSync(join(server.contentDir, name), 'utf8');
    const positive = `saved-on-a-${suffix}`;
    type(shared, positive);
    type(onlyA, positive);
    await pollUntil(
      () => [sharedName, onlyAName].every((name) => read(a, name).includes(positive)),
      10000,
      25,
      'the planted typing reached brain A files',
    );
    await pollUntil(
      () => shared.provider.unsyncedChanges === 0 && onlyA.provider.unsyncedChanges === 0,
      10000,
      25,
      'brain A acknowledged both pages',
    );
    const sharedRefusals: string[] = [];
    const onlyARefusals: string[] = [];
    shared.provider.on('authenticationFailed', ({ reason }: { reason: string }) =>
      sharedRefusals.push(reason),
    );
    onlyA.provider.on('authenticationFailed', ({ reason }: { reason: string }) =>
      onlyARefusals.push(reason),
    );
    const losses: Array<{ status: WebSocketStatus; socket: unknown }> = [];
    const stopHolding = held
      ? session.holdOnLoss(() =>
          losses.push({
            status: pageSession.websocket.status,
            socket: pageSession.websocket.webSocket,
          }),
        )
      : () => {};
    cleanups.push(stopHolding);
    await a.shutdown();
    await pollUntil(
      () => session?.websocket.status === WebSocketStatus.Disconnected,
      10000,
      25,
      'brain A socket closed',
    );
    if (held) expect(losses).toHaveLength(1);
    const before = `held-before-refusal-${suffix}`;
    const after = `held-after-refusal-${suffix}`;
    type(shared, before);
    type(onlyA, before);
    pool.setVisibleDocNames(new Set([sharedName, onlyAName, openingName]));
    const opening = pool.open(openingName);
    if (opening?.kind !== 'active') throw new Error('Missing opening page');
    let openingOutcome: 'pending' | 'resolved' | Error = 'pending';
    const openingResult = syncPromise(openingName, opening.provider).then(
      () => {
        openingOutcome = 'resolved';
      },
      (error: Error) => {
        openingOutcome = error;
      },
    );
    const openingRefusals: string[] = [];
    opening.provider.on('authenticationFailed', ({ reason }: { reason: string }) =>
      openingRefusals.push(reason),
    );
    const b = await start(bBefore.contentDir, a.port);
    expect(await fetchPrincipalId(b)).toBe(identity === 'same' ? principalA : principalB);
    if (held) {
      session.releaseHold();
      await pollUntil(
        () => losses.length === 2,
        15000,
        25,
        'the held session to drop brain B and hold again',
      );
    } else {
      const socket = pageSession.websocket;
      const connectAfterPendingAttempt = () => {
        if (socket.status === WebSocketStatus.Connecting) return;
        socket.off('status', connectAfterPendingAttempt);
        if (socket.status === WebSocketStatus.Disconnected) void socket.connect();
      };
      socket.on('status', connectAfterPendingAttempt);
      cleanups.push(() => {
        socket.off('status', connectAfterPendingAttempt);
      });
      connectAfterPendingAttempt();
      await pollUntil(
        () =>
          (sharedRefusals.length > 0 || shared.provider.isSynced) &&
          (onlyARefusals.length > 0 || onlyA.provider.isSynced) &&
          (openingRefusals.length > 0 || opening.provider.isSynced),
        15000,
        25,
        'each brain A provider was refused by brain B',
      );
    }
    type(shared, after);
    type(onlyA, after);
    const barrier = `brain-b-write-${suffix}`;
    await agentWriteMd(b.port, barrier, { docName: sharedName });
    await pollUntil(
      () => read(b, sharedName).includes(barrier),
      10000,
      25,
      'brain B projected its own write',
    );
    console.info('brain-connection-proof', {
      identity,
      held,
      sharedRefusals,
      onlyARefusals,
      openingRefusals,
      typedIntoB: read(b, sharedName).includes(before) || read(b, sharedName).includes(after),
      onlyACreatedInB: existsSync(join(b.contentDir, onlyAName)),
      openingCreatedInB: existsSync(join(b.contentDir, openingName)),
      ownWriteVisibleInB: read(b, sharedName).includes(barrier),
    });
    expect(read(b, sharedName)).not.toContain(positive);
    expect(read(b, sharedName)).not.toContain(before);
    expect(read(b, sharedName)).not.toContain(after);
    expect(existsSync(join(b.contentDir, onlyAName))).toBe(false);
    expect(existsSync(join(b.contentDir, openingName))).toBe(false);
    expect(shared.provider.document.getText('source').toString()).not.toContain('Brain B');
    if (held) {
      expect(new Set([...sharedRefusals, ...onlyARefusals, ...openingRefusals])).toEqual(
        new Set(['brain-mismatch']),
      );
      expect(losses[1]).toEqual({ status: WebSocketStatus.Disconnected, socket: null });
      expect(pageSession.websocket.shouldConnect).toBe(false);
      expect(openingOutcome).toBe('pending');
      expect(opening.collaborationError).toBeUndefined();
      await b.shutdown();
      const restoredA = await start(a.contentDir, a.port);
      session.releaseHold();
      await pollUntil(
        () => pagePool.peek(sharedName)?.provider.isSynced === true,
        15000,
        25,
        'the active page reconnected to brain A',
      );
      await pagePool.awaitMismatchSettled();
      pagePool.open(onlyAName);
      const reopened = pagePool.open(openingName);
      if (reopened?.kind !== 'active') throw new Error('The opening page did not reopen');
      await syncPromise(openingName, reopened.provider);
      expect(reopened.collaborationError).toBeUndefined();
      await pollUntil(
        () =>
          [sharedName, onlyAName].every(
            (name) =>
              read(restoredA, name).includes(before) && read(restoredA, name).includes(after),
          ),
        15000,
        25,
        'held typing reached brain A again',
      );
      expect(read(restoredA, sharedName)).not.toContain(barrier);
    } else {
      expect(sharedRefusals).toEqual(['brain-mismatch']);
      expect(onlyARefusals).toEqual(['brain-mismatch']);
      expect(openingRefusals).toEqual(['brain-mismatch']);
      await openingResult;
      expect(openingOutcome).toBeInstanceOf(SyncAccessError);
      expect(shared.collaborationError).toBeInstanceOf(SyncAccessError);
      expect(onlyA.collaborationError).toBeInstanceOf(SyncAccessError);
      expect(opening.collaborationError).toBeInstanceOf(SyncAccessError);
      expect(shared.provider.isAttached).toBe(false);
      const refusedBeforeDrain = sharedRefusals.length;
      pagePool.setActive(openingName);
      pagePool.setVisibleDocNames(new Set([openingName]));
      pagePool.setActivityDocNames(new Set());
      await pollUntil(
        () => sharedRefusals.length > refusedBeforeDrain,
        15000,
        25,
        'pending-work sync tried the held edits again',
      );
      expect(sharedRefusals.every((reason) => reason === 'brain-mismatch')).toBe(true);
      const secondBarrier = `brain-b-still-serves-${suffix}`;
      await agentWriteMd(b.port, secondBarrier, { docName: sharedName });
      await pollUntil(
        () => read(b, sharedName).includes(secondBarrier),
        10000,
        25,
        'brain B projected after the pending-work attempt',
      );
      expect(read(b, sharedName)).not.toContain(before);
      expect(read(b, sharedName)).not.toContain(after);
      expect(existsSync(join(b.contentDir, onlyAName))).toBe(false);
    }
  },
  120000,
);
