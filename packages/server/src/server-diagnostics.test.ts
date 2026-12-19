import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { INSTANCE_SECRET_HEADER } from '@inkeep/openknowledge-core/local-api';
import { expect, test } from 'vitest';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';
import { createServerDiagnosticsEndpoint } from './server-diagnostics.ts';

test('diagnostics rejects undeclared fields without changing recording', async ({
  onTestFinished,
  signal,
}) => {
  const secret = randomUUID();
  let recording = false;
  const server = createServer(
    createServerDiagnosticsEndpoint(secret, (value) => {
      recording = value;
    }),
  );
  const { baseUrl } = await listenOnLoopback(server);
  onTestFinished(() => server[Symbol.asyncDispose]());
  const update = (body: object) =>
    fetch(`${baseUrl}/v1/local/server/diagnostics`, {
      method: 'PUT',
      headers: {
        [INSTANCE_SECRET_HEADER]: secret,
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });

  const rejected = await update({ record: true, extra: true });
  expect.soft(recording).toBe(false);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: [{ path: [], message: expect.stringContaining('extra') }] },
  });
  const accepted = await update({ record: true });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ record: true });
  expect(recording).toBe(true);
});
