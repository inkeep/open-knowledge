import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

const HIGHEST_CLIENT_ID = 0xffffffff;
const BODY_ONLY = 'Typed body\n\n';
const FRONTMATTER_FIRST = `---\ntitle: T\n---\n${BODY_ONLY}`;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('adding the first property before the server echoes the typed body', () => {
  test('keeps the frontmatter at the top of the page', async () => {
    const documentPath = `fm-first-property-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath, {
      syncControl: true,
      skipInvariantWatcher: true,
    });
    const binding = bindFrontmatterDoc(client.provider, {
      localEditsAwaitServer: () => client.provider.hasUnsyncedChanges,
    });
    const sourceWhenAcknowledged: string[] = [];
    const onUnsyncedChanges = ({ number }: { number: number }) => {
      if (number === 0) sourceWhenAcknowledged.push(client.ytext.toString());
    };
    try {
      client.doc.clientID = HIGHEST_CLIENT_ID;
      client.pauseSync();
      client.doc.transact(() => {
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText('Typed body')]);
        client.fragment.insert(0, [paragraph]);
      });
      const beforeEcho = binding.patch({ title: 'T' });
      const sourceBeforeEcho = client.ytext.toString();

      client.provider.on('unsyncedChanges', onUnsyncedChanges);
      client.resumeSync();
      await pollUntil(
        () => !client.provider.hasUnsyncedChanges,
        10_000,
        50,
        'the server to acknowledge the typed body',
      );
      client.provider.off('unsyncedChanges', onUnsyncedChanges);
      const afterFirstAttempt = await awaitConvergedServerText(server, client);
      const afterEcho = binding.patch({ title: 'T' });
      const converged = await awaitConvergedServerText(server, client);

      expect(afterFirstAttempt).toBe(BODY_ONLY);
      expect(converged).toBe(FRONTMATTER_FIRST);
      expect(sourceWhenAcknowledged).toEqual([BODY_ONLY]);
      expect(beforeEcho.ok ? 'written' : beforeEcho.error.code).toBe('NOT_SYNCED');
      expect(sourceBeforeEcho).toBe('');
      expect(afterEcho.ok).toBe(true);
      expect(client.ytext.toString()).toBe(converged);
    } finally {
      client.provider.off('unsyncedChanges', onUnsyncedChanges);
      binding.dispose();
      await client.cleanup();
    }
  });
});
