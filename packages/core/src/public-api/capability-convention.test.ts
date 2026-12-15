import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { inlineSharedComponents } from '../openapi-components.ts';
import backlogFile from './capability-convention.allowlist.json' with { type: 'json' };
import { PUBLISHED_DOCUMENTS } from './capability-convention.reads.ts';
import {
  CAPABILITY_RULES,
  type CapabilityReport,
  type CapabilityViolation,
  capabilityConventionReport,
  describeCapabilityViolation,
} from './capability-convention.ts';
import { type Backlog, backlogDifferences } from './convention-backlog.ts';
import { documentOperations } from './openapi-document-builders.ts';

const BACKLOG_FILE = 'packages/core/src/public-api/capability-convention.allowlist.json';

const backlog: Backlog = backlogFile;

const flag = { type: 'boolean', description: 'Whether you can do it now.' };
const allowed = { type: 'boolean' };
const reasons = { type: 'array', items: { type: 'string', minLength: 1 } };
const ENTRY_REQUIRED = ['allowed', 'reasons'];

function entryOf(
  properties: Readonly<Record<string, unknown>> = {},
  required: readonly string[] = ENTRY_REQUIRED,
): Readonly<Record<string, unknown>> {
  return { type: 'object', properties: { allowed, reasons, ...properties }, required };
}

function listOf(items: unknown): Readonly<Record<string, unknown>> {
  return {
    type: 'object',
    properties: { edit: items },
    required: ['edit'],
    additionalProperties: true,
  };
}

const thingComponents = {
  ThingCapability: entryOf(),
  ThingCapabilities: listOf({ $ref: '#/components/schemas/ThingCapability' }),
  Thing: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      role: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      capabilities: {
        description: 'What you can do with the thing now.',
        $ref: '#/components/schemas/ThingCapabilities',
      },
    },
    required: ['name', 'role', 'capabilities'],
  },
};

function report(
  schema: unknown,
  schemas: Readonly<Record<string, unknown>> = {},
  operationId = 'things_get',
): CapabilityReport {
  return capabilityConventionReport({
    name: 'test',
    operations: [
      { operationId, responses: { '200': { content: { 'application/json': { schema } } } } },
    ],
    schemas,
  });
}

function found(schema: unknown, schemas: Readonly<Record<string, unknown>> = {}): string[] {
  return report(schema, schemas).violations.map(({ location, rule }) => `${location}: ${rule}`);
}

function withCapabilities(
  capabilities: unknown,
  required: readonly string[] = ['capabilities'],
  properties: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    type: 'object',
    properties: { name: { type: 'string' }, ...properties, capabilities },
    required,
  };
}

function withEntry(entry: unknown): Readonly<Record<string, unknown>> {
  return withCapabilities(listOf(entry));
}

describe('capability convention rules', () => {
  it('accept a capability list declared the way the brain read declares it', () => {
    const result = report({ $ref: '#/components/schemas/Thing' }, thingComponents);
    expect(result.violations).toEqual([]);
    expect(result.capabilityObjects).toEqual(['test ThingCapabilities']);
  });

  it('accept a list declared inline, and recognize it where it is declared', () => {
    const inline = report(withEntry(entryOf()));
    expect(inline.violations).toEqual([]);
    expect(inline.capabilityObjects).toEqual(['test things_get 200.capabilities']);
  });

  it('report capabilities declared optional, and accept the same object with capabilities required', () => {
    const optional = withCapabilities(listOf(entryOf()), ['name']);
    expect(report(optional).violations).toEqual([
      {
        location: 'test things_get 200.capabilities',
        rule: 'capability-optional',
        expected: 'capabilities required wherever an object declares it, found it optional',
        operations: ['things_get'],
      },
    ]);
    expect(found(withCapabilities(listOf(entryOf()), ['name', 'capabilities']))).toEqual([]);
  });

  it('report a role declared optional beside capabilities, and accept a required nullable role or an optional role with no capabilities beside it', () => {
    const role = { anyOf: [{ type: 'string' }, { type: 'null' }] };
    expect(
      report(withCapabilities(listOf(entryOf()), ['capabilities'], { role })).violations,
    ).toEqual([
      {
        location: 'test things_get 200.role',
        rule: 'role-optional',
        expected:
          'role required, nullable if need be, wherever it is declared beside capabilities, found it optional',
        operations: ['things_get'],
      },
    ]);
    expect(found(withCapabilities(listOf(entryOf()), ['capabilities', 'role'], { role }))).toEqual(
      [],
    );
    expect(
      found({ type: 'object', properties: { name: { type: 'string' }, role }, required: ['name'] }),
    ).toEqual([]);
  });

  it('requires an object keyed by required actions and permits unknown keys', () => {
    expect(found(withCapabilities({ type: 'array', items: entryOf() }))).toEqual([
      'test things_get 200.capabilities: capability-object-shape',
    ]);
    expect(found(withCapabilities({ ...listOf(entryOf()), additionalProperties: false }))).toEqual([
      'test things_get 200.capabilities: capability-object-shape',
    ]);
    expect(found(withCapabilities({ ...listOf(entryOf()), required: [] }))).toEqual([
      'test things_get 200.capabilities.edit: capability-optional',
    ]);
    expect(found(withCapabilities(listOf(entryOf())))).toEqual([]);
  });

  it('report a list whose entries are not objects that declare their fields, at the entry', () => {
    expect(found(withEntry({ type: 'string' }))).toEqual([
      'test things_get 200.capabilities.edit: capability-object-shape',
    ]);
    expect(found(withEntry({ type: 'object', additionalProperties: true }))).toEqual([
      'test things_get 200.capabilities.edit: capability-object-shape',
    ]);
    expect(found(withEntry({ type: 'null' }))).toEqual([
      'test things_get 200.capabilities.edit: capability-object-shape',
    ]);
    expect(found(withCapabilities({ type: 'array' }))).toEqual([
      'test things_get 200.capabilities: capability-object-shape',
    ]);
    const nonObject = report(withEntry({ anyOf: [entryOf(), { type: 'string' }] }));
    expect(nonObject.violations.map(({ expected }) => expected)).toEqual([
      'a capability entry as an object that declares allowed and reasons, found type string',
    ]);
    expect(nonObject.capabilityObjects).toEqual([]);
    expect(found(withEntry({ anyOf: [entryOf(), { type: 'null' }] }))).toEqual([]);
  });

  it('report a list or entry that mixes a $ref or its own properties with other keywords, rather than evaluate the mix', () => {
    const listRef = '#/components/schemas/ThingCapabilities';
    const entryRef = '#/components/schemas/ThingCapability';
    const mixedLists: readonly (readonly [unknown, string])[] = [
      [{ $ref: listRef, maxItems: 3 }, 'a $ref with maxItems beside it'],
      [{ $ref: listRef, allOf: [listOf(entryOf())] }, 'a $ref with allOf beside it'],
    ];
    for (const [capabilities, mixed] of mixedLists)
      expect(report(withCapabilities(capabilities), thingComponents).violations, mixed).toEqual([
        {
          location: 'test things_get 200.capabilities',
          rule: 'capability-object-shape',
          expected: `capabilities written plainly or as one $ref, found ${mixed}, which this check reports rather than evaluates`,
          operations: ['things_get'],
        },
      ]);
    expect(
      report(withEntry({ ...entryOf(), anyOf: [entryOf()] }), thingComponents).violations.map(
        ({ expected }) => expected,
      ),
    ).toEqual([
      'a capability entry written plainly or as one $ref, found an object with anyOf beside its own properties, which this check reports rather than evaluates',
    ]);
    expect(found(withEntry({ $ref: entryRef, required: ['action'] }), thingComponents)).toEqual([
      'test things_get 200.capabilities.edit: capability-object-shape',
    ]);
    for (const accepted of [
      { $ref: listRef, description: 'What you can do.' },
      listOf({ $ref: entryRef, description: 'One action.' }),
      listOf({ oneOf: [{ $ref: entryRef }] }),
    ])
      expect(found(withCapabilities(accepted), thingComponents), JSON.stringify(accepted)).toEqual(
        [],
      );
  });

  it.each(ENTRY_REQUIRED)('report an entry with no %s, and one with it optional', (field) => {
    const properties = { ...entryOf().properties } as Record<string, unknown>;
    delete properties[field];
    const missing = report(
      withEntry({
        type: 'object',
        properties,
        required: ENTRY_REQUIRED.filter((f) => f !== field),
      }),
    );
    expect(
      missing.violations.map(({ location, rule, expected }) => [location, rule, expected]),
    ).toEqual([
      [
        `test things_get 200.capabilities.edit.${field}`,
        'capability-entry-field',
        `${field} declared and required on every capability entry, found it undeclared`,
      ],
    ]);
    const optional = report(
      withEntry(
        entryOf(
          {},
          ENTRY_REQUIRED.filter((f) => f !== field),
        ),
      ),
    );
    expect(
      optional.violations.map(({ location, rule, expected }) => [location, rule, expected]),
    ).toEqual([
      [
        `test things_get 200.capabilities.edit.${field}`,
        'capability-entry-field',
        `${field} declared and required on every capability entry, found it optional`,
      ],
    ]);
  });

  it('report an entry field narrowed or of the wrong type, and accept an entry with extra fields', () => {
    const cases: readonly (readonly [string, unknown, string])[] = [
      [
        'allowed',
        { type: 'boolean', const: true },
        'allowed as a plain boolean, with no const or enum, found type boolean, const true',
      ],
      [
        'allowed',
        { anyOf: [allowed, { type: 'null' }] },
        'allowed as a plain boolean, with no const or enum, found anyOf',
      ],
      ['reasons', { type: 'string' }, 'reasons as an array of reason strings, found type string'],
      [
        'reasons',
        { type: 'array', items: { type: 'number' } },
        'reasons as an array of reason strings, found an array of type number',
      ],
    ];
    for (const [field, schema, expected] of cases)
      expect(report(withEntry(entryOf({ [field]: schema }))).violations, expected).toEqual([
        {
          location: `test things_get 200.capabilities.edit.${field}`,
          rule: 'capability-entry-field',
          expected,
          operations: ['things_get'],
        },
      ]);
    expect(
      found(
        withEntry(
          entryOf({
            assignableRoles: { type: 'array', items: { type: 'string' } },
            canUndo: flag,
            action: { type: 'string', minLength: 1, description: 'The action.' },
          }),
        ),
      ),
    ).toEqual([]);
  });

  it('accept per-action extra fields without an action discriminator', () => {
    expect(
      found(
        withCapabilities({
          type: 'object',
          properties: {
            changeRole: entryOf({ assignableRoles: { type: 'array', items: { type: 'string' } } }),
            remove: entryOf(),
          },
          required: ['changeRole', 'remove'],
          additionalProperties: true,
        }),
      ),
    ).toEqual([]);
  });

  it('report an enum or a const in reasons, including one the published document opened, and accept open strings', () => {
    const closed = (items: unknown) => entryOf({ reasons: { type: 'array', items } });
    const cases: readonly (readonly [unknown, string])[] = [
      [{ type: 'string', enum: ['insufficient_role'] }, 'enum ["insufficient_role"]'],
      [
        {
          type: 'string',
          'x-extensible-enum': ['insufficient_role'],
          examples: ['insufficient_role'],
        },
        'x-extensible-enum ["insufficient_role"]',
      ],
      [{ type: 'string', const: 'insufficient_role' }, 'const "insufficient_role"'],
      [
        {
          anyOf: [
            { type: 'string', const: 'a' },
            { type: 'string', const: 'b' },
          ],
        },
        'a union of constants',
      ],
    ];
    for (const [items, shown] of cases)
      expect(report(withEntry(closed(items))).violations, shown).toEqual([
        {
          location: 'test things_get 200.capabilities.edit.reasons',
          rule: 'reason-enum',
          expected: `open reason strings whose known values the description documents, never an enum or a const, found ${shown}`,
          operations: ['things_get'],
        },
      ]);
    expect(
      found(withEntry(closed({ type: 'string', minLength: 1, description: 'An open reason.' }))),
    ).toEqual([]);
  });

  it('report a reasons item narrowed beside its $ref, a deliberately conservative reading', () => {
    const schemas = { Reason: { type: 'string', minLength: 1 } };
    const item = (extra: Readonly<Record<string, unknown>>) =>
      withEntry(
        entryOf({
          reasons: { type: 'array', items: { $ref: '#/components/schemas/Reason', ...extra } },
        }),
      );
    expect(found(item({ enum: ['insufficient_role'] }), schemas)).toEqual([
      'test things_get 200.capabilities.edit.reasons: reason-enum',
    ]);
    expect(found(item({ description: 'One reason.' }), schemas)).toEqual([]);
  });

  it('report a violation inside a referenced list or entry component at that component', () => {
    const schemas = {
      BadCapability: entryOf({ allowed: { type: 'string' } }),
      BadCapabilities: listOf({ $ref: '#/components/schemas/BadCapability' }),
    };
    const result = report(
      withCapabilities({ $ref: '#/components/schemas/BadCapabilities' }),
      schemas,
    );
    expect(result.violations.map(({ location, rule }) => `${location}: ${rule}`)).toEqual([
      'test BadCapability.allowed: capability-entry-field',
    ]);
    expect(result.capabilityObjects).toEqual(['test BadCapabilities']);
  });

  it('report capabilityReasons wherever it appears, and nothing for a reasons field outside a capability entry', () => {
    const beside = withCapabilities(listOf(entryOf()), ['capabilities'], {
      capabilityReasons: { type: 'object', properties: { edit: reasons } },
    });
    expect(report(beside).violations).toEqual([
      {
        location: 'test things_get 200.capabilityReasons',
        rule: 'reasons-outside-capabilities',
        expected:
          'no capabilityReasons: each capability entry carries its own reasons, found capabilityReasons',
        operations: ['things_get'],
      },
    ]);
    const nested = {
      type: 'object',
      properties: {
        refusal: { type: 'object', properties: { capabilityReasons: { type: 'object' } } },
      },
    };
    expect(found(nested)).toEqual([
      'test things_get 200.refusal.capabilityReasons: reasons-outside-capabilities',
    ]);
    expect(
      found({
        type: 'object',
        properties: {
          refusal: { type: 'object', properties: { reasons, capabilityNotes: reasons } },
        },
      }),
    ).toEqual([]);
  });

  it('report a can flag outside capabilities, such as canBeEligibleForUpgrade beside its reason, and nothing adjacent to it', () => {
    const schema = {
      type: 'object',
      properties: {
        plan: { type: 'string' },
        canBeEligibleForUpgrade: { type: 'boolean' },
        reason: { type: 'string' },
        canonicalName: { type: 'string' },
        cancelledAt: { type: 'string' },
        scanned: { type: 'boolean' },
      },
    };
    expect(report(schema).violations).toEqual([
      {
        location: 'test things_get 200.canBeEligibleForUpgrade',
        rule: 'capability-outside-capabilities',
        expected:
          '"canBeEligibleForUpgrade" only as a field of an entry in a capabilities object, found it outside one',
        operations: ['things_get'],
      },
    ]);
  });

  it('report a can property outside capabilities whatever its type', () => {
    const schema = {
      type: 'object',
      properties: {
        canUpgrade: {
          type: 'object',
          properties: { allowed: { type: 'boolean' }, reason: { type: 'string' } },
        },
      },
    };
    expect(found(schema)).toEqual([
      'test things_get 200.canUpgrade: capability-outside-capabilities',
    ]);
  });

  it('accept a can flag as a field of a capability entry, and report one nested below an entry field', () => {
    expect(found(withEntry(entryOf({ canUndo: flag })))).toEqual([]);
    expect(
      found(withEntry(entryOf({ detail: { type: 'object', properties: { canUndo: flag } } }))),
    ).toEqual([
      'test things_get 200.capabilities.edit.detail.canUndo: capability-outside-capabilities',
    ]);
  });

  const planted = { type: 'object', properties: { canPlant: flag } };
  const under = (keyword: string, value: unknown) => ({ [keyword]: value });
  const positions: readonly (readonly [string, unknown, string])[] = [
    ['properties', under('properties', { inner: planted }), '.inner.canPlant'],
    ['items', under('items', planted), '[].canPlant'],
    ['tuple items', under('items', [{ type: 'string' }, planted]), '[].canPlant'],
    ...['prefixItems', 'allOf', 'anyOf', 'oneOf'].map(
      (keyword) =>
        [
          keyword,
          under(keyword, [{ type: 'string' }, planted]),
          keyword === 'prefixItems' ? '[].canPlant' : '.canPlant',
        ] as const,
    ),
    ...['contains', 'additionalItems', 'unevaluatedItems'].map(
      (keyword) => [keyword, under(keyword, planted), '[].canPlant'] as const,
    ),
    ...['additionalProperties', 'unevaluatedProperties'].map(
      (keyword) => [keyword, under(keyword, planted), '{}.canPlant'] as const,
    ),
    ['patternProperties', under('patternProperties', { '^x': planted }), '{}.canPlant'],
    ...['not', 'if', 'then', 'else', 'propertyNames', 'contentSchema'].map(
      (keyword) => [keyword, under(keyword, planted), '.canPlant'] as const,
    ),
    ...['dependentSchemas', '$defs', 'definitions'].map(
      (keyword) => [keyword, under(keyword, { inner: planted }), '.canPlant'] as const,
    ),
    ['dependencies', under('dependencies', { name: planted, other: ['name'] }), '.canPlant'],
  ];

  it.each(positions)('reach a can flag planted under %s', (_, schema, path) => {
    expect(found(schema)).toEqual([`test things_get 200${path}: capability-outside-capabilities`]);
  });

  it('reach a can flag through a chain of references, and name it in the component that holds it', () => {
    const schemas = {
      Outer: { type: 'object', properties: { inner: { $ref: '#/components/schemas/Inner' } } },
      Inner: planted,
    };
    expect(found({ $ref: '#/components/schemas/Outer' }, schemas)).toEqual([
      'test Inner.canPlant: capability-outside-capabilities',
    ]);
  });

  it('reach a capability list inside a union branch, as the principal read nests it', () => {
    const schema = {
      type: 'object',
      properties: {
        authorization: {
          anyOf: [
            {
              anyOf: [
                { type: 'object', properties: { allowed: { type: 'boolean', const: false } } },
                {
                  type: 'object',
                  properties: {
                    allowed: { type: 'boolean', const: true },
                    capabilities: listOf(entryOf({ allowed: { type: 'boolean', const: true } })),
                  },
                  required: ['allowed', 'capabilities'],
                },
              ],
            },
            { type: 'null' },
          ],
        },
      },
    };
    const result = report(schema, {}, 'brains_get');
    expect(result.violations.map(({ location, rule }) => `${location}: ${rule}`)).toEqual([
      'test brains_get 200.authorization.capabilities.edit.allowed: capability-entry-field',
    ]);
    expect(result.capabilityObjects).toEqual(['test brains_get 200.authorization.capabilities']);
  });

  it('bracket a property name that is not an identifier', () => {
    const schema = {
      type: 'object',
      properties: {
        settings: {
          type: 'object',
          properties: { 'editor.wordWrap': { type: 'object', properties: { canChange: flag } } },
        },
      },
    };
    expect(found(schema)).toEqual([
      'test things_get 200.settings["editor.wordWrap"].canChange: capability-outside-capabilities',
    ]);
  });

  it('report a shared component once, with every operation that reaches it, and walk refusals too', () => {
    const member = { $ref: '#/components/schemas/Member' };
    const result = capabilityConventionReport({
      name: 'test',
      operations: [
        {
          operationId: 'members_list',
          responses: {
            '200': {
              content: { 'application/json': { schema: { type: 'array', items: member } } },
            },
          },
        },
        {
          operationId: 'members_get',
          responses: {
            '200': { content: { 'application/json': { schema: member } } },
            '409': {
              content: {
                'application/problem+json': {
                  schema: {
                    type: 'object',
                    properties: { data: { type: 'object', properties: { canRetry: flag } } },
                  },
                },
              },
            },
            '204': { description: 'No content.' },
          },
        },
      ],
      schemas: { Member: { type: 'object', properties: { canRemove: flag } } },
    });
    expect(
      result.violations.map(({ location, operations }) => `${location} ${operations.join(',')}`),
    ).toEqual([
      'test Member.canRemove members_get,members_list',
      'test members_get 409.data.canRetry members_get',
    ]);
  });

  it('refuse a reference it cannot resolve rather than pass it', () => {
    expect(() => found({ $ref: '#/components/schemas/Missing' })).toThrow(
      "test things_get 200 refers to #/components/schemas/Missing, which is not a schema in the document's components",
    );
    expect(() => found({ $ref: 'https://example.com/schema.json' })).toThrow(/is not a schema/);
    expect(() =>
      capabilityConventionReport({
        name: 'test',
        operations: [
          {
            operationId: 'things_get',
            responses: { '200': { $ref: '#/components/responses/Ok' } },
          },
        ],
        schemas: {},
      }),
    ).toThrow('test things_get 200 refers to a response component, which this check does not read');
  });
});

describe('capability backlog', () => {
  const violation = (location: string, rule: CapabilityViolation['rule']): CapabilityViolation => ({
    location,
    rule,
    expected: 'something else',
    operations: ['things_get'],
  });
  const flat = violation('test Thing.canArchive', 'capability-outside-capabilities');
  const reason = 'A flat flag kept for released clients.';

  it('pass a violation the backlog lists and report one it does not', () => {
    const other = violation('test Thing.canRestore', 'capability-outside-capabilities');
    expect(
      backlogDifferences([flat, other], {
        'test Thing.canArchive': { rules: ['capability-outside-capabilities'], reason },
      }),
    ).toEqual({ unlisted: [other], stale: [] });
  });

  it('report a listed entry that no longer occurs, whether its location is gone or follows the rule now', () => {
    expect(
      backlogDifferences([flat], {
        'test Gone.canArchive': { rules: ['capability-outside-capabilities'], reason },
        'test Thing.canArchive': {
          rules: ['capability-outside-capabilities', 'capability-entry-field'],
          reason,
        },
      }),
    ).toEqual({
      unlisted: [],
      stale: [
        'test Gone.canArchive: capability-outside-capabilities',
        'test Thing.canArchive: capability-entry-field',
      ],
    });
  });

  it('do not let an entry for one rule cover another rule at the same location', () => {
    const shape = violation('test Thing.canArchive', 'capability-entry-field');
    expect(
      backlogDifferences([shape], {
        'test Thing.canArchive': { rules: ['capability-outside-capabilities'], reason },
      }),
    ).toEqual({
      unlisted: [shape],
      stale: ['test Thing.canArchive: capability-outside-capabilities'],
    });
  });

  it('let one [*] entry stand for every key at that place, and for nothing beside or below it', () => {
    const settingRows = [
      violation(
        'test Settings.settings["editor.wordWrap"].canChange',
        'capability-outside-capabilities',
      ),
      violation('test Settings.settings.theme.canChange', 'capability-outside-capabilities'),
    ];
    const elsewhere = [
      violation('test Settings.canChange', 'capability-outside-capabilities'),
      violation('test Settings.settings.canChange', 'capability-outside-capabilities'),
      violation('test Settings.settings.theme.nested.canChange', 'capability-outside-capabilities'),
      violation('test Settings.settings.theme.canChange', 'capability-entry-field'),
    ];
    expect(
      backlogDifferences([...settingRows, ...elsewhere], {
        'test Settings.settings[*].canChange': {
          rules: ['capability-outside-capabilities'],
          reason,
        },
      }),
    ).toEqual({ unlisted: elsewhere, stale: [] });
  });

  it('report a [*] entry as stale once no key at that place has the flag', () => {
    const other = violation('test Settings.canChange', 'capability-outside-capabilities');
    expect(
      backlogDifferences([other], {
        'test Settings.settings[*].canChange': {
          rules: ['capability-outside-capabilities'],
          reason,
        },
      }),
    ).toEqual({
      unlisted: [other],
      stale: ['test Settings.settings[*].canChange: capability-outside-capabilities'],
    });
  });

  it('describe a violation by location, rule, expectation and the operations that reach it', () => {
    expect(
      describeCapabilityViolation({
        ...flat,
        operations: ['a_list', 'b_get', 'c_create', 'd_update', 'e_delete'],
      }),
    ).toBe(
      'test Thing.canArchive: capability-outside-capabilities, expected something else (reached from a_list, b_get, c_create and 2 more)',
    );
    expect(describeCapabilityViolation(flat)).toBe(
      'test Thing.canArchive: capability-outside-capabilities, expected something else (reached from things_get)',
    );
  });
});

const PublishedDocumentSchema = z.object({
  paths: z.record(z.string(), z.unknown()),
  components: z.object({ schemas: z.record(z.string(), z.unknown()) }),
});

const OPEN_KNOWLEDGE_ROOT = new URL('../../../../', import.meta.url);

let publishedReports: readonly CapabilityReport[] | undefined;

function published(): readonly CapabilityReport[] {
  publishedReports ??= PUBLISHED_DOCUMENTS.map(({ name, path }) => {
    const document = PublishedDocumentSchema.parse(
      inlineSharedComponents(
        JSON.parse(readFileSync(fileURLToPath(new URL(path, OPEN_KNOWLEDGE_ROOT)), 'utf8')),
      ),
    );
    return capabilityConventionReport({
      name,
      operations: documentOperations(document),
      schemas: document.components.schemas,
    });
  });
  return publishedReports;
}

describe('the published /v1 documents', () => {
  it('keep the capability backlog sorted, limited to known rules and documents, with a reason for each entry', () => {
    const keys = Object.keys(backlog);
    expect(keys).toEqual([...keys].sort());
    for (const [key, { rules, reason }] of Object.entries(backlog)) {
      expect(key, key).toMatch(
        new RegExp(`^(${PUBLISHED_DOCUMENTS.map(({ name }) => name).join('|')}) \\S`),
      );
      expect(rules.length, key).toBeGreaterThan(0);
      expect(rules, key).toEqual(CAPABILITY_RULES.filter((rule) => rules.includes(rule)));
      expect(reason.trim().length, key).toBeGreaterThan(0);
    }
  });

  it('recognize the workspace, brain and file capability objects', () => {
    expect(published().flatMap(({ capabilityObjects }) => capabilityObjects)).toEqual(
      expect.arrayContaining([
        'public BrainCapabilities',
        'public DocumentCapabilities',
        'public WorkspaceCapabilities',
      ]),
    );
  });

  it('find no capability violation the backlog does not list', () => {
    const violations = published().flatMap(({ violations }) => violations);
    expect(
      backlogDifferences(violations, backlog).unlisted.map(describeCapabilityViolation),
      `Declare each of these as an entry of the reply's required capabilities object, { action: { allowed, reasons } }, by the convention in API.md, "Report what the caller can do", instead of adding them to ${BACKLOG_FILE}; an entry there, with its reason, is for a reply that cannot follow the convention yet, and review decides it. This check reads names and shapes only: it cannot tell whether an entry is an action the caller can take, which review decides too.`,
    ).toEqual([]);
  });

  it('list only capability violations that still occur', () => {
    const violations = published().flatMap(({ violations }) => violations);
    expect(
      backlogDifferences(violations, backlog).stale,
      `These follow the convention now or no longer exist; remove them from ${BACKLOG_FILE}`,
    ).toEqual([]);
  });
});
