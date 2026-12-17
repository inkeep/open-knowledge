import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { LossCaptureRing, lossCaptureCurrentPath } from '@inkeep/openknowledge-server';
import { getSchema, type JSONContent } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
const PENDING_LINE = 'Step one body.';
const GUARD_DEFER_EVENT = 'guard-defer';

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

function readLossEvents(brainDir: string, home: string): Array<{ event: string; docName: string }> {
  return readFileSync(lossCaptureCurrentPath(brainDir, home), 'utf-8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { event: string; docName: string });
}

async function settleLossWrites(brainDir: string, home: string): Promise<void> {
  await new LossCaptureRing({ projectDir: brainDir, home }).drain();
}

async function stageGuardDefer(server: TestServer, documentPath: string): Promise<void> {
  const res = await agentWriteMdRequest(server.port, {
    markdown: GEN1,
    position: 'replace',
    documentPath,
  });
  expect(res.status).toBe(200);

  const doc = server.hocuspocus.documents.get(documentPath) as unknown as Y.Doc;
  expect(doc).toBeTruthy();
  const state = getServerState(server, documentPath);
  expect(state?.ytext.toString()).toContain(STALE_LINE);
  const ytext = state?.ytext as Y.Text;
  const fragment = state?.fragment as Y.XmlFragment;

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

  doc.transact(() => {
    ytext.insert(ytext.length, '\nAnother source line.\n');
  }, 'external-peer');
  expect(serializeFragment(fragment)).toContain(PENDING_LINE);

  vi.useRealTimers();
}

describe('loss-capture ring — records while local diagnostics are on', () => {
  const owned: Array<{ server: TestServer; dirs: string[] }> = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const { server, dirs } of owned.splice(0)) {
      await server.cleanup();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    "a defer lands a content-free guard-defer event in the brain's logs folder",
    async () => {
      const server = await createTestServer();
      owned.push({ server, dirs: [] });
      const documentPath = `ring-on-${crypto.randomUUID().slice(0, 8)}.md`;
      await stageGuardDefer(server, documentPath);
      await settleLossWrites(server.contentDir, server.configHomeDir);

      const deferEvents = readLossEvents(server.contentDir, server.configHomeDir).filter(
        (e) => e.event === GUARD_DEFER_EVENT,
      );
      expect(deferEvents.map((e) => e.docName)).toEqual([documentPath]);
      expect(existsSync(lossCaptureCurrentPath(server.contentDir))).toBe(false);
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );

  test(
    'with local diagnostics off on this computer the guard still defers and nothing is recorded',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-ring-off-home-'));
      const server = await createTestServer({
        configHomedirOverride: home,
        diagnosticsRecord: false,
      });
      owned.push({ server, dirs: [home] });
      const documentPath = `ring-off-${crypto.randomUUID().slice(0, 8)}.md`;
      await stageGuardDefer(server, documentPath);
      await settleLossWrites(server.contentDir, home);

      expect(existsSync(lossCaptureCurrentPath(server.contentDir, home))).toBe(false);
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );
});
