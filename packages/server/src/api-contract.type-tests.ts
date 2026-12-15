import { z } from 'zod';
import type { RouteConfig } from './api-contract.ts';

const responses = { 200: { description: 'The result.' } };

export const objectParameterGroups = {
  method: 'get',
  path: '/items/{id}',
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({ limit: z.coerce.number() }).loose(),
    headers: z.strictObject({ 'x-client': z.literal('fixture') }),
  },
  responses,
} satisfies RouteConfig;

export const scalarQuery = {
  method: 'get',
  path: '/items',
  // @ts-expect-error a query parameter group is an object schema
  request: { query: z.string() },
  responses,
} satisfies RouteConfig;
