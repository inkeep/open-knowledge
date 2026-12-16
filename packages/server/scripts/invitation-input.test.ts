import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { openapi } from '@orpc/openapi';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { os } from '@orpc/server';
import { expect, test } from 'vitest';

test('workspace invitation creation refuses unknown and mixed-in fields before admission', async () => {
  const brain = { brainId: '00000000-0000-4000-8000-000000000001', role: 'viewer' };
  let admitted = 0;
  const endpoint = os
    .meta(openapi({ method: 'POST', path: '/v1/workspaces/{workspaceId}/invitations' }))
    .input(publicApiContract.workspaces.invitations.create['~orpc'].inputSchemas[0])
    .handler(() => {
      admitted++;
      return { accepted: true };
    });
  const handler = new OpenAPIHandler({ create: endpoint });
  const request = (body: unknown) =>
    handler.handle(
      new Request('https://example.test/v1/workspaces/workspace/invitations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { context: {} },
    );
  for (const valid of [{}, { role: 'admin', brains: [brain] }]) {
    const accepted = await request({ kind: 'workspace', email: 'ada@example.com', ...valid });
    expect(accepted.matched).toBe(true);
    expect(accepted.response?.status).toBe(200);
  }
  expect(admitted).toBe(2);
  for (const body of [
    { email: 'ada@example.com' },
    { kind: 'workspace', email: 'ada@example.com', unexpected: true },
    { kind: 'workspace', email: 'ada@example.com', documentId: brain.brainId },
    { kind: 'workspace', email: 'ada@example.com', role: 'viewer' },
    { kind: 'workspace', email: 'ada@example.com', workspaceRole: 'admin' },
    { kind: 'workspace', email: 'ada@example.com', brains: [brain, brain] },
  ]) {
    const refused = await request(body);
    expect(refused.matched).toBe(true);
    expect(refused.response?.status).toBe(400);
  }
  expect(admitted).toBe(2);
});
