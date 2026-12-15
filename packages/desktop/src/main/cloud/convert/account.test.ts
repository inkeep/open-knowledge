import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { createConvertAccountApi, readConvertAccount } from './account.ts';

const workspace = (workspaceId: string, kind: string) => ({
  id: workspaceId,
  alias: workspaceId,
  name: workspaceId,
  kind,
  role: 'owner',
  capabilities: workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceReadOnly: false,
      permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
    }),
  ).capabilities,
});

test('a workspace of a kind this version does not know reaches the convert dialog with no kind', async () => {
  const api = createConvertAccountApi({
    apiOrigin: 'https://cloud.example',
    token: async () => 'synthetic',
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path === '/v1/me') return Response.json({ userId: 'u1', email: 'u1@example.com' });
      if (path === '/v1/workspaces')
        return Response.json({
          items: [workspace('lab', 'enterprise'), workspace('acme', 'team')],
          nextCursor: null,
        });
      return new Response(null, { status: 404 });
    },
  });
  const account = await readConvertAccount(api);
  expect(account.workspaces.map(({ workspaceId, kind }) => ({ workspaceId, kind }))).toEqual([
    { workspaceId: 'lab', kind: null },
    { workspaceId: 'acme', kind: 'team' },
  ]);
});

test('the convert dialog asks for its workspaces oldest first', async () => {
  const asked: string[] = [];
  const api = createConvertAccountApi({
    apiOrigin: 'https://cloud.example',
    token: async () => 'synthetic',
    fetch: async (url) => {
      const address = new URL(url);
      if (address.pathname === '/v1/me')
        return Response.json({ userId: 'u1', email: 'u1@example.com' });
      if (address.pathname === '/v1/workspaces') {
        asked.push(address.searchParams.get('sortOrder') ?? '(none)');
        return Response.json({ items: [workspace('acme', 'team')], nextCursor: null });
      }
      return new Response(null, { status: 404 });
    },
  });

  await readConvertAccount(api);

  expect(asked).toEqual(['asc']);
});
