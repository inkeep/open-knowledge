// FIXTURE: drives `lint-plugins/ok-rules/tests/no-raw-uuid-validator.uncached.test.mjs`.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rule.
//
// Fifteen positive cases (the rule MUST fire), each labelled `// P<n>:` on the line above it, and
// the negative cases beside them (it must NOT fire): the UUID minting call, a property read named
// uuid, method names that only start like one, hex patterns of other lengths (an asset version,
// a commit SHA, a trace ID), partial UUID-like patterns, a UUID value rather than a pattern, the
// id module's own schemas and predicates, and JSON Schema formats other than uuid.
declare const z: {
  uuid(): unknown;
  guid(): unknown;
  uuidv4(): unknown;
  uuidv6(): unknown;
  uuidv7(): unknown;
  string(): { uuid(): unknown; regex(pattern: RegExp): unknown; guidance(): unknown };
};
declare const row: { readonly uuid: string };
declare const schema: { guidance(): unknown; uuidish(): unknown };
declare const prefix: string;
declare const value: string;
declare const ResourceIdSchemas: { brain: unknown };
declare const RequestIdSchema: unknown;
declare function isResourceId(kind: string, value: string): boolean;

export function positives() {
  return [
    // P1: the plain Zod UUID schema.
    z.uuid(),
    // P2: the GUID schema, which accepts any 8-4-4-4-12 hex.
    z.guid(),
    // P3: the chained string form.
    z.string().uuid(),
    // P4: a versioned UUID schema.
    z.uuidv4(),
    // P5: another versioned UUID schema.
    z.uuidv6(),
    // P6: the time-ordered UUID schema.
    z.uuidv7(),
    // P7: a computed member call.
    z['uuid'](),
    // P8: a hand-written UUID regex.
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    // P9: the version-checked spelling Zod itself emits.
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    // P10: the grouped spelling.
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    // P11: a 36-character class with a hyphen.
    /^([0-9a-f-]{36})\.(\d+)$/,
    // P12: a pattern string handed to RegExp.
    new RegExp('^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    // P13: a pattern built in a template literal.
    new RegExp(`^${prefix}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`),
    // P14: a hand-written JSON Schema UUID format.
    { type: 'string', format: 'uuid' },
    // P15: the same format under a quoted key.
    { 'format': 'uuid' },
  ];
}

export function negatives() {
  return [
    crypto.randomUUID(),
    row.uuid,
    schema.guidance(),
    schema.uuidish(),
    z.string().guidance(),
    z.string().regex(/^[0-9a-f]{32}$/),
    /^[0-9a-f]{40}$/,
    /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/,
    /^\d{8}-\d{4}$/,
    /^[0-9a-f]{8}$/,
    /^[0-9a-f]{8}-[0-9a-f]{4}$/,
    '00000000-0000-0000-0000-000000000000',
    `${prefix}-0b5f2f7e-8c4a-4d3e-9f21-6a7b8c9d0e1f`,
    ResourceIdSchemas.brain,
    RequestIdSchema,
    isResourceId('brain', value),
    { type: 'string', format: 'uri' },
    { type: 'string', format: 'date-time' },
    { uuidFormat: 'uuid' },
    { format: value },
  ];
}
