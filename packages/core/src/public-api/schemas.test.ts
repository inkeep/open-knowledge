import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import { DocumentHeadingsSchema, PAGINATION_EXCEPTIONS } from './brain-content-schemas.ts';
import { publicApiContract } from './contract.ts';
import { listPublicApiProcedures, type PublicApiProcedure } from './procedures.ts';
import {
  AliasSchema,
  deprecatedEpochMillisSchema,
  EmailDomainSchema,
  InvitationCreationInputShape,
  isEmailDomain,
  MeSchema,
  PAGE_CURSOR_MAX_LENGTH,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  timestampSchema,
} from './schemas.ts';

describe('DocumentHeadingsSchema', () => {
  const headings = (level: number) => ({
    document: {
      kind: 'document',
      id: 'b7e2c4a9-1f3d-4a86-8c5e-9d0f2a6b3e71',
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
      path: 'foo.md',
      title: 'Foo',
      documentType: 'markdown',
      size: 7,
      version: 'e1.1',
      executable: false,
      createdAt: '2026-10-07T00:00:00.000Z',
      updatedAt: '2026-10-07T00:00:00.000Z',
    },
    items: [{ level, text: 'Title', slug: 'title' }],
    nextCursor: null,
  });

  test('parses headings at levels 1 through 6', () => {
    for (const level of [1, 6])
      expect(DocumentHeadingsSchema.safeParse(headings(level)).success).toBe(true);
  });

  test('rejects levels outside 1 through 6', () => {
    for (const level of [0, 7])
      expect(DocumentHeadingsSchema.safeParse(headings(level)).success).toBe(false);
  });

  test('rejects a document without its ID, a partial document and an unknown field', () => {
    const { document } = headings(1);
    expect(
      DocumentHeadingsSchema.safeParse({
        ...headings(1),
        document: { ...document, id: undefined },
      }).success,
    ).toBe(false);
    expect(
      DocumentHeadingsSchema.safeParse({
        ...headings(1),
        document: { id: document.id, path: document.path, title: document.title },
      }).success,
    ).toBe(false);
    expect(DocumentHeadingsSchema.safeParse({ ...headings(1), extra: true }).success).toBe(false);
  });
});

describe('invitation creation input', () => {
  const input = z.strictObject(InvitationCreationInputShape);

  test('an omitted brain selection is the empty selection', () => {
    expect(input.parse({ email: 'Ada@Example.com' })).toEqual({
      email: 'ada@example.com',
      workspaceRole: 'member',
      brains: [],
    });
  });

  test('an explicit empty selection is still accepted', () => {
    expect(input.parse({ email: 'ada@example.com', brains: [] }).brains).toEqual([]);
  });
});

type JsonNode = Record<string, unknown>;

function inputFields(procedure: PublicApiProcedure): Record<string, z.ZodType> {
  const shape: Record<string, unknown> = procedure.input?.shape ?? {};
  const fields = { ...shape } as Record<string, z.ZodType>;
  for (const part of ['params', 'query', 'body']) {
    const nested = shape[part];
    if (nested instanceof z.ZodObject) Object.assign(fields, nested.shape);
  }
  return fields;
}

function inputJson(schema: z.ZodType | undefined): JsonNode {
  return schema === undefined ? {} : (z.toJSONSchema(schema, { io: 'input' }) as JsonNode);
}

describe('pagination policy', () => {
  const paginated = listPublicApiProcedures(publicApiContract).filter(
    ({ meta }) => meta.pagination !== undefined,
  );

  test('every paginated operation pages `items` with `cursor` and `nextCursor`', () => {
    for (const { route, meta } of paginated)
      expect(meta.pagination, route.operationId).toEqual({
        cursor: 'cursor',
        items: 'items',
        next: 'nextCursor',
      });
  });

  test('limits and cursors follow the policy unless an exception names the operation', () => {
    for (const procedure of paginated) {
      const exception = PAGINATION_EXCEPTIONS[procedure.route.operationId];
      const fields = inputFields(procedure);
      const limit = inputJson(fields.limit);
      const cursor = inputJson(fields.cursor);
      expect(
        { max: limit.maximum, default: limit.default, cursor: cursor.maxLength },
        procedure.route.operationId,
      ).toEqual({
        max: exception?.limitMax ?? PAGE_LIMIT_MAX,
        default: exception?.limitDefault ?? PAGE_LIMIT_DEFAULT,
        cursor: exception?.cursorMaxLength ?? PAGE_CURSOR_MAX_LENGTH,
      });
    }
  });

  test('limits reject booleans, null and arrays even when they convert to integers', () => {
    for (const procedure of listPublicApiProcedures(publicApiContract)) {
      const limit = inputFields(procedure).limit;
      if (!limit) continue;
      expect(limit.parse(3), procedure.route.operationId).toBe(3);
      for (const value of [true, false, null, [], [3]])
        expect(limit.safeParse(value).success, procedure.route.operationId).toBe(false);
    }
  });

  test('every pagination exception names a paginated operation', () => {
    const ids = new Set(paginated.map(({ route }) => route.operationId));
    expect(Object.keys(PAGINATION_EXCEPTIONS).filter((id) => !ids.has(id))).toEqual([]);
  });
});

function epochTimestampFields(node: unknown, path: string, found: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) epochTimestampFields(item, path, found);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const record = node as JsonNode;
  const properties = (record.properties ?? {}) as Record<string, JsonNode>;
  for (const [name, field] of Object.entries(properties)) {
    const variants = Array.isArray(field.anyOf) ? (field.anyOf as JsonNode[]) : [field];
    const numeric = variants.some(
      (variant) => variant.type === 'integer' || variant.type === 'number',
    );
    const timestampName = name === 'ts' || name.endsWith('At') || name.endsWith('Ts');
    if (!numeric || !timestampName) continue;
    const iso = properties[`${name}Iso`];
    if (field.deprecated !== true || iso?.type !== 'string' || iso.format !== 'date-time')
      found.push(`${path}.${name}`);
  }
  for (const value of Object.values(record)) epochTimestampFields(value, path, found);
}

describe('timestamp policy', () => {
  test('every numeric response field named `ts`, `*At` or `*Ts`, at any depth, is deprecated beside an ISO `<name>Iso` field', () => {
    const found: string[] = [];
    for (const { route, output } of listPublicApiProcedures(publicApiContract))
      if (output !== undefined)
        epochTimestampFields(
          z.toJSONSchema(output, { io: 'output', unrepresentable: 'any' }),
          route.operationId,
          found,
        );
    expect([...new Set(found)]).toEqual([]);
  });

  test('the shared schemas give ISO strings and deprecate epoch milliseconds', () => {
    expect(z.toJSONSchema(timestampSchema('When it happened.'))).toMatchObject({
      type: 'string',
      format: 'date-time',
      description: 'When it happened. An ISO 8601 UTC timestamp.',
    });
    expect(
      z.toJSONSchema(deprecatedEpochMillisSchema('When it happened.', 'happenedAtIso')),
    ).toMatchObject({ type: 'integer', deprecated: true });
  });
});

function sunsetRequiredFields(node: unknown, path: string, found: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) sunsetRequiredFields(item, path, found);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const record = node as JsonNode;
  const properties = (record.properties ?? {}) as Record<string, JsonNode>;
  const required = Array.isArray(record.required) ? record.required : [];
  for (const name of required)
    if (properties[name as string]?.['x-sunset'] !== undefined) found.push(`${path}.${name}`);
  for (const value of Object.values(record)) sunsetRequiredFields(value, path, found);
}

describe('deprecation policy', () => {
  test('no field that every success response returns carries a sunset date, because a release can never remove it', () => {
    const found: string[] = [];
    for (const { route, output } of listPublicApiProcedures(publicApiContract))
      if (output !== undefined)
        sunsetRequiredFields(
          z.toJSONSchema(output, { io: 'output', unrepresentable: 'any' }),
          route.operationId,
          found,
        );
    expect([...new Set(found)]).toEqual([]);
  });
});

describe('EmailDomainSchema', () => {
  test.each(['acme.com', 'eng.acme.co.uk', `${'a'.repeat(63)}.com`, 'a-1.b2.io'])(
    'accepts valid lowercase domain %s',
    (domain) => {
      expect(isEmailDomain(domain)).toBe(true);
      expect(EmailDomainSchema.safeParse(domain).success).toBe(true);
    },
  );

  test.each([
    'ACME.COM',
    'localhost',
    '-acme.com',
    'acme-.com',
    'acme..com',
    'not a domain',
    `${'a'.repeat(64)}.com`,
    '🚀'.repeat(127),
  ])('rejects invalid domain %s with a single readable hostname format issue', (domain) => {
    expect(isEmailDomain(domain)).toBe(false);
    const parsed = EmailDomainSchema.safeParse(domain);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues).toHaveLength(1);
    expect(parsed.error.issues[0]).toMatchObject({
      code: 'invalid_format',
      format: 'hostname',
      message: 'Invalid domain name: expected a lowercase email domain such as acme.com',
    });
    expect(parsed.error.issues[0]).not.toHaveProperty('pattern');
  });

  test('rejects overlong and too-short domains with a single length issue', () => {
    for (const invalid of ['ab', `${'a.'.repeat(127)}com`]) {
      expect(isEmailDomain(invalid)).toBe(false);
      const parsed = EmailDomainSchema.safeParse(invalid);
      expect(parsed.success).toBe(false);
      if (parsed.success) continue;
      expect(parsed.error.issues).toHaveLength(1);
      expect(parsed.error.issues[0]?.code).not.toBe('invalid_format');
    }
  });

  test('publishes format hostname and examples without a raw regex pattern', () => {
    const schema = z.toJSONSchema(EmailDomainSchema, { io: 'input' }) as {
      $ref?: string;
      $defs?: Record<string, Record<string, unknown>>;
    };
    expect(schema.$ref).toBe('#/$defs/EmailDomain');
    expect(schema.$defs?.EmailDomain).toMatchObject({
      type: 'string',
      format: 'hostname',
      minLength: 3,
      maxLength: 253,
      examples: ['acme.com', 'eng.acme.co.uk'],
    });
    expect(schema.$defs?.EmailDomain).not.toHaveProperty('pattern');
  });
});

describe('AliasSchema validation output', () => {
  test('rejects invalid aliases with a single readable message and publishes no raw regex pattern', () => {
    for (const invalid of ['Not_An_Alias', 'team--docs', '-acme', 'acme-', '🚀'.repeat(32)]) {
      const parsed = AliasSchema.safeParse(invalid);
      expect(parsed.success, invalid).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toHaveLength(1);
        expect(parsed.error.issues[0]?.message).toBe(
          'Invalid alias: expected lowercase letters and digits separated by single hyphens, such as acme or product-handbook',
        );
      }
    }
    const overlong = AliasSchema.safeParse('a'.repeat(64));
    expect(overlong.success).toBe(false);
    if (!overlong.success) {
      expect(overlong.error.issues).toHaveLength(1);
      expect(overlong.error.issues[0]?.code).toBe('too_big');
    }
    const schema = z.toJSONSchema(AliasSchema, { io: 'input' });
    expect(schema).toMatchObject({
      type: 'string',
      maxLength: 63,
      examples: ['acme', 'product-handbook'],
    });
    expect(schema).not.toHaveProperty('pattern');
  });
});

describe('MeSchema email acceptance', () => {
  test.each([
    'jordan@acme.com',
    'a!b@example.com',
    'a&b@example.com',
    "o'@example.com",
    'alice@example.xn--p1ai',
  ])('accepts valid stored email %s', (email) => {
    expect(MeSchema.shape.email.safeParse(email).success).toBe(true);
  });

  test.each(['', 'not-an-email', 'a b@example.com'])('rejects non-email %s', (email) => {
    expect(MeSchema.shape.email.safeParse(email).success).toBe(false);
  });
});
