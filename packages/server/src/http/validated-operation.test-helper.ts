import { Hono } from 'hono';
import { z } from 'zod';
import type { RouteConfig } from '../api-contract.ts';
import { apiValidationResponses } from './fetch-request.ts';
import { createValidatedOperation } from './validated-operation.ts';

const request = {
  params: z.object({ id: z.coerce.number().int().positive() }),
  query: z.object({ multiplier: z.coerce.number().positive().default(1) }),
  headers: z.object({ 'x-client': z.literal('pipeline-test') }),
  body: {
    required: true,
    content: {
      'application/json': {
        schema: z
          .object({ name: z.string().min(1), count: z.number().int().positive() })
          .meta({ id: 'FixtureInput' }),
      },
    },
  },
} as const;

export const pipelineFixtureOperation = {
  method: 'post',
  path: '/items/{id}',
  request,
  responses: {
    201: {
      description: 'Validated fixture result.',
      content: {
        'application/json': {
          schema: z
            .object({ id: z.number(), count: z.number(), label: z.string() })
            .meta({ id: 'FixtureOutput' }),
        },
      },
    },
    ...apiValidationResponses(request),
  },
} as const satisfies RouteConfig;

export function createPipelineFixture() {
  const app = new Hono();
  const handle = createValidatedOperation({
    operation: 'fixture',
    contract: pipelineFixtureOperation,
    successStatus: 201,
    headers: { 'cache-control': 'no-store' },
    bodyLimits: { maxBytes: 128, timeoutMs: 1000 },
    provide(input, raw) {
      if (raw.headers.get('x-failure') === 'provider') throw new Error('private provider failure');
      if (raw.headers.get('x-failure') === 'output')
        return { unexpected: 'private output failure' };
      return {
        id: input.params.id,
        count: input.body.count * input.query.multiplier,
        label: input.body.name,
      };
    },
  });
  app.post('/items/:id', (c) => handle(c.req.raw, c.req.param()));
  return app;
}
