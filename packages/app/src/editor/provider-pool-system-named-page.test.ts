import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
} from '../../tests/integration/test-harness';
import { isSystemDoc } from './is-system-doc';
import { ProviderPool } from './provider-pool.test-helper';

const PAGE = '__system__.md';

let pool: ProviderPool | undefined;
let server: TestServer | undefined;

afterEach(async () => {
  pool?.dispose();
  pool = undefined;
  await server?.cleanup();
  server = undefined;
});

test('a page named __system__.md opens room __system__.md and leaves the system channel __system__ untouched', async () => {
  server = await createTestServer();
  const live = new ProviderPool(3, `${server.wsUrl}/collab`);
  pool = live;
  await seedPoolServerInstanceId(server, live);
  const systemDocument = new Y.Doc();
  const system = live.session.createProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    name: SYSTEM_DOC_NAME,
    document: systemDocument,
  });
  onTestFinished(() => system.destroy());
  await pollUntil(() => system.isSynced, 10_000, 50);
  const hocuspocus = server.hocuspocus;
  const systemRoom = hocuspocus.documents.get(SYSTEM_DOC_NAME);
  expect(systemRoom).toBeDefined();
  const systemStateBefore = systemRoom && Y.encodeStateAsUpdate(systemRoom);

  expect(isSystemDoc(PAGE)).toBe(false);
  const entry = live.open(PAGE);
  live.setActive(PAGE);
  if (entry?.kind !== 'active') throw new Error('expected the page to open');
  expect(entry.provider).not.toBe(system);
  expect(entry.provider.configuration.name).toBe(PAGE);
  await pollUntil(() => entry.provider.isSynced, 10_000, 50);

  entry.provider.document.getText('source').insert(0, 'a page, not the system channel');
  await pollUntil(
    () =>
      hocuspocus.documents.get(PAGE)?.getText('source').toString() ===
      'a page, not the system channel',
    10_000,
    50,
  );

  expect(live.has(SYSTEM_DOC_NAME)).toBe(false);
  expect([...live.entries.keys()]).toEqual([PAGE]);
  expect(hocuspocus.documents.get(SYSTEM_DOC_NAME)).toBe(systemRoom);
  expect(systemRoom && Y.encodeStateAsUpdate(systemRoom)).toEqual(systemStateBefore);
  expect(systemDocument.getText('source').toString()).toBe('');

  live.close(PAGE);
  expect(system.configuration.name).toBe(SYSTEM_DOC_NAME);
  expect(system.configuration.document).toBe(systemDocument);
  expect(system.isSynced).toBe(true);
});
