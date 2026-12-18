import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import {
  closedResponseEnum,
  InvitationPageSchema,
  isPassthroughResponseEnum,
  OPEN_ENUM_KEY,
  publicApiContract,
  responseEnum,
} from '@inkeep/openknowledge-core/public-api';
import { type AnyContractRouter, type AnySchema, ProcedureContract } from '@orpc/contract';
import { expect, test } from 'vitest';
import * as z from 'zod';
import { closedResponseSchema } from './closed-response-schema.ts';

const TRUST = ['first-party', 'verified-domain', 'unverified'] as const;

function validated(schema: AnySchema, value: unknown) {
  const result = schema['~standard'].validate(value);
  if (result instanceof Promise) throw new Error('Expected a synchronous schema');
  return result;
}

function refusedPaths(schema: AnySchema, value: unknown) {
  return validated(schema, value).issues?.map(({ path }) => path);
}

test('the server twin refuses an unknown value with the issue a closed enum raises', () => {
  const closedEnum = z.object({ trust: z.enum(TRUST) });
  const twin = closedResponseSchema(z.object({ trust: responseEnum(TRUST) }));
  const closedIssues = validated(closedEnum, { trust: 'robot' }).issues;
  expect(closedIssues?.map(({ path }) => path)).toEqual([['trust']]);
  expect(validated(twin, { trust: 'robot' }).issues).toEqual(closedIssues);
  expect(validated(twin, { trust: 'unverified' })).toEqual({ value: { trust: 'unverified' } });
});

test('the server returns the whole invitation list when a stored status is unfamiliar', () => {
  const sent = {
    workspaceId: 'workspace',
    email: 'ada@example.test',
    invitedBy: { id: 'ada', name: 'Ada', email: 'ada@example.test', image: null },
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    expiresAt: '2026-10-15T00:00:00.000Z',
  };
  const workspace = { ...sent, kind: 'workspace', id: 'inv-1', role: 'member', brains: [] };
  const document = {
    ...sent,
    kind: 'document',
    id: 'inv-2',
    brainId: '00000000-0000-4000-8000-000000000002',
    documentId: '00000000-0000-4000-8000-000000000003',
    role: 'viewer',
  };
  const server = closedResponseSchema(InvitationPageSchema);
  for (const [pending, unfamiliar] of [
    [workspace, document],
    [document, workspace],
  ]) {
    const page = {
      items: [
        { ...pending, status: 'pending' },
        { ...unfamiliar, status: 'rescinded' },
      ],
      nextCursor: null,
    };
    expect(server.parse(page)).toEqual(page);
  }
});

test('building the server twin leaves the client schema open', () => {
  const open = z.object({ trust: responseEnum(TRUST) });
  closedResponseSchema(open);
  expect(open.parse({ trust: 'robot' })).toEqual({ trust: 'robot' });
});

test('the server twin reaches open enums inside wrappers, unions, records, pipes and lazy schemas', () => {
  const actor = z.object({
    kind: responseEnum(['person', 'agent'], { description: 'Who acted.' }).nullable().optional(),
    name: z.string(),
  });
  const page = z.object({
    items: z.array(z.union([actor, z.object({ hidden: z.literal(true) })])),
    byId: z.record(
      z.string(),
      z.lazy(() => actor),
    ),
    first: actor.transform((value) => value).pipe(actor),
  });
  const twin = closedResponseSchema(page);
  const valid = {
    items: [{ kind: 'agent', name: 'a' }, { hidden: true }],
    byId: { x: { kind: null, name: 'b' } },
    first: { name: 'c' },
  };
  expect(validated(twin, valid)).toEqual({ value: valid });
  expect(refusedPaths(twin, { ...valid, items: [{ kind: 'robot', name: 'a' }] })).toEqual([
    ['items', 0],
  ]);
  expect(refusedPaths(twin, { ...valid, byId: { x: { kind: 'robot', name: 'b' } } })).toEqual([
    ['byId', 'x', 'kind'],
  ]);
  expect(refusedPaths(twin, { ...valid, first: { kind: 'robot', name: 'c' } })).toEqual([
    ['first', 'kind'],
  ]);
});

test('a schema without an open enum is its own server twin', () => {
  const schema = z.object({ state: z.enum(['ok', 'full']), count: z.number() });
  expect(closedResponseSchema(schema)).toBe(schema);
});

test('the server twin leaves an enum that carries the closed marker as it is', () => {
  const schema = z.object({
    state: closedResponseEnum(['ok', 'full'], { description: 'Capacity state.' }),
    trust: responseEnum(TRUST),
  });
  const declared = z.toJSONSchema(schema).properties?.state;
  const twin = closedResponseSchema(schema);
  expect(z.toJSONSchema(twin as z.ZodType).properties?.state).toEqual(declared);
  expect(validated(twin, { state: 'full', trust: 'unverified' })).toEqual({
    value: { state: 'full', trust: 'unverified' },
  });
  expect(refusedPaths(twin, { state: 'unknown', trust: 'unverified' })).toEqual([['state']]);
  expect(refusedPaths(twin, { state: 'full', trust: 'robot' })).toEqual([['trust']]);
});

test('the server twin closes a recursive schema at every depth', () => {
  type Entry = { kind: string; children: Entry[] };
  const entry: z.ZodType<Entry> = z.lazy(() =>
    z.object({ kind: responseEnum(['file', 'folder']), children: z.array(entry) }),
  );
  const deep = {
    kind: 'folder',
    children: [{ kind: 'folder', children: [{ kind: 'link', children: [] }] }],
  };
  expect(refusedPaths(closedResponseSchema(entry), deep)).toEqual([
    ['children', 0, 'children', 0, 'kind'],
  ]);
  expect(entry.parse(deep)).toEqual(deep);
});

test('the server twin closes a recursive schema that a client parsed first', () => {
  type Entry = { kind: string; children: Entry[] };
  const entry: z.ZodType<Entry> = z.lazy(() =>
    z.object({ kind: responseEnum(['file', 'folder']), children: z.array(entry) }),
  );
  const deep = {
    kind: 'folder',
    children: [{ kind: 'folder', children: [{ kind: 'link', children: [] }] }],
  };
  expect(entry.parse(deep)).toEqual(deep);
  expect(refusedPaths(closedResponseSchema(entry), deep)).toEqual([
    ['children', 0, 'children', 0, 'kind'],
  ]);
  expect(entry.parse(deep)).toEqual(deep);
});

test('the server twin closes a schema that recurses through a getter', () => {
  const entry = z.object({
    kind: responseEnum(['file', 'folder']),
    get children() {
      return z.array(entry);
    },
  });
  const deep = {
    kind: 'folder',
    children: [{ kind: 'folder', children: [{ kind: 'link', children: [] }] }],
  };
  expect(refusedPaths(closedResponseSchema(entry), deep)).toEqual([
    ['children', 0, 'children', 0, 'kind'],
  ]);
  expect(entry.parse(deep)).toEqual(deep);
});

test('the server twin keeps the shape an extended object builds lazily', () => {
  const base = z.object({ kind: responseEnum(['file', 'folder']) }).strict();
  const extended = base.extend({ size: z.number() });
  const twin = closedResponseSchema(extended);
  expect(validated(twin, { kind: 'file', size: 1 })).toEqual({ value: { kind: 'file', size: 1 } });
  expect(refusedPaths(twin, { kind: 'link', size: 1 })).toEqual([['kind']]);
  expect(refusedPaths(twin, { kind: 'file', size: 1, extra: true })).toEqual([[]]);
});

function outputSchemas(router: AnyContractRouter): AnySchema[] {
  return router instanceof ProcedureContract
    ? [...(router['~orpc'].outputSchemas ?? [])]
    : Object.values(router).flatMap(outputSchemas);
}

function openEnumCount(schemas: readonly AnySchema[]): number {
  return (
    schemas
      .map((schema) =>
        JSON.stringify(
          z.toJSONSchema(schema as z.ZodType, { io: 'output', unrepresentable: 'any' }),
        ),
      )
      .join('')
      .split('"x-extensible-enum"').length - 1
  );
}

test('the public contract publishes open enums the server twin must close', () => {
  expect(openEnumCount(outputSchemas(publicApiContract))).toBeGreaterThan(0);
});

test.each([
  ['public', publicApiContract],
  ['local', localApiContract],
] as const)('no open enum in the %s contract survives in its server twins', (_, contract) => {
  expect(openEnumCount(outputSchemas(contract).map(closedResponseSchema))).toBe(0);
});

function enforcedShape(schema: AnySchema) {
  return z.toJSONSchema(schema as z.ZodType, {
    io: 'output',
    unrepresentable: 'any',
    metadata: z.registry(),
  });
}

function publishedShape(schema: AnySchema) {
  return z.toJSONSchema(schema as z.ZodType, {
    io: 'output',
    unrepresentable: 'any',
    metadata: z.registry(),
    override: ({ zodSchema, jsonSchema }) => {
      const published = z.globalRegistry.get(zodSchema as z.ZodType)?.[OPEN_ENUM_KEY];
      if (Array.isArray(published) && !isPassthroughResponseEnum(zodSchema))
        jsonSchema.enum = published;
    },
  });
}

test.each([
  ['public', publicApiContract],
  ['local', localApiContract],
] as const)(
  'every server twin in the %s contract enforces the published value lists except passthrough enums',
  (_, contract) => {
    const schemas = outputSchemas(contract);
    expect(schemas.map((schema) => enforcedShape(closedResponseSchema(schema)))).toEqual(
      schemas.map(publishedShape),
    );
  },
);
