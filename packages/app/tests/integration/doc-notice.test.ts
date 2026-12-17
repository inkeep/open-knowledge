import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import { getMetrics } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { dismissDocNotice, fetchDocNotices } from '../../src/hooks/use-doc-notices';
import { dispatchCC1Stateless, SYSTEM_DOC_NAME } from '../../src/lib/cc1';
import {
  agentWriteMd,
  agentWriteMdRequest,
  createPublicationHold,
  createTestClient,
  createTestServer,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

const localServer = vi.hoisted(() => ({ origin: undefined as string | undefined }));

vi.mock('../../src/lib/local-api-client', async () => {
  const { createLocalApiClient } = await import('@inkeep/openknowledge-core/local-api');
  return {
    connectLocalApi: async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      localServer.origin === undefined
        ? undefined
        : createLocalApiClient({ ...options, origin: localServer.origin }),
  };
});

const cleanups: Array<() => Promise<void> | void> = [];
const publication = createPublicationHold();

afterEach(async () => {
  publication.release();
  localServer.origin = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function liveText(s: TestServer, docName: string): string {
  return s.hocuspocus.documents.get(docName)?.getText('source').toString() ?? '';
}

function edit(c: TestClient, find: string, replace: string): void {
  c.doc.transact(() => {
    const at = c.ytext.toString().indexOf(find);
    c.ytext.delete(at, find.length);
    c.ytext.insert(at, replace);
  });
}

async function serverWithOpenDoc(docName: string, saved: string) {
  const s = await createTestServer({
    debounce: 300_000,
    maxDebounce: 600_000,
    ...publication.options,
  });
  cleanups.push(() => s.cleanup());
  localServer.origin = `http://127.0.0.1:${s.port}`;
  const file = join(s.contentDir, docName);
  await agentWriteMd(s.port, saved, { docName, position: 'replace' });
  await pollUntil(
    () => existsSync(file) && readFileSync(file, 'utf-8') === saved,
    10_000,
    25,
    'the seeded document to reach disk',
  );
  publication.hold(docName);
  const c = await createTestClient(s.port, docName);
  cleanups.push(() => c.cleanup());
  await pollUntil(() => c.ytext.toString() === saved);
  return { s, c, file };
}

function watchSyncStatus(port: number): { count: () => number } {
  const doc = new Y.Doc();
  let signals = 0;
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: SYSTEM_DOC_NAME,
    document: doc,
    onStateless: ({ payload }) => {
      dispatchCC1Stateless(payload, {
        onDerivedView: (signal) => {
          if (signal.ch === 'sync-status') signals++;
        },
      });
    },
  });
  cleanups.push(() => {
    provider.destroy();
    doc.destroy();
  });
  return { count: () => signals };
}

async function noticesFor(docName: string) {
  const notices = await fetchDocNotices();
  if (notices === null) throw new Error('the app could not read the notices');
  return notices
    .filter((notice) => notice.kind !== 'unknown')
    .filter((notice) => notice.path === docName);
}

const SAVED = '# Doc\n\nShared paragraph.\n\nTail.\n';

describe('the notice on a document after an outside edit', () => {
  test('a both-kept merge reaches the app as one notice; a second collision updates it and dismissal clears it', async () => {
    const docName = `notice-both-${randomUUID()}.md`;
    const { s, c, file } = await serverWithOpenDoc(docName, SAVED);
    const syncStatus = watchSyncStatus(s.port);
    edit(c, 'Shared paragraph.', 'Shared paragraph, edited here.');
    await pollUntil(() => liveText(s, docName).includes('edited here'));
    expect(await noticesFor(docName)).toEqual([]);
    const signalsBefore = syncStatus.count();

    writeFileSync(file, '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n');
    await recheckLocalFiles(s);
    await pollUntil(() => liveText(s, docName).includes('edited outside'), 10_000, 25, 'both kept');
    await pollUntil(() => syncStatus.count() > signalsBefore, 10_000, 25, 'a sync-status signal');

    await pollUntil(
      async () => (await noticesFor(docName)).length === 1,
      10_000,
      50,
      'the both-kept notice',
    );
    const [first] = await noticesFor(docName);
    expect(first).toMatchObject({
      kind: 'both_kept',
      kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
      events: 1,
    });

    edit(c, 'Tail.', 'Tail, edited here.');
    await pollUntil(() => liveText(s, docName).includes('Tail, edited here.'));
    writeFileSync(file, '# Doc\n\nShared paragraph, edited outside.\n\nTail, edited outside.\n');
    await recheckLocalFiles(s);
    await pollUntil(
      async () => (await noticesFor(docName))[0]?.events === 2,
      10_000,
      50,
      'the second collision to update the notice',
    );
    const updated = await noticesFor(docName);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.id).toBe(first?.id);

    const signalsBeforeDismiss = syncStatus.count();
    expect(await dismissDocNotice(docName, first?.id ?? '')).toBe(true);
    expect(await noticesFor(docName)).toEqual([]);
    await pollUntil(() => syncStatus.count() > signalsBeforeDismiss, 10_000, 25, 'a signal');
  }, 60_000);

  test('an outside edit that fails the merge check keeps the version here and reaches the app with no notice', async () => {
    const docName = `notice-moved-${randomUUID()}.md`;
    const { s, c, file } = await serverWithOpenDoc(docName, '# Doc\n\nA\n\nB\n\nC\n');
    edit(c, 'B\n\nC', 'X\n\nB edited\n\nC');
    await pollUntil(() => liveText(s, docName).includes('B edited'));
    const keptLiveBefore = getMetrics().reconcileKeptLive;

    writeFileSync(file, '# Doc\n\nA\n\nX\n\nB\n\nC\n');
    await recheckLocalFiles(s);
    await pollUntil(() => getMetrics().reconcileKeptLive > keptLiveBefore, 10_000, 25, 'kept live');

    expect(liveText(s, docName)).toBe('# Doc\n\nA\n\nX\n\nB edited\n\nC\n');
    expect(await noticesFor(docName)).toEqual([]);
  }, 60_000);

  test('an outside rewrite that lands while an edit here has not reached disk keeps the edit on both clients and raises no notice', async () => {
    const docName = `notice-pending-${randomUUID()}.md`;
    const saved =
      'seed paragraph\n\n```html h=300px preview\n<script>\nconst EMBED_DATA = {"m": "M0-embed"};\n</script>\n```M3-chunked-alpha\n\nlorem ipsum\n\n<Steps>\n\n<Step>\n\nM5-jsx step body.\n\n</Step>\n\n</Steps>\n';
    const rewrite = 'M7-alpha hotel\n';
    const { s, c: typing, file } = await serverWithOpenDoc(docName, saved);
    const watching = await createTestClient(s.port, docName);
    cleanups.push(() => watching.cleanup());
    await pollUntil(() => watching.ytext.toString() === saved);

    const paragraph = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    text.applyDelta([{ insert: 'M6-echo charlie' }]);
    paragraph.insert(0, [text]);
    typing.fragment.push([paragraph]);
    await pollUntil(() => liveText(s, docName).includes('M6-echo charlie'), 10_000, 25, 'M6 live');
    const edited = `${saved}\`\`\`\n\nM6-echo charlie\n`;
    expect(liveText(s, docName)).toBe(edited);
    expect(readFileSync(file, 'utf-8')).toBe(saved);
    const keptLiveBefore = getMetrics().reconcileKeptLive;

    writeFileSync(file, rewrite);
    await recheckLocalFiles(s);
    await pollUntil(() => getMetrics().reconcileKeptLive > keptLiveBefore, 10_000, 25, 'kept live');
    publication.release();
    await recheckLocalFiles(s);

    expect(liveText(s, docName)).toBe(edited);
    expect(readFileSync(file, 'utf-8')).toBe(edited);
    await pollUntil(
      () => typing.ytext.toString() === edited && watching.ytext.toString() === edited,
      10_000,
      25,
      'both clients on the edit',
    );
    expect(await noticesFor(docName)).toEqual([]);
  }, 60_000);

  test('an agent write that lands on both kept versions raises the same notice', async () => {
    const docName = `notice-agent-${randomUUID()}.md`;
    publication.holdIntake(docName);
    const { s, c, file } = await serverWithOpenDoc(docName, SAVED);
    edit(c, 'Shared paragraph.', 'Shared paragraph, edited here.');
    await pollUntil(() => liveText(s, docName).includes('edited here'));
    writeFileSync(file, '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n');
    publication.releasePublication();

    const res = await agentWriteMdRequest(s, {
      docName,
      markdown: 'Agent line.\n',
      position: 'append',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      outcome: 'both_kept',
      saved: true,
      nextStep: 're_read',
    });

    expect(await noticesFor(docName)).toEqual([
      expect.objectContaining({
        kind: 'both_kept',
        kept: expect.objectContaining({ duplicated: 1 }),
      }),
    ]);
  }, 60_000);
});
