import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

const brainId = '42345678-1234-4234-8234-123456789012';
const token = 'comments-route-secret';
const authorized = { authorization: `Bearer ${token}` };

let directory: string;
let host: Awaited<ReturnType<typeof bootNodeBrain>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'node-comments-route-'));
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    principalResolver: localTokenResolver(token, 'comments-route-user'),
  });
}, 60_000);

afterAll(async () => {
  await host?.close();
  await rm(directory, { recursive: true, force: true });
});

test('the comments route refuses a missing or wrong token before reading or writing a thread', async () => {
  const refused: Record<string, string>[] = [{}, { authorization: 'Bearer incorrect' }];
  for (const brain of [brainId, 'local']) {
    const comments = `${host.url}/v1/brains/${brain}/comments`;
    for (const headers of refused) {
      const label = `${brain} ${JSON.stringify(headers)}`;
      const listed = await fetch(comments, {
        headers: { 'openknowledge-connection-type': 'cli', ...headers },
      });
      expect(listed.status, label).toBe(401);
      expect(await listed.json()).toMatchObject({ code: 'UNAUTHORIZED' });
      const created = await fetch(comments, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          ...headers,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          documentId: crypto.randomUUID(),
          target: { kind: 'document' },
          visibility: 'shared',
          body: 'Written without a credential',
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      expect(created.status, label).toBe(401);
      expect(await created.json()).toMatchObject({ code: 'UNAUTHORIZED' });
    }
  }
  const listed = await fetch(`${host.url}/v1/brains/${brainId}/comments`, {
    headers: { 'openknowledge-connection-type': 'cli', ...authorized },
  });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({ items: [], nextCursor: null });
});
