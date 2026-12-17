import { isDeepStrictEqual } from 'node:util';
import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import { BRAIN_PUBLIC_API_ROUTES } from './brain-routes.ts';
import { publicApiContract } from './contract.ts';
import { listPublicApiProcedures } from './procedures.ts';

type JsonSchema = {
  readonly type?: string;
  readonly properties?: Record<string, JsonSchema>;
  readonly required?: readonly string[];
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
};

const PROCEDURES = new Map(
  listPublicApiProcedures(publicApiContract).map((procedure) => [
    procedure.route.operationId,
    procedure,
  ]),
);

function outputMembers(operationId: string): readonly JsonSchema[] {
  const output = PROCEDURES.get(operationId)?.output;
  if (output === undefined) throw new Error(`${operationId} declares no output`);
  const schema = z.toJSONSchema(output, {
    io: 'output',
    unrepresentable: 'any',
    metadata: z.registry<{ id?: string }>(),
  }) as JsonSchema;
  const flatten = (node: JsonSchema): JsonSchema[] => {
    const members = node.anyOf ?? node.oneOf;
    return members === undefined ? [node] : members.flatMap(flatten);
  };
  const members = flatten(schema);
  if (PROCEDURES.get(operationId)?.route.outputStructure !== 'detailed') return members;
  return members.flatMap((member) => {
    expect(member.properties?.warnings).toBeUndefined();
    const body = member.properties?.body;
    if (!body) throw new Error(`${operationId} declares no response body`);
    return flatten(body);
  });
}

function declaresOptionalWarnings(member: JsonSchema): boolean {
  return (
    member.properties?.warnings !== undefined && member.required?.includes('warnings') !== true
  );
}

const brainWrites = BRAIN_PUBLIC_API_ROUTES.filter((route) => route.effect !== 'read');

describe('the warnings field that carries capacity codes on brain writes', () => {
  test('there are brain-served writes to cover', () => {
    expect(brainWrites.length).toBeGreaterThan(50);
  });

  test.each(brainWrites.map((route) => route.operationId))(
    'every brain-served write operation output declares an optional warnings list: %s',
    (operationId) => {
      const undeclared = outputMembers(operationId).filter(
        (member) => !declaresOptionalWarnings(member),
      );
      expect(undeclared).toStrictEqual([]);
    },
  );

  test('a brain read and a management write do not declare it', () => {
    for (const operationId of ['brains_usage_get', 'brains_settings_get', 'brains_update'])
      expect(outputMembers(operationId).some(declaresOptionalWarnings)).toBe(false);
  });

  test('a STORAGE_FULL refusal keeps its capacity figures after validation', () => {
    const refusal = {
      capacity: {
        state: 'full',
        usedBytes: 9_600_000_000,
        stopBytes: 9_500_000_000,
        resumeBelowBytes: 9_200_000_000,
        message:
          'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.',
      },
    };
    const storageRefusals = [...PROCEDURES.values()].filter(
      ({ path, procedure, route }) =>
        brainWrites.some((write) => write.operationId === route.operationId) &&
        path[1] !== 'uploads' &&
        Object.hasOwn(procedure['~orpc'].errorMap, 'STORAGE_FULL'),
    );
    expect(storageRefusals.length).toBeGreaterThan(30);
    const dropped = storageRefusals.flatMap(({ procedure, route }) => {
      const data = procedure['~orpc'].errorMap.STORAGE_FULL?.data;
      const parsed =
        data instanceof z.ZodType
          ? data.safeParse({ ...refusal, rewrittenDocs: [], removedDocs: [] })
          : undefined;
      const body =
        parsed?.success === true ? z.record(z.string(), z.unknown()).parse(parsed.data) : {};
      const kept = Object.entries(refusal).every(([key, value]) =>
        isDeepStrictEqual(body[key], value),
      );
      return kept ? [] : [route.operationId];
    });
    expect(dropped).toStrictEqual([]);
  });

  test('the capacity warning a write carries passes the declared output', () => {
    const output = PROCEDURES.get('brains_trash_empty')?.output;
    const emptied = { removed: 1, failed: 0 };
    const warnings = [
      {
        code: 'capacity_near_full',
        detail:
          'This brain is 90% full. Ask the user to free space by deleting pages and emptying the trash in the app, or move new work to another brain. It uses 8600000000 bytes; writes stop at 9500000000 bytes, and this warning clears once it uses less than 8200000000 bytes.',
      },
    ];
    expect(output?.parse(emptied)).toStrictEqual(emptied);
    expect(output?.safeParse({ ...emptied, warnings: [] }).success).toBe(false);
    const parsed = output?.safeParse({ ...emptied, warnings });
    expect(parsed?.success === true ? parsed.data : parsed?.error.issues).toStrictEqual({
      ...emptied,
      warnings,
    });
  });
});
