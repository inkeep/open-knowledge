import { expect, test } from 'vitest';
import { createContractClient } from '../public-api/contract-client.ts';
import { LOCAL_BRAINS_PATH, LocalBrainDeleteInputSchema, LocalBrainsSchema } from './brains.ts';
import { localEndpointContract } from './contract.ts';

const brain = {
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  name: 'Notes',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Users/ada/Documents/Notes',
  availability: { kind: 'available' },
};

test.each(['full', 'except-outputs'] as const)(
  'keeps a future availability distinct from an unanswered check under %s validation',
  async (validation) => {
    const client = createContractClient(localEndpointContract, {
      origin: 'https://127.0.0.1:1234',
      connection: 'relay',
      validation,
      fetch: async () =>
        Response.json({
          items: [
            { ...brain, availability: { kind: 'unchecked' } },
            { ...brain, id: 'second', availability: { kind: 'archived' } },
          ],
          nextCursor: null,
        }),
    });
    const list = await client.brains.list({});
    expect(list.items.map((row) => row.availability)).toEqual([
      { kind: 'unchecked' },
      { kind: 'unknown', raw: { kind: 'archived' } },
    ]);
  },
);

test('a row from a background process older than descriptions reads with an empty description', () => {
  const { description: _description, ...older } = brain;
  expect(LocalBrainsSchema.parse({ items: [older], nextCursor: null })).toEqual({
    items: [brain],
    nextCursor: null,
  });
});

test('this computer’s brains read by id, read an older row that also sends brainId as the same brain, and refuse a brain named only by brainId', () => {
  expect(LocalBrainsSchema.parse({ items: [brain], nextCursor: null })).toEqual({
    items: [brain],
    nextCursor: null,
  });
  expect(
    LocalBrainsSchema.parse({ items: [{ ...brain, brainId: brain.id }], nextCursor: null }),
  ).toEqual({ items: [brain], nextCursor: null });
  const { id, ...unnamed } = brain;
  expect(
    LocalBrainsSchema.safeParse({ items: [{ ...unnamed, brainId: id }], nextCursor: null }).success,
  ).toBe(false);
});

test('the local delete client sends the Trash option in the query and never in a request body', async () => {
  const requests: { url: string; method: string | undefined; body: RequestInit['body'] }[] = [];
  const origin = 'https://127.0.0.1:1234';
  const client = createContractClient(localEndpointContract, {
    origin,
    connection: 'relay',
    validation: 'full',
    fetch: async (url, init) => {
      requests.push({ url: String(url), method: init.method, body: init.body });
      return Response.json({ brainId: brain.id, folder: null });
    },
  });
  const input = { params: { brainId: brain.id }, query: { moveFolderToTrash: true } };
  await client.brains.delete({ params: input.params });
  await client.brains.delete(input);
  expect(requests).toEqual([
    {
      method: 'DELETE',
      url: `${origin}${LOCAL_BRAINS_PATH}/${brain.id}`,
      body: undefined,
    },
    {
      method: 'DELETE',
      url: `${origin}${LOCAL_BRAINS_PATH}/${brain.id}?moveFolderToTrash=true`,
      body: undefined,
    },
  ]);
  expect(LocalBrainDeleteInputSchema.safeParse({ ...input, body: {} }).success).toBe(false);
});
