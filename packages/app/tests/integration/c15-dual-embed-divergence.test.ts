import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertAllConverged,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClients,
  createTestServer,
  getServerState,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const DUAL_EMBED_SEED = [
  '# C15 chart doc',
  '',
  '```html h=400px preview',
  '<div id="first"></div>',
  '<script>',
  'const FIRST = "C15-FIRST-SCRIPT";',
  'document.getElementById("first").textContent = FIRST;',
  '</script>',
  '```',
  '',
  'Prose between the two embeds.',
  '',
  '```html h=640px preview',
  '<div id="second"></div>',
  '<script>',
  'const DATA = {"label": "C15-SECOND-SCRIPT", "points": [[1, 2], [3, 4]]};',
  'document.getElementById("second").textContent = JSON.stringify(DATA);',
  '</script>',
  '```',
  '',
].join('\n');

const BRACE_INJECTION_RE = /\{onst|\{on\{|\{ons\{|\{var\{/;

function appendParagraph(client: TestClient, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const ytext = new Y.XmlText();
  ytext.applyDelta([{ insert: text }]);
  paragraph.insert(0, [ytext]);
  client.fragment.push([paragraph]);
}

function extractScriptBodies(doc: string): string[] {
  const bodies: string[] = [];
  const re = /<script[^>]*>([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null = re.exec(doc);
  while (m !== null) {
    const body = (m[1] ?? '').trim();
    if (body.length > 0) bodies.push(body);
    m = re.exec(doc);
  }
  return bodies;
}

function jsParses(code: string): boolean {
  try {
    new Function(code);
    return true;
  } catch {
    return false;
  }
}

async function awaitAllContain(clients: TestClient[], markers: string[]): Promise<void> {
  for (const marker of markers) {
    for (const client of clients) {
      await pollUntil(() => client.ytext.toString().includes(marker), 5000);
    }
  }
  for (const client of clients) await awaitConvergedServerText(server, client);
}

describe('C15: dual html-preview embeds under divergence', () => {
  test('embeds survive concurrent edits + reconnect — scripts intact, no injection, bounded', async () => {
    const documentPath = `c15-dual-embed-${crypto.randomUUID()}.md`;
    const clients = await createTestClients(server.port, {
      count: 2,
      documentPath,
      perClientOptions: { skipInvariantWatcher: true, syncControl: true },
    });
    try {
      await agentWriteMd(server.port, DUAL_EMBED_SEED, { documentPath, position: 'replace' });
      await awaitAllContain(clients, ['C15-FIRST-SCRIPT', 'C15-SECOND-SCRIPT']);

      clients[0].pauseSync();
      appendParagraph(clients[0], 'C15-WYSIWYG-A');
      appendParagraph(clients[1], 'C15-WYSIWYG-B');
      const edits = ['C15-WYSIWYG-A', 'C15-WYSIWYG-B'];
      await pollUntil(
        () => {
          const text = getServerState(server, documentPath)?.ytext.toString() ?? '';
          return edits.every((marker) => text.includes(marker));
        },
        5000,
        50,
        `the server to receive ${edits.join(', ')} in ${documentPath}`,
      );

      clients[0].resumeSync();
      await awaitAllContain(clients, ['C15-FIRST-SCRIPT', 'C15-SECOND-SCRIPT', ...edits]);

      const ytexts = clients.map((c) => c.ytext.toString());
      expect(ytexts[1]).toBe(ytexts[0]);
      for (const client of clients) assertBridgeInvariant(client.ytext, client.fragment);

      const converged = ytexts[0];

      expect(BRACE_INJECTION_RE.test(converged)).toBe(false);
      expect(converged).toContain('const DATA = {');
      const scripts = extractScriptBodies(converged);
      expect(scripts.length).toBeGreaterThanOrEqual(2);
      for (const body of scripts) {
        expect(jsParses(body)).toBe(true);
      }

      for (const m of ['C15-FIRST-SCRIPT', 'C15-SECOND-SCRIPT']) {
        expect(converged.split(m).length - 1).toBe(1);
      }

      const authoredBytes =
        Buffer.byteLength(DUAL_EMBED_SEED) + Buffer.byteLength('C15-WYSIWYG-A C15-WYSIWYG-B');
      expect(Buffer.byteLength(converged)).toBeLessThanOrEqual(authoredBytes * 3);
    } finally {
      for (const c of clients) await c.cleanup();
    }
  }, 30_000);
});

const FENCE = '`'.repeat(3);

describe('QA canary — html-preview <script> embed under concurrent source edits', () => {
  test('concurrent edits around an html-preview <script> embed do not duplicate or brace-inject', async () => {
    const documentPath = `canary-embed-${crypto.randomUUID()}.md`;
    const seed = [
      '# Demo',
      '',
      'Para A.',
      '',
      'Para B.',
      '',
      `${FENCE}html`,
      '<div id="app"></div>',
      '<script>',
      'const greeting = "hello world";',
      'document.getElementById("app").textContent = greeting;',
      '</script>',
      FENCE,
      '',
    ].join('\n');
    await agentWriteMd(server.port, seed, { documentPath, position: 'replace' });
    await wait(300);
    const clients = await createTestClients(server.port, { count: 2, documentPath });
    try {
      await assertAllConverged(clients, { timeout: 5000 });
      const a = clients[0].ytext;
      const b = clients[1].ytext;
      const ia = a.toString().indexOf('Para A.') + 'Para A.'.length;
      clients[0].doc.transact(() => a.insert(ia, ' edit-A'));
      const ib = b.toString().indexOf('Para B.') + 'Para B.'.length;
      clients[1].doc.transact(() => b.insert(ib, ' edit-B'));
      await assertAllConverged(clients, { timeout: 5000 });

      const after = clients[0].ytext.toString();
      expect(after).toContain('edit-A');
      expect(after).toContain('edit-B');
      expect((after.match(/<script>/g) ?? []).length).toBe(1);
      expect((after.match(/const greeting/g) ?? []).length).toBe(1);
      expect(after).not.toContain('{onst');
      expect(after).not.toContain('{ons{');
      expect(after.length).toBeLessThan(seed.length + 64);
    } finally {
      await Promise.all(clients.map((c) => c.cleanup()));
    }
  }, 30_000);
});
