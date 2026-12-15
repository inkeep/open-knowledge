import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { refreshServerInfo } from '../../src/lib/server-info-refresh';
import { attachSystemDocSubscriber } from './renderer-harness.test-helper';
import {
  agentWriteMd,
  createInspectableServer,
  createPageRequest,
  pollDiskContentStable,
  pollUntil,
  seedPoolServerInstanceId,
} from './test-harness';

const MARKER = 'LATE-PEER-DISK-ACK-7c41';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 30_000);

function clientsBehind(
  acknowledged: Uint8Array | null,
  expected: ReadonlyMap<number, number>,
): number[] {
  const clocks =
    acknowledged === null ? new Map<number, number>() : Y.decodeStateVector(acknowledged);
  return [...expected]
    .filter(([client, clock]) => (clocks.get(client) ?? 0) < clock)
    .map(([client]) => client);
}

async function connectPeer(port: number, docName: string) {
  const pool = new ProviderPool(3, `ws://127.0.0.1:${port}/collab`);
  const system = attachSystemDocSubscriber(pool, port);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await system.dispose();
    pool.dispose();
  };
  cleanups.push(close);
  await seedPoolServerInstanceId({ port }, pool);
  pool.open(docName);
  pool.setActive(docName);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
  await system.ready;
  return { pool, close };
}

describe('disk acknowledgements after a host restart', () => {
  it('a peer that connects after the restart learns which edits are already on disk', async () => {
    let server = await createInspectableServer();
    cleanups.push(() => server.shutdown());
    const docName = `late-peer-${crypto.randomUUID()}`;
    expect((await createPageRequest(server.port, { path: `${docName}.md` })).ok).toBe(true);

    const early = await connectPeer(server.port, docName);
    const earlyEntry = early.pool.getActive();
    if (!earlyEntry) throw new Error('early peer has no active document');
    const beforeWrite = Y.decodeStateVector(Y.encodeStateVector(earlyEntry.provider.document));
    await agentWriteMd(server.port, `# Late peer\n\n${MARKER}\n`, {
      docName,
      position: 'replace',
    });
    await pollDiskContentStable(
      join(server.contentDir, `${docName}.md`),
      (content) => content.includes(MARKER),
      { timeoutMs: 8_000, settleMs: 400 },
    );
    await pollUntil(
      () => earlyEntry.provider.document.getText('source').toString().includes(MARKER),
      5_000,
      50,
    );
    const written = new Map(
      [...Y.decodeStateVector(Y.encodeStateVector(earlyEntry.provider.document))].filter(
        ([client, clock]) => clock > (beforeWrite.get(client) ?? 0),
      ),
    );
    expect(written.size).toBeGreaterThan(0);
    await pollUntil(
      () => clientsBehind(earlyEntry.lastDiskAckedSV, written).length === 0,
      10_000,
      50,
    );
    if (earlyEntry.lastDiskAckedSV === null) throw new Error('early peer saw no disk ack');
    const acknowledgedBeforeRestart = Y.decodeStateVector(earlyEntry.lastDiskAckedSV);
    await early.close();

    server = await server.gracefulRestartOnSamePort();

    const late = await connectPeer(server.port, docName);
    expect(await refreshServerInfo(late.pool, `http://127.0.0.1:${server.port}`)).toBe('answered');

    expect(
      clientsBehind(late.pool.getActive()?.lastDiskAckedSV ?? null, acknowledgedBeforeRestart),
    ).toEqual([]);
  }, 45_000);
});
