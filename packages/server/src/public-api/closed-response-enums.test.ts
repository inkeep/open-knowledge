import { responseEnum } from '@inkeep/openknowledge-core/public-api';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { implement, ValidationError } from '@orpc/server';
import { expect, test } from 'vitest';
import * as z from 'zod';
import { createPublicApiPolicyHandler, type PublicApiFailure } from './handler.ts';

const TRUST = ['first-party', 'verified-domain', 'unverified'] as const;
type Trust = (typeof TRUST)[number];

const contract = {
  open: oc
    .meta(openapi({ method: 'POST', path: '/v1/open' }))
    .input(z.object({ trust: z.string() }))
    .output(z.object({ trust: responseEnum(TRUST) })),
  closed: oc
    .meta(openapi({ method: 'POST', path: '/v1/closed' }))
    .input(z.object({ trust: z.string() }))
    .output(z.object({ trust: z.enum(TRUST) })),
  held: oc
    .meta(openapi({ method: 'POST', path: '/v1/held' }))
    .input(z.object({ trust: z.string() }))
    .output(z.object({ trust: responseEnum(TRUST) })),
};

const heldRequest = {
  entered: Promise.withResolvers<void>(),
  released: Promise.withResolvers<void>(),
};

const api = implement(contract);
const failures: PublicApiFailure<object>[] = [];
const handler = createPublicApiPolicyHandler(
  api.router({
    open: api.open.handler(({ input }) => ({ trust: input.trust as Trust })),
    closed: api.closed.handler(({ input }) => ({ trust: input.trust as Trust })),
    held: api.held.handler(async ({ input }) => {
      heldRequest.entered.resolve();
      await heldRequest.released.promise;
      return { trust: input.trust as Trust };
    }),
  }),
  { onFailure: (failure) => void failures.push(failure) },
);

async function answer(path: '/v1/open' | '/v1/closed' | '/v1/held', trust: string) {
  const response = await handler.handle(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust }),
    }),
    {},
  );
  if (response === undefined) throw new Error(`${path} did not match a procedure`);
  const body = await response.json();
  return {
    status: response.status,
    body: JSON.parse(JSON.stringify(body).replace(/urn:uuid:[0-9a-f-]+/, 'urn:uuid:<instance>')),
  };
}

function outputIssues(failure: PublicApiFailure<object> | undefined) {
  const cause = failure?.cause;
  const validation = cause instanceof Error ? cause.cause : undefined;
  return validation instanceof ValidationError
    ? validation.issues.map(({ path, message }) => ({ path, message }))
    : undefined;
}

const INTERNAL_ERROR = {
  status: 500,
  body: {
    defined: false,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal Server Error',
    data: {
      type: 'urn:openknowledge:error:internal',
      instance: 'urn:uuid:<instance>',
    },
  },
};

test('a handler that returns a value outside an open enum is refused as a closed enum refuses it', async () => {
  failures.length = 0;
  expect(await answer('/v1/closed', 'robot')).toEqual(INTERNAL_ERROR);
  expect(await answer('/v1/open', 'robot')).toEqual(INTERNAL_ERROR);
  const [closed, open] = failures;
  expect([closed?.procedure, closed?.code, open?.procedure, open?.code]).toEqual([
    'closed',
    'INTERNAL_SERVER_ERROR',
    'open',
    'INTERNAL_SERVER_ERROR',
  ]);
  expect(outputIssues(closed)?.map(({ path }) => path)).toEqual([['trust']]);
  expect(outputIssues(open)).toEqual(outputIssues(closed));
});

test('a handler that returns a known value of an open enum answers it', async () => {
  expect(await answer('/v1/open', 'verified-domain')).toEqual({
    status: 200,
    body: { trust: 'verified-domain' },
  });
});

test('a fully validating client in the same process reads a value outside an open enum while the server holds a request open', async () => {
  const client = createContractClient(contract, {
    connection: { connectionType: 'cli' },
    origin: 'http://127.0.0.1',
    validation: 'full',
    fetch: async () =>
      new Response(JSON.stringify({ trust: 'hardware-key' }), {
        headers: { 'content-type': 'application/json' },
      }),
  });
  const serving = answer('/v1/held', 'robot');
  await heldRequest.entered.promise;
  const read = await client
    .open({ trust: 'ignored' })
    .finally(() => heldRequest.released.resolve());
  const served = await serving;
  expect({ read, served: served.status }).toEqual({ read: { trust: 'hardware-key' }, served: 500 });
});
