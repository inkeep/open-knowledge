import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import {
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
} from './test-harness';

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  const run = cleanup;
  cleanup = null;
  await run?.();
});

function typeKeystrokes(fragment: Y.XmlFragment, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  paragraph.insert(0, [content]);
  fragment.push([paragraph]);
  for (const [index, character] of [...text].entries()) content.insert(index, character);
}

test('a collab connection to a page never created syncs, and the first edit creates the page', async () => {
  const server: TestServer = await createTestServer();
  const pool = new ProviderPool(3, `${server.wsUrl}/collab`);
  cleanup = async () => {
    pool.dispose();
    await server.cleanup();
  };
  const documentPath = `never-created-${randomUUID()}.md`;
  const path = join(server.contentDir, documentPath);
  await seedPoolServerInstanceId(server, pool);
  pool.open(documentPath);
  pool.setActive(documentPath);

  await pollUntil(
    () => pool.getActive()?.provider.isSynced === true,
    10_000,
    25,
    'the first sync of a page never created',
  );
  expect(existsSync(path)).toBe(false);

  const document = pool.getActive()?.provider.document;
  if (!document) throw new Error('active provider missing');
  typeKeystrokes(document.getXmlFragment('default'), 'Created on first edit');
  await pollUntil(
    () => existsSync(path) && readFileSync(path, 'utf-8').includes('Created on first edit'),
    15_000,
    50,
    `${documentPath} to hold the typed text`,
  );
});
