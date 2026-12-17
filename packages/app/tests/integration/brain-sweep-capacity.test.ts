import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { toBroadcasterKey } from '../../../server/src/agent-id';
import * as agentSessions from '../../../server/src/agent-sessions';
import {
  agentPatchRequest,
  agentWriteMdRequest,
  agentWriteMdSession,
  agentWriteSession,
  createTestServer,
  frontmatterPatchRequest,
  type TestServer,
} from './test-harness';

const WRITER_BODY = '# Doc\n';

let server: TestServer | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await server?.cleanup();
  server = undefined;
});

const freezeClock = () => {
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  return (ms: number): void => {
    clock += ms;
  };
};

describe('agent-session operation lifetime', () => {
  const startCappedServer = async (minEvictableIdleMs: number): Promise<TestServer> => {
    server = await createTestServer({
      agentSessionOptions: { maxSessions: 2, minEvictableIdleMs },
    });
    return server;
  };

  const occupy = (rig: TestServer, documentPath: string): Promise<Response> =>
    agentWriteMdRequest(rig, {
      agentId: `occupant-${documentPath.slice(documentPath.lastIndexOf('/') + 1)}`,
      documentPath,
      markdown: '# Occupant\n',
      position: 'replace',
    });

  const holdWrites = (rig: TestServer, documentPath: string, hold: () => Promise<void>): void => {
    rig.holdAgentWrites(async (documentName) => {
      if (documentName === documentPath) await hold();
    });
  };

  test.each([
    { label: 'markdown write below the idle floor', kind: 'markdown', floor: 700, advance: 0 },
    { label: 'markdown write past the idle floor', kind: 'markdown', floor: 700, advance: 701 },
    {
      label: 'markdown write past the default floor',
      kind: 'markdown',
      floor: agentSessions.MIN_EVICTABLE_IDLE_MS,
      advance: agentSessions.MIN_EVICTABLE_IDLE_MS + 1,
    },
    { label: 'frontmatter patch', kind: 'frontmatter', floor: 700, advance: 701 },
    { label: 'text patch', kind: 'patch', floor: 700, advance: 701 },
  ] as const)(
    'an accepted $label retains its session across capacity admission',
    async ({ kind, floor, advance }) => {
      const rig = await startCappedServer(floor);
      const docPrefix = `session-lifetime-${randomUUID()}`;
      const writerDoc = `${docPrefix}/writer.md`;
      const [firstDoc, nextDoc, releasedFirst, releasedNext] = [
        'first',
        'next',
        'released-first',
        'released-next',
      ].map((suffix) => `${docPrefix}/${suffix}`);
      const agentId = 'held-writer';
      const agentName = 'Held writer';
      const advanceClock = freezeClock();
      const session = toBroadcasterKey(
        await agentWriteMdSession(rig, WRITER_BODY, {
          documentPath: writerDoc,
          agentId,
          agentName,
          position: 'replace',
        }),
      );

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      holdWrites(rig, writerDoc, async () => {
        entered.resolve();
        await release.promise;
      });
      const operations = {
        markdown: () =>
          agentWriteMdRequest(rig, {
            agentId,
            agentName,
            documentPath: writerDoc,
            markdown: 'After\n',
            position: 'append',
          }),
        frontmatter: () =>
          frontmatterPatchRequest(rig, writerDoc, { set: { title: 'Updated title' } }, { agentId }),
        patch: () =>
          agentPatchRequest(rig, {
            agentId,
            documentPath: writerDoc,
            find: '# Doc',
            replace: '# Updated doc',
          }),
      };
      const writing = operations[kind]();
      try {
        await Promise.race([
          entered.promise,
          writing.then((response) => {
            throw new Error(`Operation returned before its barrier: ${response.status}`);
          }),
        ]);
        expect((await occupy(rig, firstDoc)).status).toBe(200);
        advanceClock(advance);
        const admission = await occupy(rig, nextDoc);
        expect(admission.status).toBe(advance === 0 ? 503 : 200);
        expect(admission.headers.get('retry-after')).toBe(advance === 0 ? '10' : null);
        expect.soft(rig.sessionManager.hasSession(writerDoc, session)).toBe(true);
        expect(rig.sessionManager.liveSessionCount).toBe(2);
        release.resolve();
        const response = await writing;
        expect(response.status).toBe(200);
        advanceClock(floor + 1);
        for (const documentPath of [releasedFirst, releasedNext])
          expect((await occupy(rig, documentPath)).status).toBe(200);
        expect(rig.sessionManager.hasSession(writerDoc, session)).toBe(false);
        expect(rig.sessionManager.liveSessionCount).toBe(2);
      } finally {
        release.resolve();
        await writing;
      }
    },
  );

  test('overlapping operations keep the session held until the last operation completes', async () => {
    const rig = await startCappedServer(700);
    const docPrefix = `session-overlap-${randomUUID()}`;
    const writerDoc = `${docPrefix}/writer.md`;
    const [firstDoc, nextDoc, lastDoc, afterOverlapDoc] = [
      'first',
      'next',
      'last',
      'after-overlap',
    ].map((suffix) => `${docPrefix}/${suffix}`);
    const agentId = 'overlap-writer';
    const advanceClock = freezeClock();
    const session = toBroadcasterKey(
      await agentWriteMdSession(rig, '# Doc\n', {
        documentPath: writerDoc,
        agentId,
        position: 'replace',
      }),
    );
    const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()].map((entered) => ({
      entered,
      release: Promise.withResolvers<void>(),
    }));
    let operation = 0;
    holdWrites(rig, writerDoc, async () => {
      const hold = holds[operation];
      operation += 1;
      if (hold === undefined) return;
      hold.entered.resolve();
      await hold.release.promise;
    });
    const [firstHold, secondHold] = holds;
    if (firstHold === undefined || secondHold === undefined) throw new Error('two holds expected');
    const patchTitle = (title: string) =>
      frontmatterPatchRequest(rig, writerDoc, { set: { title } }, { agentId });
    const first = patchTitle('First');
    const second = firstHold.entered.promise.then(() => patchTitle('Second'));
    try {
      await secondHold.entered.promise;
      firstHold.release.resolve();
      expect((await first).status).toBe(200);
      for (const documentPath of [firstDoc, nextDoc, lastDoc]) {
        advanceClock(701);
        expect((await occupy(rig, documentPath)).status).toBe(200);
        expect(rig.sessionManager.liveSessionCount).toBe(2);
      }
      expect.soft(rig.sessionManager.hasSession(writerDoc, session)).toBe(true);
      secondHold.release.resolve();
      expect((await second).status).toBe(200);
      advanceClock(701);
      expect((await occupy(rig, afterOverlapDoc)).status).toBe(200);
      expect(rig.sessionManager.hasSession(writerDoc, session)).toBe(false);
      expect(rig.sessionManager.liveSessionCount).toBe(2);
    } finally {
      for (const hold of holds) hold.release.resolve();
      await Promise.allSettled([first, second]);
    }
  });

  test('a refused text patch releases its session for later idle reclamation', async () => {
    const rig = await startCappedServer(700);
    const docPrefix = `session-refusal-${randomUUID()}`;
    const writerDoc = `${docPrefix}/writer.md`;
    const [firstDoc, nextDoc] = [`${docPrefix}/first`, `${docPrefix}/next`];
    const agentId = 'refused-writer';
    const advanceClock = freezeClock();
    const session = toBroadcasterKey(
      await agentWriteMdSession(rig, '# Doc\n', {
        documentPath: writerDoc,
        agentId,
        position: 'replace',
      }),
    );
    expect(
      (
        await agentPatchRequest(rig, {
          agentId,
          documentPath: writerDoc,
          find: 'absent target',
          replace: 'new text',
        })
      ).status,
    ).toBe(404);
    expect(rig.sessionManager.hasSession(writerDoc, session)).toBe(true);
    expect((await occupy(rig, firstDoc)).status).toBe(200);
    advanceClock(701);
    expect((await occupy(rig, nextDoc)).status).toBe(200);
    expect(rig.sessionManager.hasSession(writerDoc, session)).toBe(false);
    expect(rig.sessionManager.liveSessionCount).toBe(2);
  });

  test('a write refused at capacity leaves its later session reclaimable once idle', async () => {
    const rig = await startCappedServer(700);
    const docPrefix = `session-capacity-refusal-${randomUUID()}`;
    const writerDoc = `${docPrefix}/writer.md`;
    const [firstDoc, secondDoc, releasedFirst, releasedNext] = [
      'first',
      'second',
      'released-first',
      'released-next',
    ].map((suffix) => `${docPrefix}/${suffix}`);
    const advanceClock = freezeClock();
    for (const documentPath of [firstDoc, secondDoc])
      expect((await occupy(rig, documentPath)).status).toBe(200);
    const agentId = 'capacity-writer';
    const write = { agentId, documentPath: writerDoc, markdown: '# Doc\n', position: 'replace' };
    const refused = await agentWriteMdRequest(rig, write);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('10');
    expect(await refused.json()).toMatchObject({ code: 'TOO_MANY_AGENT_SESSIONS' });
    advanceClock(701);
    const written = await agentWriteMdRequest(rig, write);
    expect(written.status).toBe(200);
    const session = toBroadcasterKey(await agentWriteSession(written));
    expect(rig.sessionManager.hasSession(writerDoc, session)).toBe(true);
    advanceClock(701);
    for (const documentPath of [releasedFirst, releasedNext])
      expect((await occupy(rig, documentPath)).status).toBe(200);
    expect(rig.sessionManager.hasSession(writerDoc, session)).toBe(false);
    expect(rig.sessionManager.liveSessionCount).toBe(2);
  });
});
