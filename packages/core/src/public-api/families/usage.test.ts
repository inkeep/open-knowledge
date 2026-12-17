import { describe, expect, test } from 'vitest';
import { createPublicApiClient } from '../client.ts';

const DOCUMENT = {
  id: 'doc_0123456789abcdefghjkmnpqrs',
  path: 'notes/plan.md',
  bytes: 900,
  historyBytes: 4_000,
  createdAt: '2026-11-02T08:00:00.000Z',
};

const ASSET = {
  id: '87654321-4321-4321-8321-210987654321',
  path: 'media/logo.png',
  bytes: 7,
  historyBytes: 3,
  createdAt: '2026-11-03T09:30:00.000Z',
};

function clientAnswering(body: unknown) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body),
  });
}

test('a usage reply must include the resume threshold even when there is no limit', async () => {
  const usage = {
    state: 'ok',
    usedBytes: 12,
    sampledAt: '2026-11-24T00:00:00.000Z',
    stopBytes: null,
    warnAtBytes: null,
  };
  await expect(clientAnswering(usage).brains.usage.get({ brainId: 'local' })).rejects.toThrow(
    'Output validation failed',
  );
  const complete = { ...usage, resumeBelowBytes: null };
  await expect(clientAnswering(complete).brains.usage.get({ brainId: 'local' })).resolves.toEqual(
    complete,
  );
});

describe('the usage lists', () => {
  test('a page keeps the cursor it carries', async () => {
    expect(
      await clientAnswering({ items: [DOCUMENT], nextCursor: 'next' }).brains.usage.documents.list({
        brainId: 'local',
      }),
    ).toEqual({ items: [DOCUMENT], nextCursor: 'next' });
    expect(
      await clientAnswering({ items: [ASSET], nextCursor: null }).brains.usage.assets.list({
        brainId: 'local',
      }),
    ).toEqual({ items: [ASSET], nextCursor: null });
  });

  test('an answer without nextCursor is refused', async () => {
    await expect(
      clientAnswering({ items: [DOCUMENT] }).brains.usage.documents.list({ brainId: 'local' }),
    ).rejects.toThrow('Output validation failed');
    await expect(
      clientAnswering({ items: [ASSET] }).brains.usage.assets.list({ brainId: 'local' }),
    ).rejects.toThrow('Output validation failed');
  });
});
