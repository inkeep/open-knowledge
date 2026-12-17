import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { type CC1DerivedViewPayload, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import {
  AgentSessionManager,
  BacklinkIndex,
  CC1_DEBOUNCE_MS,
  reconcile,
} from '@inkeep/openknowledge-server';
import * as encoding from 'lib0/encoding';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  isDocumentListed,
  readBrainListing,
  readListedDocumentNames,
} from '../brain-listing.test-helper';
import { connectSystemDoc } from './cc1-files-signals.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  createPageRequest,
  createTestServer,
  fetchDocumentContent,
  pollUntil,
  type TestServer,
  waitForSync,
} from './test-harness';

let server: TestServer;

const SIGNAL_SETTLE_MS = 3 * CC1_DEBOUNCE_MS;

async function waitForFileSignal(signals: readonly CC1DerivedViewPayload[], previousCount: number) {
  await pollUntil(() => signals.length > previousCount, 5000, 20, 'a new ch:files signal');
}

async function settledSignalCount(signals: readonly unknown[]): Promise<number> {
  let seen = signals.length;
  let quietSince = Date.now();
  await pollUntil(
    () => {
      if (signals.length !== seen) {
        seen = signals.length;
        quietSince = Date.now();
      }
      return Date.now() - quietSince >= SIGNAL_SETTLE_MS;
    },
    5000,
    20,
    'the ch:files signals to settle',
  );
  return signals.length;
}

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('CC1 broadcast — L1 integration', () => {
  test('disk write triggers onStateless with valid CC1 signal', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);
      await wait(100);

      const fileName = `cc1-test-${crypto.randomUUID()}.md`;
      const beforeCreate = signals.length;
      writeFileSync(join(server.contentDir, fileName), '# hello\n', 'utf-8');
      await waitForFileSignal(signals, beforeCreate);

      expect(signals.length).toBeGreaterThanOrEqual(1);
      const signal = signals[beforeCreate];
      expect(signal.v).toBe(1);
      expect(signal.ch).toBe('files');
      expect(typeof signal.seq).toBe('number');
      expect(signal.seq).toBeGreaterThanOrEqual(1);
    } finally {
      destroy();
    }
  });

  test('empty disk-created markdown file triggers ch:files and appears in documents', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);
      await wait(100);

      const documentPath = `cc1-empty-${crypto.randomUUID()}.md`;
      const filesBefore = Math.max(0, ...signals.map((signal) => signal.seq));
      writeFileSync(join(server.contentDir, documentPath), '', 'utf-8');

      await pollUntil(
        () => signals.some((signal) => signal.seq > filesBefore),
        5000,
        50,
        'a files signal caused after the empty-file write',
      );
      expect(signals.some((signal) => signal.ch === 'files' && signal.seq > filesBefore)).toBe(
        true,
      );

      await expect(
        pollUntil(
          () => isDocumentListed(server.port, documentPath),
          5000,
          50,
          'the empty file to appear in documents',
        ),
      ).resolves.toBeUndefined();
    } finally {
      destroy();
    }
  });

  test('10 spaced creates produce 10 signals with monotonic seq', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);
      await wait(300);
      const baseline = signals.length;

      for (let i = 0; i < 10; i++) {
        const fileName = `cc1-mono-${i}-${crypto.randomUUID()}.md`;
        writeFileSync(join(server.contentDir, fileName), `# file ${i}\n`, 'utf-8');
        const expected = baseline + i + 1;
        try {
          await pollUntil(() => signals.length >= expected, 5000, 20);
        } catch {
          throw new Error(
            `create ${i}: ch:files signal ${expected - baseline} never arrived ` +
              `(have ${signals.length - baseline} test signals) — watcher event lost?`,
          );
        }
        expect(signals.length).toBe(expected);
      }

      await wait(300);
      expect(signals.length).toBe(baseline + 10);

      const testSignals = signals.slice(baseline);
      for (let i = 1; i < testSignals.length; i++) {
        expect(testSignals[i].seq).toBeGreaterThan(testSignals[i - 1].seq);
      }
    } finally {
      destroy();
    }
  });

  test('burst of rapid creates debounces to ~1 signal', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);
      await wait(300);
      const baseline = signals.length;

      const burstDocs: string[] = [];
      for (let i = 0; i < 50; i++) {
        const documentPath = `cc1-burst-${i}-${crypto.randomUUID()}.md`;
        burstDocs.push(documentPath);
        writeFileSync(join(server.contentDir, documentPath), `# burst ${i}\n`, 'utf-8');
      }

      await pollUntil(() => signals.length > baseline, 5000, 20, 'a ch:files signal for the burst');
      await pollUntil(
        async () => {
          const listed = new Set(await readListedDocumentNames(server.port));
          return burstDocs.every((documentPath) => listed.has(documentPath));
        },
        5000,
        50,
        'every burst file in the listing',
      );

      const burstSignals = (await settledSignalCount(signals)) - baseline;
      expect(burstSignals).toBeLessThanOrEqual(5);
      expect(burstSignals).toBeGreaterThanOrEqual(1);
    } finally {
      destroy();
    }
  });

  test('file update does not trigger ch:files signal', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);

      const fileName = `cc1-update-test-${crypto.randomUUID()}.md`;
      const filePath = join(server.contentDir, fileName);
      const beforeCreate = signals.length;
      writeFileSync(filePath, '# original\n', 'utf-8');
      await waitForFileSignal(signals, beforeCreate);
      const createCount = await settledSignalCount(signals);
      expect(createCount).toBeGreaterThanOrEqual(1);

      writeFileSync(filePath, '# updated content\n', 'utf-8');

      await pollUntil(
        async () => {
          const response = await fetchDocumentContent(server.port, fileName);
          const body: { content: string } = await response.json();
          return body.content === '# updated content\n';
        },
        5000,
        50,
        'the edited document to be readable',
      );
      expect(await settledSignalCount(signals)).toBe(createCount);
    } finally {
      destroy();
    }
  });

  test('skip surface: no __system__ state in any subsystem', async () => {
    expect(existsSync(join(server.contentDir, '__system__.md'))).toBe(false);

    const body = await readBrainListing(server.port, {});
    const systemDocs = body.items.filter(
      (d) => d.path === '__system__' || d.path === '__system__.md',
    );
    expect(systemDocs).toHaveLength(0);
  });

  test('The versioned document create rejects __system__ documentPath', async () => {
    const res = await createPageRequest(server.port, { path: '__system__' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: 'RESERVED_DOCUMENT_NAME' });
  });

  test('forged BroadcastStateless on __system__ does not relay to other peers', async () => {
    const { provider: subscriber, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(subscriber);
      await wait(50);
      const baselineCount = signals.length;

      const enc = encoding.createEncoder();
      encoding.writeVarString(enc, SYSTEM_DOC_NAME);
      encoding.writeVarUint(enc, 6);
      encoding.writeVarString(
        enc,
        JSON.stringify({ v: 1, ch: 'files', seq: 999 } satisfies CC1DerivedViewPayload),
      );
      const forgedFrame = encoding.toUint8Array(enc);

      const attackerWs = new WebSocket(`ws://127.0.0.1:${server.port}/collab`);
      await new Promise<void>((resolve, reject) => {
        attackerWs.onopen = () => resolve();
        attackerWs.onerror = (e) => reject(new Error(`ws error: ${String(e)}`));
      });
      attackerWs.send(forgedFrame);
      await wait(200);

      expect(signals.length).toBe(baselineCount);
      attackerWs.close();
    } finally {
      destroy();
    }
  });

  test('signal payload shape conforms to CC1 contract v1', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);
      await wait(100);

      const fileName = `cc1-shape-${crypto.randomUUID()}.md`;
      const beforeCreate = signals.length;
      writeFileSync(join(server.contentDir, fileName), '# shape test\n', 'utf-8');
      await waitForFileSignal(signals, beforeCreate);

      expect(signals.length).toBeGreaterThanOrEqual(1);
      const payload = signals[beforeCreate];
      expect(Object.keys(payload).sort()).toEqual(['ch', 'dirs', 'seq', 'v']);
      expect(payload.dirs).toEqual(['']);
      expect(payload.v).toBe(1);
      expect(typeof payload.ch).toBe('string');
      expect(typeof payload.seq).toBe('number');
    } finally {
      destroy();
    }
  });

  test('file delete triggers ch:files signal', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);

      const fileName = `cc1-delete-test-${crypto.randomUUID()}.md`;
      const filePath = join(server.contentDir, fileName);
      const beforeCreate = signals.length;
      writeFileSync(filePath, '# to be deleted\n', 'utf-8');
      await waitForFileSignal(signals, beforeCreate);
      const createCount = await settledSignalCount(signals);
      expect(createCount).toBeGreaterThanOrEqual(1);

      unlinkSync(filePath);
      await waitForFileSignal(signals, createCount);
      const deleteSignal = signals[signals.length - 1];
      expect(deleteSignal.v).toBe(1);
      expect(deleteSignal.ch).toBe('files');
      expect(deleteSignal.seq).toBeGreaterThan(0);
    } finally {
      destroy();
    }
  });

  test('file rename triggers ch:files signal', async () => {
    const { provider, signals, destroy } = connectSystemDoc(server.port);
    try {
      await waitForSync(provider);

      const oldName = `cc1-rename-old-${crypto.randomUUID()}.md`;
      const newName = `cc1-rename-new-${crypto.randomUUID()}.md`;
      const oldPath = join(server.contentDir, oldName);
      const newPath = join(server.contentDir, newName);
      const beforeCreate = signals.length;
      writeFileSync(oldPath, '# to be renamed\n', 'utf-8');
      await waitForFileSignal(signals, beforeCreate);
      const createCount = await settledSignalCount(signals);
      expect(createCount).toBeGreaterThanOrEqual(1);

      renameSync(oldPath, newPath);
      await waitForFileSignal(signals, createCount);
      const lastSignal = signals[signals.length - 1];
      expect(lastSignal.v).toBe(1);
      expect(lastSignal.ch).toBe('files');
    } finally {
      destroy();
    }
  });

  test('reconcile with __system__ documentPath returns noop', () => {
    const result = reconcile({
      documentPath: SYSTEM_DOC_NAME,
      base: '',
      ours: 'any content',
      theirs: 'different content',
    });
    expect(result.kind).toBe('noop');
  });

  test('BacklinkIndex.updateDocument(__system__, ...) is a no-op', () => {
    const idx = new BacklinkIndex({
      projectDir: server.contentDir,
      contentDir: server.contentDir,
    });

    idx.updateDocument(SYSTEM_DOC_NAME, [{ target: 'some-page', snippet: null }]);
    idx.updateDocumentFromMarkdown(SYSTEM_DOC_NAME, '# Has [[some-page]] link');

    expect(idx.getForwardLinks(SYSTEM_DOC_NAME)).toEqual([]);

    const backlinks = idx.getBacklinks('some-page');
    expect(backlinks.find((b) => b.source === SYSTEM_DOC_NAME)).toBeUndefined();

    expect(() => idx.deleteDocument(SYSTEM_DOC_NAME)).not.toThrow();
  });

  test('an AgentSessionManager refuses to open a session on __system__', async () => {
    await expect(
      new AgentSessionManager(server.hocuspocus).getSession(SYSTEM_DOC_NAME),
    ).rejects.toThrow(/reserved/i);
  });

  test('disk-to-signal latency p95 under budget', async () => {
    const doc = new Y.Doc();
    const arrivals: Array<{ seq: number; at: number }> = [];
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `ws://127.0.0.1:${server.port}/collab`,
      name: SYSTEM_DOC_NAME,
      document: doc,
      connect: true,
      onStateless: ({ payload }) => {
        try {
          const parsed = JSON.parse(payload) as CC1DerivedViewPayload;
          arrivals.push({ seq: parsed.seq, at: performance.now() });
        } catch {}
      },
    });
    try {
      await waitForSync(provider);
      await wait(300);
      const arrivalBaseline = arrivals.length;

      const sendTimes: number[] = [];

      const N = 20;
      for (let i = 0; i < N; i++) {
        const fileName = `cc1-latency-${i}-${crypto.randomUUID()}.md`;
        const sendAt = performance.now();
        writeFileSync(join(server.contentDir, fileName), `# ${i}\n`, 'utf-8');
        sendTimes.push(sendAt);
        await pollUntil(() => arrivals.length >= arrivalBaseline + i + 1, 5000, 20);
      }

      const testArrivals = arrivals.slice(arrivalBaseline);
      const paired = Math.min(sendTimes.length, testArrivals.length);
      const latencies: number[] = [];
      for (let i = 0; i < paired; i++) {
        latencies.push(testArrivals[i].at - sendTimes[i]);
      }

      if (latencies.length === 0) {
        throw new Error('no latency samples captured');
      }

      latencies.sort((a, b) => a - b);
      const p95Idx = Math.max(0, Math.floor(latencies.length * 0.95) - 1);
      const p95 = latencies[p95Idx];

      expect(p95).toBeLessThan(2000);
    } finally {
      provider.destroy();
      doc.destroy();
    }
  });
});
