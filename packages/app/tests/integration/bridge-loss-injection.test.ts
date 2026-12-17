import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { LossCaptureRing, lossCaptureCurrentPath } from '@inkeep/openknowledge-server';
import { getSchema, type JSONContent } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  createTestServer,
  getServerState,
  mdManager,
  type TestServer,
} from './test-harness.ts';

const schema = getSchema(sharedExtensions);
const freshMdManager = new MarkdownManager({
  extensions: sharedExtensions,
  deriveStructuralFreshness: true,
});
const GEN1 =
  '## Guide\n\nIntro paragraph.\n\n<Steps>\n\n<Step>\n\nStep one bod\n\n</Step>\n\n</Steps>\n';
const STALE_LINE = 'Step one bod';
const PENDING_LINE = 'Zzz unpropagated pending sentinel keystroke.';

interface LossRingEvent {
  event: string;
  docName: string;
  site?: string;
  direction?: string;
  writerId?: string | null;
  lostLen?: number;
  digest?: string;
}

function mutateFirstText(node: JSONContent, from: string, to: string): boolean {
  if (typeof node.text === 'string' && node.text === from) {
    node.text = to;
    return true;
  }
  for (const child of node.content ?? []) {
    if (mutateFirstText(child, from, to)) return true;
  }
  return false;
}

function serializeFragment(fragment: Y.XmlFragment): string {
  return freshMdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
}

function readLossEvents(server: TestServer): LossRingEvent[] {
  let raw: string;
  try {
    raw = readFileSync(lossCaptureCurrentPath(server.contentDir, server.configHomeDir), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return raw
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as LossRingEvent);
}

async function pollForTrip(
  server: TestServer,
  predicate: (e: LossRingEvent) => boolean,
  timeoutMs = 8000,
): Promise<LossRingEvent> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = readLossEvents(server).find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for a detector-trip loss-ring event');
}

function stageUnpropagatedKeystroke(doc: Y.Doc, ytext: Y.Text, fragment: Y.XmlFragment): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 10_000);
  doc.transact(() => {
    ytext.insert(ytext.length, '\nTrailing.\n');
  }, 'external-peer');
  const echo = mdManager.parse(ytext.toString()) as JSONContent;
  expect(mutateFirstText(echo, STALE_LINE, PENDING_LINE)).toBe(true);
  doc.transact(() => {
    updateYFragment(doc, fragment, schema.nodeFromJSON(echo), {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, 'wysiwyg-echo');
  expect(serializeFragment(fragment)).toContain(PENDING_LINE);
  expect(ytext.toString()).not.toContain(PENDING_LINE);
  vi.useRealTimers();
}

describe('H3 paired-intake loss injection through public paths', () => {
  let server: TestServer;

  beforeEach(async () => {
    server = await createTestServer({
      bridgeGuards: {
        deferGuardEnabled: false,
        lossDetectorEnabled: true,
        fixedPointBackstopEnabled: true,
        preDrainEnabled: true,
      },
      debounce: 300_000,
      maxDebounce: 600_000,
    });
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterEach(async () => {
    vi.useRealTimers();
    await server.cleanup();
  });

  test('agent-write overwrite of un-propagated content trips the detector', async () => {
    const documentPath = `loss-agent-${crypto.randomUUID().slice(0, 8)}.md`;
    const created = await agentWriteMdRequest(server.port, {
      markdown: GEN1,
      position: 'replace',
      documentPath,
    });
    expect(created.status).toBe(200);

    const state = getServerState(server, documentPath);
    const doc = server.hocuspocus.documents.get(documentPath) as unknown as Y.Doc;
    stageUnpropagatedKeystroke(doc, state?.ytext as Y.Text, state?.fragment as Y.XmlFragment);

    const res = await agentWriteMdRequest(server.port, {
      markdown: '## Guide\n\nIntro paragraph.\n\nReplaced body.\n',
      position: 'replace',
      documentPath,
    });
    expect(res.status).toBe(200);

    const trip = await pollForTrip(
      server,
      (e) =>
        e.event === 'detector-trip' &&
        e.site === 'agent-write-intake' &&
        e.docName === documentPath,
    );
    expect(trip.direction).toBe('b');
    expect(trip.lostLen).toBeGreaterThanOrEqual(PENDING_LINE.length);
    expect(JSON.stringify(trip)).not.toContain(PENDING_LINE);
  });

  test('an out-of-band disk edit over un-propagated content trips the detector', async () => {
    const documentPath = `loss-watcher-${crypto.randomUUID().slice(0, 8)}.md`;
    const created = await agentWriteMdRequest(server.port, {
      markdown: GEN1,
      position: 'replace',
      documentPath,
    });
    expect(created.status).toBe(200);

    const filePath = join(server.contentDir, documentPath);
    await vi.waitFor(() => {
      expect(readFileSync(filePath, 'utf-8')).toContain('Step one bod');
    });
    await new Promise((r) => setTimeout(r, 1_000));

    const state = getServerState(server, documentPath);
    const doc = server.hocuspocus.documents.get(documentPath) as unknown as Y.Doc;
    const ytext = state?.ytext as Y.Text;
    const fragment = state?.fragment as Y.XmlFragment;
    stageUnpropagatedKeystroke(doc, ytext, fragment);

    writeFileSync(
      filePath,
      GEN1.replace('Intro paragraph.', 'Intro paragraph, edited out of band.'),
      'utf-8',
    );
    expect(serializeFragment(fragment)).toContain(PENDING_LINE);
    expect(ytext.toString()).not.toContain(PENDING_LINE);

    const deadline = Date.now() + 24_000;
    const remaining = (): number => Math.max(0, deadline - Date.now());
    const trip = await pollForTrip(
      server,
      (e) =>
        e.event === 'detector-trip' &&
        e.site === 'file-watcher-intake' &&
        e.docName === documentPath,
      remaining(),
    );
    expect(trip.direction).toBe('b');
    expect(trip.writerId).toBe('file-system');
    expect(trip.lostLen).toBeGreaterThanOrEqual(PENDING_LINE.length);
    expect(JSON.stringify(trip)).not.toContain(PENDING_LINE);

    await vi.waitFor(
      () => {
        expect(ytext.toString()).toContain('edited out of band');
      },
      { timeout: remaining() },
    );
    expect(ytext.toString()).not.toContain(PENDING_LINE);
    expect(serializeFragment(fragment)).not.toContain(PENDING_LINE);
  }, 30_000);
});

describe('an out-of-band disk edit beside a keystroke the page already holds', () => {
  let server: TestServer;

  beforeEach(async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterEach(async () => {
    await server.cleanup();
  });

  test('keeps the keystroke in the page and on disk, and reports no loss', async () => {
    const documentPath = `loss-kept-${crypto.randomUUID().slice(0, 8)}.md`;
    const created = await agentWriteMdRequest(server.port, {
      markdown: GEN1,
      position: 'replace',
      documentPath,
    });
    expect(created.status).toBe(200);
    const filePath = join(server.contentDir, documentPath);
    const state = getServerState(server, documentPath);
    const doc = server.hocuspocus.documents.get(documentPath) as unknown as Y.Doc;
    const ytext = state?.ytext as Y.Text;
    const fragment = state?.fragment as Y.XmlFragment;

    const typed = mdManager.parse(ytext.toString()) as JSONContent;
    expect(mutateFirstText(typed, STALE_LINE, PENDING_LINE)).toBe(true);
    doc.transact(() => {
      updateYFragment(doc, fragment, schema.nodeFromJSON(typed), {
        mapping: new Map(),
        isOMark: new Map(),
      });
    }, 'wysiwyg-keystroke');
    await vi.waitFor(() => expect(readFileSync(filePath, 'utf-8')).toContain(PENDING_LINE), {
      timeout: 15_000,
    });

    writeFileSync(
      filePath,
      readFileSync(filePath, 'utf-8').replace(
        'Intro paragraph.',
        'Intro paragraph, edited out of band.',
      ),
    );
    await vi.waitFor(
      () => {
        expect(readFileSync(filePath, 'utf-8')).toContain('edited out of band');
        expect(ytext.toString()).toContain('edited out of band');
      },
      { timeout: 15_000 },
    );

    expect(ytext.toString()).toContain(PENDING_LINE);
    expect(serializeFragment(fragment)).toContain(PENDING_LINE);
    expect(readFileSync(filePath, 'utf-8')).toContain(PENDING_LINE);
    await server.settleLocalFiles();
    await new LossCaptureRing({
      projectDir: server.contentDir,
      home: server.configHomeDir,
    }).drain();
    expect(
      readLossEvents(server).filter(
        (e) => e.docName === documentPath && e.event === 'detector-trip',
      ),
    ).toEqual([]);
  }, 30_000);
});
