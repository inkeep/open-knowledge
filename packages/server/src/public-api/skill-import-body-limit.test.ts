import { SKILL_INLINE_IMPORT_MAX_BODY_BYTES } from '@inkeep/openknowledge-core';
import { openapi } from '@orpc/openapi';
import { os } from '@orpc/server';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { createPublicApiPolicyHandler } from './handler.ts';

const route = (path: string) =>
  os
    .meta(openapi({ method: 'POST', path }))
    .input(z.object({ pad: z.string() }))
    .handler(({ input }) => ({ length: input.pad.length }));

test('only the brain skill import route admits a bounded companion envelope above the ordinary limit', async () => {
  const handler = createPublicApiPolicyHandler({
    import: route('/v1/brains/test/skills/import'),
    ordinary: route('/v1/brains/test/documents'),
    alias: route('/v1/workspaces/team/brains/test/skills/import'),
  });
  const body = JSON.stringify({ pad: 'x'.repeat(1024 * 1024) });
  const send = (path: string, contentLength?: number) =>
    handler.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(contentLength === undefined ? {} : { 'content-length': String(contentLength) }),
        },
        body,
      }),
      {},
    );
  expect((await send('/v1/brains/test/skills/import'))?.status).toBe(200);
  expect((await send('/v1/workspaces/team/brains/test/skills/import'))?.status).toBe(200);
  expect((await send('/v1/brains/test/documents'))?.status).toBe(413);
  expect(
    (await send('/v1/brains/test/skills/import', SKILL_INLINE_IMPORT_MAX_BODY_BYTES + 1))?.status,
  ).toBe(413);
});
