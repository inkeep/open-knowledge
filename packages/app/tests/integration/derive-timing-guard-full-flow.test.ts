import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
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

describe('derive-timing guard — full-flow on a booted server', () => {
  let server: TestServer;

  afterEach(async () => {
    vi.useRealTimers();
    await server.cleanup();
  });

  test(
    'the guard preserves an un-propagated keystroke on the real server',
    async () => {
      server = await createTestServer();
      const documentPath = `defer-full-${crypto.randomUUID().slice(0, 8)}.md`;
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
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );

  test(
    'with the guard disabled the same staging stomps the keystroke',
    async () => {
      server = await createTestServer({
        bridgeGuards: {
          deferGuardEnabled: false,
          lossDetectorEnabled: true,
          fixedPointBackstopEnabled: true,
          preDrainEnabled: true,
        },
      });
      const documentPath = `defer-off-${crypto.randomUUID().slice(0, 8)}.md`;
      const res = await agentWriteMdRequest(server.port, {
        markdown: GEN1,
        position: 'replace',
        documentPath,
      });
      expect(res.status).toBe(200);

      const doc = server.hocuspocus.documents.get(documentPath) as unknown as Y.Doc;
      const state = getServerState(server, documentPath);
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

      const afterOff = serializeFragment(fragment);
      expect(afterOff).not.toContain(PENDING_LINE);
      expect(afterOff).toContain(STALE_LINE);
      expect(afterOff).toContain('Another source line.');
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );
});
