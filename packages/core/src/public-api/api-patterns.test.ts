import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHARED_COMPONENT_KINDS } from '../openapi-components.ts';
import { atomicWriteFileSync } from '../util/atomic-yaml-write.ts';
import backlogFile from './api-patterns.allowlist.json' with { type: 'json' };
import countExceptionsFile from './api-patterns.count-exceptions.json' with { type: 'json' };
import lengthExceptionsFile from './api-patterns.length-exceptions.json' with { type: 'json' };
import pagingExceptionsFile from './api-patterns.paging-exceptions.json' with { type: 'json' };
import { CLOUD_TOOL_CONTRACT } from './api-patterns.reads.ts';
import timeExceptionsFile from './api-patterns.time-exceptions.json' with { type: 'json' };
import {
  API_PATTERN_RULES,
  type ApiPatternRule,
  type ApiPatternViolation,
  apiPatternReport,
  describeApiPatternViolation,
  internalToolOutputFields,
  isApiPatternRule,
  type ListLimitException,
  type ListLimitPolicy,
} from './api-patterns.ts';
import { PAGINATION_EXCEPTIONS } from './brain-content-schemas.ts';
import { PUBLISHED_DOCUMENTS } from './capability-convention.reads.ts';
import { type Backlog, backlogDifferences, prunedBacklog } from './convention-backlog.ts';
import { INCLUDE_TOTAL_COUNT_DESCRIPTION, LIST_TOTAL_COUNT_DESCRIPTION } from './list-count.ts';
import { SERVER_DEFINED_COMPARISON } from './list-order.ts';
import { PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX } from './schemas.ts';

const BACKLOG_FILE = 'packages/core/src/public-api/api-patterns.allowlist.json';
const PRUNE_COMMAND =
  'from the directory that holds `packages/core`, `corepack pnpm --dir packages/core run api:patterns:prune`';

const committedBacklog: Backlog = backlogFile;

const TIME_RULES = [
  'timestamp-at-name',
  'timestamp-rfc3339',
  'list-created-at',
  'list-updated-at',
] as const satisfies readonly ApiPatternRule[];

type TimeRule = (typeof TIME_RULES)[number];

const COMPUTED_ON_EACH_READ = 'computed on each read, not stored records';
const TIME_EXCEPTION_GROUPS: readonly string[] = ['local theme files', COMPUTED_ON_EACH_READ];
const TIME_EXCEPTIONS_FILE = 'packages/core/src/public-api/api-patterns.time-exceptions.json';

type TrackedExceptions = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

const TRACKED_TIME_EXCEPTIONS: TrackedExceptions = timeExceptionsFile;

const PAGING_RULES = [
  'list-items',
  'list-paginated',
  'list-limit',
  'list-limit-values',
] as const satisfies readonly ApiPatternRule[];

const PAGING_EXCEPTION_GROUPS: readonly string[] = ['local mention candidates'];
const PAGING_EXCEPTIONS_FILE = 'packages/core/src/public-api/api-patterns.paging-exceptions.json';
const PAGING_DECISION = 'Every list endpoint pages with `cursor` and `limit`, default 50, max 100';

const TRACKED_PAGING_EXCEPTIONS: TrackedExceptions = pagingExceptionsFile;

const COUNT_RULE = 'list-include-total-count' satisfies ApiPatternRule;
const COUNT_EXCEPTIONS_FILE = 'packages/core/src/public-api/api-patterns.count-exceptions.json';
const COUNT_DECISION =
  'Every paged list takes `includeTotalCount`, default false, and answers `totalCount` beside `items` and `nextCursor` only when asked';

const COUNT_EXCEPTIONS: Readonly<Record<string, string>> = countExceptionsFile;
const COUNT_EXCEPTION_LOCATIONS: ReadonlySet<string> = new Set(Object.keys(COUNT_EXCEPTIONS));

const LENGTH_RULE = 'description-length' satisfies ApiPatternRule;
const LENGTH_EXCEPTIONS_FILE = 'packages/core/src/public-api/api-patterns.length-exceptions.json';
const LENGTH_EXCEPTION_REASON = /folder-sync contract/;

interface LengthExceptionGroup {
  readonly reason: string;
  readonly texts: Readonly<Record<string, readonly string[]>>;
}

type LengthExceptions = Readonly<Record<string, LengthExceptionGroup>>;

const LENGTH_EXCEPTIONS: LengthExceptions = lengthExceptionsFile;

function lengthLocation(document: string, pointer: string): string {
  return `${document} length[${JSON.stringify(pointer).replaceAll('*', '\\u002a')}]`;
}

function lengthExceptionLocations(groups: LengthExceptions): string[] {
  return Object.values(groups).flatMap(({ texts }) =>
    Object.entries(texts).flatMap(([document, pointers]) =>
      pointers.map((pointer) => lengthLocation(document, pointer)),
    ),
  );
}

function prunedLengthExceptions(
  groups: LengthExceptions,
  found: ReadonlySet<string>,
): LengthExceptions {
  return Object.fromEntries(
    Object.entries(groups).flatMap(([source, { reason, texts }]) => {
      const kept = Object.entries(texts).flatMap(([document, pointers]) => {
        const left = pointers.filter((pointer) => found.has(lengthLocation(document, pointer)));
        return left.length === 0 ? [] : [[document, left] as const];
      });
      return kept.length === 0
        ? []
        : [[source, { reason, texts: Object.fromEntries(kept) }] as const];
    }),
  );
}

function isTimeRule(rule: string): rule is TimeRule {
  return (TIME_RULES as readonly string[]).includes(rule);
}

function isPagingRule(rule: string): boolean {
  return (PAGING_RULES as readonly string[]).includes(rule);
}

function trackedExceptionDifferences(
  isTracked: (rule: string) => boolean,
  backlog: Backlog,
  tracked: TrackedExceptions,
): { readonly untracked: readonly string[]; readonly stale: readonly string[] } {
  const trackedPairs = Object.values(tracked).flatMap((entries) =>
    Object.entries(entries).flatMap(([location, rules]) =>
      rules.map((rule) => `${location}: ${rule}`),
    ),
  );
  const listedPairs = trackedExceptionPairs(isTracked, backlog);
  const trackedSet = new Set(trackedPairs);
  return {
    untracked: [...listedPairs].filter((pair) => !trackedSet.has(pair)),
    stale: trackedPairs.filter((pair) => !listedPairs.has(pair)),
  };
}

function trackedExceptionPairs(
  isTracked: (rule: string) => boolean,
  backlog: Backlog,
): Set<string> {
  return new Set(
    Object.entries(backlog).flatMap(([location, { rules }]) =>
      rules.filter(isTracked).map((rule) => `${location}: ${rule}`),
    ),
  );
}

function prunedTrackedExceptions(
  isTracked: (rule: string) => boolean,
  tracked: TrackedExceptions,
  backlog: Backlog,
): TrackedExceptions {
  const listed = trackedExceptionPairs(isTracked, backlog);
  return Object.fromEntries(
    Object.entries(tracked).flatMap(([group, entries]) => {
      const kept = Object.entries(entries).flatMap(([location, rules]) => {
        const left = rules.filter((rule) => listed.has(`${location}: ${rule}`));
        return left.length === 0 ? [] : [[location, left] as const];
      });
      return kept.length === 0 ? [] : [[group, Object.fromEntries(kept)] as const];
    }),
  );
}

function publishPrunedTrackedExceptions(
  isTracked: (rule: string) => boolean,
  target: string,
  tracked: TrackedExceptions,
  backlog: Backlog,
): 'unchanged' | 'written' {
  const pruned = prunedTrackedExceptions(isTracked, tracked, backlog);
  if (JSON.stringify(pruned) === JSON.stringify(tracked)) return 'unchanged';
  atomicWriteFileSync(target, `${JSON.stringify(pruned, null, 2)}\n`);
  return 'written';
}

function timeExceptionDifferences(backlog: Backlog, tracked: TrackedExceptions) {
  return trackedExceptionDifferences(isTimeRule, backlog, tracked);
}

function prunedTimeExceptions(tracked: TrackedExceptions, backlog: Backlog) {
  return prunedTrackedExceptions(isTimeRule, tracked, backlog);
}

function publishPrunedTimeExceptions(
  target: string,
  tracked: TrackedExceptions,
  backlog: Backlog,
): 'unchanged' | 'written' {
  return publishPrunedTrackedExceptions(isTimeRule, target, tracked, backlog);
}

function unknownRules(backlog: Backlog): string[] {
  return [...new Set(Object.values(backlog).flatMap(({ rules }) => rules))].filter(
    (rule) => !isApiPatternRule(rule),
  );
}

interface PruneTargets {
  readonly backlog: string;
  readonly timeExceptions: string;
  readonly pagingExceptions: string;
}

function publishPrunedBacklog(
  targets: PruneTargets,
  unmatched: readonly string[],
  found: readonly ApiPatternViolation[],
  backlog: Backlog,
  tracked: TrackedExceptions,
  trackedPaging: TrackedExceptions = {},
): 'unchanged' | 'written' {
  if (unmatched.length > 0)
    throw new Error(`No list operation matched in these documents: ${unmatched.join(', ')}`);
  const unknown = unknownRules(backlog);
  if (unknown.length > 0) throw new Error(`The backlog names unknown rules: ${unknown.join(', ')}`);
  const pruned = prunedBacklog(found, backlog);
  const timeExceptions = publishPrunedTimeExceptions(targets.timeExceptions, tracked, pruned);
  const pagingExceptions = publishPrunedTrackedExceptions(
    isPagingRule,
    targets.pagingExceptions,
    trackedPaging,
    pruned,
  );
  const trackedWritten =
    timeExceptions === 'written' || pagingExceptions === 'written' ? 'written' : 'unchanged';
  if (JSON.stringify(pruned) === JSON.stringify(backlog)) return trackedWritten;
  atomicWriteFileSync(targets.backlog, `${JSON.stringify(pruned, null, 2)}\n`);
  const narrowed = Object.entries(backlog)
    .filter(([location, { rules }]) => {
      const kept = pruned[location];
      return kept !== undefined && kept.rules.length < rules.length;
    })
    .map(([location]) => location);
  if (narrowed.length > 0)
    throw new Error(
      `Pruned ${targets.backlog}. These entries lost some of their rules, so revise each reason for the rules left: ${narrowed.join(', ')}`,
    );
  return 'written';
}

const LIMITS = { limitDefault: 25, limitMax: 75 } as const;
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const cursor = { name: 'cursor', in: 'query', schema: { type: 'string' } };
const limit = (
  schema: Record<string, unknown> = { type: 'integer', default: 25, maximum: 75 },
  fields: Record<string, unknown> = {},
) => ({ name: 'limit', in: 'query', schema, ...fields });
const nullableString = { type: ['string', 'null'] };
const page = (
  properties: Record<string, unknown> = { items: { type: 'array' }, nextCursor: nullableString },
  required: string[] = ['items', 'nextCursor'],
  type: unknown = 'object',
) => ({ type, properties, required });

const arrival = { kind: 'natural', name: 'arrival', reason: 'the order things arrived in' };
const arrivalSentence = (reason = arrival.reason) =>
  `Default order: ${reason}. ${SERVER_DEFINED_COMPARISON}`;

const declaredOrder = {
  'x-openknowledge': { defaultOrder: arrival },
  description: `Lists things.\n\n${arrivalSentence()}`,
};

function list(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...declaredOrder,
    operationId: 'things_list',
    parameters: [cursor, limit()],
    responses: { '200': json(page()) },
    ...fields,
  };
}

const UNCOUNTED_TEST_LISTS: ReadonlySet<string> = new Set(['test things_list', 'test others_list']);

function reportPaths(
  paths: Record<string, unknown>,
  schemas: Record<string, unknown> = {},
  exceptions: Record<string, ListLimitException> = {},
  countExceptions: ReadonlySet<string> = UNCOUNTED_TEST_LISTS,
) {
  return apiPatternReport(
    { name: 'test', openapi: { paths, components: { schemas } } },
    { ...LIMITS, exceptions },
    countExceptions,
  );
}

function report(
  operations: Record<string, unknown>[],
  schemas: Record<string, unknown> = {},
  exceptions: Record<string, ListLimitException> = {},
  countExceptions: ReadonlySet<string> = UNCOUNTED_TEST_LISTS,
) {
  return reportPaths(
    Object.fromEntries(operations.map((operation, index) => [`/v1/${index}`, { get: operation }])),
    schemas,
    exceptions,
    countExceptions,
  );
}

function violations(
  operations: Record<string, unknown>[],
  schemas: Record<string, unknown> = {},
  exceptions: Record<string, ListLimitException> = {},
): string[] {
  return report(operations, schemas, exceptions)
    .violations.filter(
      ({ rule }) =>
        rule !== 'reply-field-required' &&
        rule !== 'shared-components' &&
        rule !== 'header-name-prefix' &&
        rule !== 'union-branch-named',
    )
    .map(({ rule, location }) => `${rule} ${location}`);
}

const ITEMS = 'list-items test things_list';
const PAGINATED = 'list-paginated test things_list';
const LIMIT = 'list-limit test things_list';
const VALUES = 'list-limit-values test things_list';

describe('API pattern rules', () => {
  it('pass a list that pages by cursor with the policy limit, inline or through a component with only a description beside it', () => {
    expect(violations([list()])).toEqual([]);
    for (const reply of [
      { $ref: '#/components/schemas/Page' },
      { $ref: '#/components/schemas/Page', description: 'A page of things.' },
    ])
      expect(violations([list({ responses: { '200': json(reply) } })], { Page: page() })).toEqual(
        [],
      );
  });

  it('leave operations that are not lists alone, and name the lists it checked', () => {
    const checked = report([
      { operationId: 'things_get', responses: { '200': json({}) } },
      list(),
      list({ operationId: 'others_list' }),
    ]);
    expect(checked.violations.filter(({ rule }) => rule !== 'shared-components')).toEqual([]);
    expect(checked.lists).toEqual(['test others_list', 'test things_list']);
  });

  it('require an optional query cursor that is a string', () => {
    expect(violations([list({ parameters: [limit()] })])).toEqual([PAGINATED]);
    expect(violations([list({ parameters: [{ ...cursor, in: 'header' }, limit()] })])).toEqual([
      PAGINATED,
    ]);
    expect(violations([list({ parameters: [{ ...cursor, required: true }, limit()] })])).toEqual([
      PAGINATED,
    ]);
    expect(
      violations([list({ parameters: [{ ...cursor, schema: { type: 'integer' } }, limit()] })]),
    ).toEqual([PAGINATED]);
  });

  it('find a query parameter by name and location together', () => {
    const header = (name: string) => ({ name, in: 'header', schema: { type: 'integer' } });
    expect(
      violations([list({ parameters: [header('cursor'), header('limit'), cursor, limit()] })]),
    ).toEqual([]);
  });

  it('require an object page with an items array and a nextCursor that allows exactly a string or null', () => {
    const withPage = (properties: Record<string, unknown>, required: string[], type?: unknown) =>
      list({ responses: { '200': json(page(properties, required, type)) } });
    const items = { type: 'array' };
    const both = ['items', 'nextCursor'];
    expect(
      violations([
        withPage({ tags: items, nextCursor: nullableString }, ['tags', 'nextCursor']),
        withPage({ items: { type: 'object' }, nextCursor: nullableString }, both),
        withPage({ items, nextCursor: nullableString }, ['nextCursor']),
        withPage({ items, nextCursor: nullableString }, ['items']),
        withPage({ items, nextCursor: { type: 'string' } }, both),
        withPage({ items, nextCursor: { type: 'null' } }, both),
        withPage({ items, nextCursor: { type: ['integer', 'null'] } }, both),
        withPage({ items, nextCursor: { type: ['string', 'null', 'integer'] } }, both),
        withPage({ items, nextCursor: nullableString }, both, ['object', 'null']),
      ]),
    ).toEqual([...Array(4).fill(ITEMS), ...Array(9).fill(PAGINATED)]);
  });

  it('require a numeric optional query limit, without counting its values twice', () => {
    expect(violations([list({ parameters: [cursor] })])).toEqual([LIMIT]);
    expect(
      violations([list({ parameters: [cursor, limit(undefined, { required: true })] })]),
    ).toEqual([LIMIT]);
    expect(
      violations([list({ parameters: [cursor, limit({ type: 'string', default: 25 })] })]),
    ).toEqual([LIMIT]);
  });

  it('require a present limit to take the default and cap of the policy it is given', () => {
    expect(
      violations([
        list({ parameters: [cursor, limit({ type: 'integer', default: 10, maximum: 75 })] }),
        list({ parameters: [cursor, limit({ type: 'integer', default: 25, maximum: 500 })] }),
        list({ parameters: [cursor, limit({ type: 'integer', default: 50, maximum: 100 })] }),
        list({ parameters: [cursor, limit({ type: 'integer' })] }),
      ]),
    ).toEqual(Array(4).fill(VALUES));
  });

  it('accept the limit a recorded pagination exception names, only when its default fits its cap', () => {
    const shared = list({
      parameters: [cursor, limit({ type: 'integer', default: 20, maximum: 50 })],
    });
    expect(violations([shared], {}, { things_list: { limitDefault: 20, limitMax: 50 } })).toEqual(
      [],
    );
    expect(violations([list()], {}, { things_list: { limitDefault: 20, limitMax: 50 } })).toEqual([
      VALUES,
    ]);
    expect(
      violations(
        [list({ parameters: [cursor, limit({ type: 'integer', default: 25, maximum: 200 })] })],
        {},
        { things_list: { limitMax: 200 } },
      ),
    ).toEqual([]);
    expect(
      violations(
        [list({ parameters: [cursor, limit({ type: 'integer', default: 25, maximum: 10 })] })],
        {},
        { things_list: { limitMax: 10 } },
      ),
    ).toEqual([VALUES]);
  });

  it('report a schema it does not evaluate, naming what it found instead of judging it', () => {
    const at = (rule: string, unevaluated: string) => ({
      rule,
      location: 'test things_list',
      unevaluated,
    });
    const Limit = { type: 'integer', default: 25, maximum: 75 };
    expect(
      report(
        [
          list({
            parameters: [cursor, limit({ $ref: '#/components/schemas/Limit', default: 10 })],
          }),
        ],
        { Limit },
      ).violations.filter(({ rule }) => rule !== 'shared-components'),
    ).toEqual([
      at('list-limit', 'a $ref with default beside it'),
      at('list-limit-values', 'a $ref with default beside it'),
    ]);
    expect(
      report([
        list({
          parameters: [
            cursor,
            limit({ type: 'number', allOf: [{ type: 'integer' }], default: 25, maximum: 75 }),
          ],
        }),
      ]).violations,
    ).toEqual([at('list-limit', 'allOf'), at('list-limit-values', 'allOf')]);
    const anyOfCursor = { type: 'string', anyOf: [{ type: 'string' }, { type: 'null' }] };
    expect(
      report([
        list({
          responses: {
            '200': json(page({ items: { type: 'array' }, nextCursor: anyOfCursor })),
          },
        }),
      ]).violations,
    ).toEqual([at('list-paginated', 'anyOf')]);
    expect(
      report([list({ responses: { '200': json({ oneOf: [page()] }) } })]).violations.filter(
        ({ rule }) => rule !== 'union-branch-named',
      ),
    ).toEqual([
      at('list-items', 'oneOf'),
      at('list-paginated', 'oneOf'),
      at('list-has-get', 'oneOf'),
      at('list-created-at', 'oneOf'),
    ]);
  });

  describe('list-default-order', () => {
    const orderViolations = (operation: Record<string, unknown>, schemas = {}) =>
      report([operation], schemas)
        .violations.filter(({ rule }) => rule === 'list-default-order')
        .map(({ location }) => location);
    const thing = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        count: { type: 'integer' },
        person: { anyOf: [{ $ref: '#/components/schemas/Person' }, { type: 'null' }] },
      },
    };
    const schemas = {
      Person: { type: 'object', properties: { userId: { type: 'string' } } },
      Thing: thing,
      Other: { type: 'object', properties: { id: { type: 'string' } } },
    };
    const pageOf = (records: unknown) =>
      json(
        page({
          items: { type: 'array', items: records },
          nextCursor: nullableString,
        }),
      );
    const ordered = (
      defaultOrder: unknown,
      sentence: string,
      reply = pageOf({ $ref: '#/components/schemas/Thing' }),
    ) => ({
      operationId: 'things_list',
      description: `Lists things.\n\n${sentence}`,
      'x-openknowledge': { defaultOrder },
      responses: { '200': reply },
    });

    it('applies to every list, every search and any other operation that answers a page', () => {
      const unpaged = json({ type: 'object', properties: { items: { type: 'array' } } });
      const undeclared = [
        { operationId: 'things_list', responses: { '200': json(page()) } },
        { operationId: 'things_search', responses: { '200': json(page()) } },
        { operationId: 'things_list', responses: { '200': unpaged } },
        { operationId: 'things_search', responses: { '200': unpaged } },
        {
          operationId: 'things_browse',
          responses: { '201': json({ oneOf: [{ $ref: '#/components/schemas/Page' }] }) },
        },
      ];
      for (const operation of undeclared) {
        expect(orderViolations(operation, { Page: page() })).toEqual([
          `test ${operation.operationId}`,
        ]);
        expect(orderViolations({ ...operation, ...declaredOrder }, { Page: page() })).toEqual([]);
      }
      expect(
        orderViolations({ operationId: 'things_browse', responses: { '400': json(page()) } }),
      ).toEqual([]);
      expect(
        orderViolations({ operationId: 'things_get', responses: { '200': json(thing) } }, schemas),
      ).toEqual([]);
    });

    it('fails a published extension that carries no defaultOrder', () => {
      expect(
        orderViolations(
          {
            operationId: 'things_list',
            description: `Lists things.\n\n${arrivalSentence()}`,
            'x-openknowledge': { effect: 'read' },
            responses: { '200': pageOf({ $ref: '#/components/schemas/Thing' }) },
          },
          schemas,
        ),
      ).toEqual(['test things_list']);
    });

    it('requires the rendered sentence exactly once in the description', () => {
      const sentence = arrivalSentence();
      expect(orderViolations(ordered(arrival, sentence), schemas)).toEqual([]);
      expect(
        orderViolations(ordered(arrival, 'Default order: the order things arrived in.'), schemas),
      ).toEqual(['test things_list']);
      expect(orderViolations(ordered(arrival, `${sentence} ${sentence}`), schemas)).toEqual([
        'test things_list',
      ]);
    });

    it('tells readers to keep the server’s sort order across pages', () => {
      expect(
        orderViolations(
          ordered(
            arrival,
            'Default order: the order things arrived in. Keep the order the server returns; do not sort it again.',
          ),
          schemas,
        ),
      ).toEqual([]);
    });

    it('renders each key with its direction and comparison, in comparison order', () => {
      const fields = {
        kind: 'fields',
        keys: [
          { field: 'count', direction: 'desc' },
          { field: 'id', direction: 'asc', comparison: 'code_point' },
          { field: 'person.userId', direction: 'desc', comparison: 'utf16_code_unit' },
        ],
      };
      expect(
        orderViolations(
          ordered(
            fields,
            'Default order: `count` descending, then `id` ascending by Unicode code point, then `person.userId` descending by UTF-16 code unit.',
          ),
          schemas,
        ),
      ).toEqual([]);
      expect(
        orderViolations(
          ordered(fields, 'Default order: `count` descending, then `id`, then `person.userId`.'),
          schemas,
        ),
      ).toEqual(['test things_list']);
    });

    it('rejects a declaration outside the published shape, even with the sentence it would render', () => {
      const malformed = [
        [{ kind: 'fields', keys: [] }, 'Default order: .'],
        [{ kind: 'fields', keys: [{ field: 'id', direction: 'up' }] }, 'Default order: `id` .'],
        [
          { kind: 'fields', keys: [{ field: 'id', direction: 'asc', comparison: 'locale' }] },
          'Default order: `id` ascending .',
        ],
        [{ ...arrival, name: 'Arrival Order' }, arrivalSentence()],
        [
          { ...arrival, reason: 'the order things arrived in.' },
          arrivalSentence('the order things arrived in.'),
        ],
        [{ ...arrival, extra: true }, arrivalSentence()],
      ] as const;
      expect(orderViolations(ordered(arrival, arrivalSentence()), schemas)).toEqual([]);
      for (const [defaultOrder, sentence] of malformed)
        expect(orderViolations(ordered(defaultOrder, sentence), schemas)).toEqual([
          'test things_list',
        ]);
    });

    it('requires every key to name a field of each record the list answers', () => {
      const byKeys = (...fields: string[]) => ({
        kind: 'fields',
        keys: fields.map((field) => ({ field, direction: 'asc' })),
      });
      const sentence = (...fields: string[]) =>
        `Default order: ${fields.map((field) => `\`${field}\` ascending`).join(', then ')}.`;
      const holds = (reply: unknown, ...fields: string[]) =>
        orderViolations(ordered(byKeys(...fields), sentence(...fields), reply), schemas);
      const things = pageOf({ $ref: '#/components/schemas/Thing' });
      expect(holds(things, 'count', 'id')).toEqual([]);
      expect(holds(things, 'person.userId')).toEqual([]);
      expect(holds(things, 'createdAt', 'id')).toEqual(['test things_list']);
      expect(holds(things, 'person.name')).toEqual(['test things_list']);
      expect(holds(things, 'id.length')).toEqual(['test things_list']);
      const mixed = pageOf({
        oneOf: [{ $ref: '#/components/schemas/Thing' }, { $ref: '#/components/schemas/Other' }],
      });
      expect(holds(mixed, 'id')).toEqual([]);
      expect(holds(mixed, 'count')).toEqual(['test things_list']);
      const candidates = json({
        type: 'object',
        properties: {
          total: { type: 'integer' },
          candidates: { type: 'array', items: { $ref: '#/components/schemas/Thing' } },
        },
      });
      expect(holds(candidates, 'count')).toEqual([]);
      expect(holds(candidates, 'total')).toEqual(['test things_list']);
      const candidatesAndPeople = json({
        type: 'object',
        properties: {
          candidates: { type: 'array', items: { $ref: '#/components/schemas/Thing' } },
          people: { type: 'array', items: { $ref: '#/components/schemas/Other' } },
        },
      });
      expect(holds(candidatesAndPeople, 'id')).toEqual([]);
      expect(holds(candidatesAndPeople, 'count')).toEqual(['test things_list']);
      const variants = json({
        oneOf: [
          page({
            items: { type: 'array', items: { $ref: '#/components/schemas/Other' } },
            nextCursor: nullableString,
          }),
          {
            type: 'object',
            properties: {
              assets: { type: 'array', items: { $ref: '#/components/schemas/Thing' } },
            },
          },
        ],
      });
      expect(holds(variants, 'id')).toEqual([]);
      expect(holds(variants, 'count')).toEqual(['test things_list']);
      const unionOfArrays = (...records: string[]) =>
        json(
          page({
            items: {
              oneOf: records.map((record) => ({
                type: 'array',
                items: { $ref: `#/components/schemas/${record}` },
              })),
            },
            nextCursor: nullableString,
          }),
        );
      expect(holds(unionOfArrays('Thing', 'Other'), 'id')).toEqual([]);
      expect(holds(unionOfArrays('Thing', 'Other'), 'count')).toEqual(['test things_list']);
      expect(holds(unionOfArrays('Thing', 'Thing'), 'count')).toEqual([]);
    });

    it('reads only the records under items when the reply also carries a supporting array', () => {
      const reply = json(
        page(
          {
            items: { type: 'array', items: { $ref: '#/components/schemas/Other' } },
            assets: { type: 'array', items: { $ref: '#/components/schemas/Thing' } },
            nextCursor: nullableString,
          },
          ['items', 'assets', 'nextCursor'],
        ),
      );
      const byOne = (field: string) =>
        orderViolations(
          ordered(
            { kind: 'fields', keys: [{ field, direction: 'asc' }] },
            `Default order: \`${field}\` ascending.`,
            reply,
          ),
          schemas,
        );
      expect(byOne('id')).toEqual([]);
      expect(byOne('count')).toEqual(['test things_list']);
    });
  });

  describe('list-sort', () => {
    const schemas = {
      UnsupportedSort: { type: 'object', properties: { code: { const: 'UNSUPPORTED_SORT' } } },
      CursorMismatch: { type: 'object', properties: { code: { const: 'CURSOR_MISMATCH' } } },
      ErrorBody: { type: 'object', properties: { code: { type: 'string' } } },
      Refusal: {
        anyOf: [
          { $ref: '#/components/schemas/UnsupportedSort' },
          { $ref: '#/components/schemas/CursorMismatch' },
        ],
      },
      Thing: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          createdAt: { type: 'string' },
          usage: {
            type: 'object',
            properties: {
              documentStorage: { type: 'object', properties: { used: { type: 'integer' } } },
            },
          },
        },
      },
    };
    const sortViolations = (operation: Record<string, unknown>) =>
      report([operation], schemas)
        .violations.filter(({ rule }) => rule === 'list-sort')
        .map(({ location }) => location);
    const query = (name: string, schema: Record<string, unknown>) => ({
      name,
      in: 'query',
      schema,
    });
    const sortBy = (fields: Record<string, unknown> = {}) =>
      query('sortBy', {
        type: 'string',
        enum: ['createdAt', 'documentStorage'],
        default: 'createdAt',
        ...fields,
      });
    const sortOrder = (fields: Record<string, unknown> = {}) =>
      query('sortOrder', { type: 'string', enum: ['asc', 'desc'], default: 'desc', ...fields });
    const refusals = { '400': json({ $ref: '#/components/schemas/Refusal' }) };
    const backing = { createdAt: ['createdAt'], documentStorage: ['usage.documentStorage.used'] };
    const createdDescending = {
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
    };
    const sorted = (
      parameters: unknown[],
      extension: Record<string, unknown> = { defaultOrder: createdDescending, sortBy: backing },
      responses: Record<string, unknown> = refusals,
    ) =>
      list({
        parameters: [cursor, limit(), ...parameters],
        'x-openknowledge': extension,
        responses: {
          '200': json(
            page({
              items: { type: 'array', items: { $ref: '#/components/schemas/Thing' } },
              nextCursor: nullableString,
            }),
          ),
          ...responses,
        },
      });

    it('pass a list that takes no sort, one that takes both declared enums, and one that takes only sortOrder', () => {
      expect(sortViolations(list())).toEqual([]);
      expect(sortViolations(sorted([sortBy(), sortOrder()]))).toEqual([]);
      expect(sortViolations(sorted([sortOrder()], { defaultOrder: createdDescending }))).toEqual(
        [],
      );
    });

    it('require sortOrder beside sortBy, and sortBy declared exactly when it is taken', () => {
      expect(sortViolations(sorted([sortBy()]))).toEqual(['test things_list']);
      expect(sortViolations(sorted([sortOrder()]))).toEqual(['test things_list']);
      expect(
        sortViolations(sorted([sortBy(), sortOrder()], { defaultOrder: createdDescending })),
      ).toEqual(['test things_list']);
      expect(
        sortViolations(
          list({ 'x-openknowledge': { ...declaredOrder['x-openknowledge'], sortBy: backing } }),
        ),
      ).toEqual(['test things_list']);
    });

    it('require every sortBy value to be declared with fields the listed records hold, nested ones included', () => {
      expect(
        sortViolations(
          sorted([sortBy(), sortOrder()], {
            defaultOrder: createdDescending,
            sortBy: { createdAt: ['createdAt'] },
          }),
        ),
      ).toEqual(['test things_list']);
      expect(
        sortViolations(
          sorted([sortBy(), sortOrder()], {
            defaultOrder: createdDescending,
            sortBy: { ...backing, documentStorage: ['usage.assetStorage.used'] },
          }),
        ),
      ).toEqual(['test things_list']);
      expect(
        sortViolations(
          sorted([sortBy({ enum: ['createdAt', 'size'] }), sortOrder()], {
            defaultOrder: createdDescending,
            sortBy: { createdAt: ['createdAt'], size: ['size'] },
          }),
        ),
      ).toEqual(['test things_list']);
    });

    it('require the standard defaults to name the first declared key and its direction', () => {
      expect(sortViolations(sorted([sortBy({ default: 'documentStorage' }), sortOrder()]))).toEqual(
        ['test things_list'],
      );
      expect(sortViolations(sorted([sortBy(), sortOrder({ default: 'asc' })]))).toEqual([
        'test things_list',
      ]);
      expect(
        sortViolations(
          sorted([sortOrder({ default: 'asc' })], { defaultOrder: createdDescending }),
        ),
      ).toEqual(['test things_list']);
      expect(
        sortViolations(
          sorted([sortBy(), sortOrder()], {
            defaultOrder: {
              kind: 'natural',
              name: 'arrival',
              reason: 'the order things arrived in',
            },
            sortBy: backing,
          }),
        ),
      ).toEqual(['test things_list']);
    });

    it('require every key of the declared order in one direction, so sortOrder reverses all of it', () => {
      expect(
        sortViolations(
          sorted([sortOrder()], {
            defaultOrder: {
              kind: 'fields',
              keys: [
                { field: 'createdAt', direction: 'desc' },
                { field: 'id', direction: 'asc' },
              ],
            },
          }),
        ),
      ).toEqual(['test things_list']);
    });

    it('require the sortBy default to be one of its values', () => {
      expect(
        sortViolations(
          sorted([sortBy({ enum: ['documentStorage'] }), sortOrder()], {
            defaultOrder: createdDescending,
            sortBy: { documentStorage: ['usage.documentStorage.used'] },
          }),
        ),
      ).toEqual(['test things_list']);
    });

    it('require enums, with sortOrder exactly asc and desc', () => {
      expect(sortViolations(sorted([sortBy({ enum: undefined }), sortOrder()]))).toEqual([
        'test things_list',
      ]);
      expect(
        sortViolations(sorted([sortBy(), sortOrder({ enum: ['asc', 'desc', 'none'] })])),
      ).toEqual(['test things_list']);
    });

    it('require the UNSUPPORTED_SORT and CURSOR_MISMATCH refusals in the 400 reply', () => {
      expect(sortViolations(sorted([sortBy(), sortOrder()], undefined, {}))).toEqual([
        'test things_list',
      ]);
      expect(
        sortViolations(
          sorted([sortBy(), sortOrder()], undefined, {
            '400': json({ $ref: '#/components/schemas/UnsupportedSort' }),
          }),
        ),
      ).toEqual(['test things_list']);
    });

    it('read the sort refusals from a branch that lists codes, but not from a branch that excludes them', () => {
      const listing = (codes: readonly string[]) => ({
        allOf: [
          { $ref: '#/components/schemas/ErrorBody' },
          { properties: { code: { enum: codes } } },
        ],
      });
      const excluding = {
        allOf: [
          { $ref: '#/components/schemas/ErrorBody' },
          { not: { properties: { code: { enum: ['UNSUPPORTED_SORT', 'CURSOR_MISMATCH'] } } } },
        ],
      };
      const replying = (...branches: unknown[]) =>
        sortViolations(
          sorted([sortBy(), sortOrder()], undefined, { '400': json({ oneOf: branches }) }),
        );
      expect(replying(listing(['UNSUPPORTED_SORT', 'CURSOR_MISMATCH']), excluding)).toEqual([]);
      expect(replying(listing(['UNSUPPORTED_SORT']), excluding)).toEqual(['test things_list']);
    });

    it('refuse the other sort spellings on any list', () => {
      for (const name of ['sort', 'order', 'direction'])
        expect(
          sortViolations(list({ parameters: [cursor, limit(), query(name, { type: 'string' })] })),
          name,
        ).toEqual(['test things_list']);
      expect(
        sortViolations(
          list({ parameters: [cursor, limit(), query('orderId', { type: 'string' })] }),
        ),
      ).toEqual([]);
    });
  });

  describe('list-items', () => {
    const search = (reply: unknown) => ({
      ...declaredOrder,
      operationId: 'things_search',
      responses: { '200': json(reply) },
    });
    const itemsOf = (rule: string) =>
      report([list(), search({ $ref: '#/components/schemas/Answer' })], {
        Answer: page(
          { query: { type: 'string' }, items: { type: 'array' }, truncated: { type: 'boolean' } },
          ['query', 'items'],
        ),
      }).violations.filter((violation) => violation.rule === rule);

    it('pass a list and a search that answer their records as items, with other fields flat beside them', () => {
      expect(itemsOf('list-items')).toEqual([]);
    });

    it('hold a search to the collection rules without requiring pagination', () => {
      expect(report([search(page({ items: { type: 'array' } }, ['items']))]).violations).toEqual(
        [],
      );
      expect(report([search(page({ items: { type: 'array' } }, ['items']))]).lists).toEqual([]);
    });

    it('report a search or list that names its main array anything but items', () => {
      expect(
        violations([
          search(page({ results: { type: 'array' }, query: { type: 'string' } }, ['results'])),
        ]),
      ).toEqual(['list-items test things_search']);
      expect(
        violations([
          list({
            responses: {
              '200': json(page({ backlinks: { type: 'array' }, nextCursor: nullableString })),
            },
          }),
        ]),
      ).toContain(ITEMS);
    });

    it('report an answer that is a bare array, leaves items optional, is not an array, or has no 200 JSON reply', () => {
      const answers = [
        { type: 'array', items: { type: 'object' } },
        page({ items: { type: 'array' } }, []),
        page({ items: { type: 'object' } }, ['items']),
        page({ items: { type: ['array', 'null'] } }, ['items']),
      ];
      for (const answer of answers)
        expect(violations([search(answer)])).toEqual(['list-items test things_search']);
      expect(
        violations([{ ...declaredOrder, operationId: 'things_search', responses: {} }]),
      ).toEqual(['list-items test things_search']);
    });

    it('judge the application/json representation of the 200 reply, whatever other media types declare', () => {
      const items = page({ items: { type: 'array' } }, ['items']);
      const withMedia = (content: Record<string, unknown>) => ({
        ...declaredOrder,
        operationId: 'things_search',
        responses: { '200': { content } },
      });
      expect(
        violations([
          withMedia({
            'application/json': { schema: items },
            'text/csv': { schema: { type: 'string' } },
          }),
        ]),
      ).toEqual([]);
      expect(violations([withMedia({ 'application/xml': { schema: items } })])).toEqual([
        'list-items test things_search',
      ]);
      expect(
        violations([
          withMedia({
            'application/json': { schema: page({ results: { type: 'array' } }, ['results']) },
            'application/xml': { schema: items },
          }),
        ]),
      ).toEqual(['list-items test things_search']);
    });

    it('leave operations that neither list nor search alone', () => {
      expect(
        violations([{ operationId: 'things_get', responses: { '200': json({ type: 'array' }) } }]),
      ).not.toContain('list-items test things_get');
    });
  });

  describe('list-include-total-count', () => {
    const COUNT = 'list-include-total-count test things_list';
    const includeTotalCount = (description = INCLUDE_TOTAL_COUNT_DESCRIPTION) => ({
      name: 'includeTotalCount',
      in: 'query',
      schema: { type: 'boolean', description },
    });
    const totalCount = (fields: Record<string, unknown> = {}) => ({
      type: 'integer',
      minimum: 0,
      description: LIST_TOTAL_COUNT_DESCRIPTION,
      ...fields,
    });
    const counted = (
      parameter: unknown = includeTotalCount(),
      countSchema: unknown = totalCount(),
      required = ['items', 'nextCursor'],
    ) =>
      list({
        parameters: [cursor, limit(), ...(parameter === null ? [] : [parameter])],
        responses: {
          '200': json(
            page(
              {
                items: { type: 'array' },
                nextCursor: nullableString,
                ...(countSchema === null ? {} : { totalCount: countSchema }),
              },
              required,
            ),
          ),
        },
      });
    const countRule = (operation: Record<string, unknown>, excepted: readonly string[] = []) =>
      report([operation], {}, {}, new Set(excepted))
        .violations.filter(({ rule }) => rule === 'list-include-total-count')
        .map(({ rule, location }) => `${rule} ${location}`);

    it('pass a paged list that takes the shared includeTotalCount and answers the shared optional totalCount', () => {
      expect(countRule(counted())).toEqual([]);
      expect(report([counted()], {}, {}, new Set()).uncountedLists).toEqual([]);
    });

    it('report a paged list that declares neither, unless the count exceptions list it', () => {
      expect(countRule(list())).toEqual([COUNT]);
      expect(countRule(list(), ['test things_list'])).toEqual([]);
      expect(report([list()], {}, {}, new Set()).uncountedLists).toEqual(['test things_list']);
    });

    it('report a list that declares only one side, or either side unlike the shared definition, even when excepted', () => {
      const excepted = ['test things_list'];
      for (const operation of [
        counted(includeTotalCount(), null),
        counted(null, totalCount()),
        counted(includeTotalCount('Also return how many.'), totalCount()),
        counted({
          ...includeTotalCount(),
          schema: { type: 'string', description: INCLUDE_TOTAL_COUNT_DESCRIPTION },
        }),
        counted(includeTotalCount(), totalCount({ description: 'How many.' })),
        counted(includeTotalCount(), totalCount({ minimum: 1 })),
        counted(includeTotalCount(), totalCount({ type: ['integer', 'null'] })),
        counted(includeTotalCount(), totalCount(), ['items', 'nextCursor', 'totalCount']),
      ])
        expect(countRule(operation, excepted)).toEqual([COUNT]);
      expect(
        report([counted(includeTotalCount(), null)], {}, {}, new Set()).uncountedLists,
      ).toEqual([]);
    });

    it('leave a list that does not page by cursor to list-paginated', () => {
      expect(countRule(list({ parameters: [limit()] }))).toEqual([]);
      expect(report([list({ parameters: [limit()] })], {}, {}, new Set()).uncountedLists).toEqual(
        [],
      );
    });
  });

  describe('list-has-get', () => {
    const Thing = {
      type: 'object',
      properties: { thingId: { type: 'string' }, name: { type: 'string' } },
      required: ['thingId', 'name'],
    };
    const ref = { $ref: '#/components/schemas/Thing' };
    const records = (item: unknown) =>
      list({
        responses: {
          '200': json(page({ items: { type: 'array', items: item }, nextCursor: nullableString })),
        },
      });
    const get = (reply: unknown) => ({
      operationId: 'things_get',
      responses: { '200': json(reply) },
    });
    const rules = (operations: Record<string, unknown>[]) =>
      report(operations, {
        Thing,
        Other: { ...Thing, properties: { ...Thing.properties, extra: { type: 'string' } } },
      })
        .violations.filter(
          ({ rule }) =>
            rule !== 'list-created-at' &&
            rule !== 'record-has-id' &&
            rule !== 'reply-field-required' &&
            rule !== 'union-kind-discriminator' &&
            rule !== 'reply-union-declared' &&
            rule !== 'union-branch-named',
        )
        .map(({ rule, location }) => `${rule} ${location}`);

    it('pass a list of records whose single get answers exactly its item', () => {
      expect(rules([records(ref), get(ref)])).toEqual([]);
    });

    it('report a list of records with no single get, or one that answers another shape', () => {
      expect(rules([records(ref)])).toEqual(['list-has-get test things_list']);
      expect(rules([records(ref), get({ $ref: '#/components/schemas/Other' })])).toEqual([
        'list-has-get test things_list',
      ]);
    });

    it('judge records under any array of the reply, whose ID is `id` or `…Id`', () => {
      const entries = {
        type: 'object',
        properties: {
          entries: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' } } },
          },
        },
      };
      expect(rules([list({ responses: { '200': json(entries) } })])).toEqual([
        'list-items test things_list',
        'list-paginated test things_list',
        'list-has-get test things_list',
      ]);
    });

    it('report a composed collection of records instead of passing it, and judge a reply that is itself an array', () => {
      const records = {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' } } },
      };
      const nullable = report([
        list({
          responses: {
            '200': json({
              type: 'object',
              properties: { entries: { anyOf: [records, { type: 'null' }] } },
            }),
          },
        }),
      ]).violations.filter(({ rule }) => rule === 'list-has-get');
      expect(nullable).toEqual([
        { rule: 'list-has-get', location: 'test things_list', unevaluated: 'anyOf' },
      ]);
      expect(
        report([list({ responses: { '200': json(records) } })])
          .violations.filter(({ rule }) => rule === 'list-has-get')
          .map(({ location }) => location),
      ).toEqual(['test things_list']);
    });

    it('leave a composed array of plain values alone', () => {
      const reasons = { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] };
      expect(
        report([
          list({
            responses: {
              '200': json(
                page({ items: { type: 'array' }, nextCursor: nullableString, reasons }, [
                  'items',
                  'nextCursor',
                  'reasons',
                ]),
              ),
            },
          }),
        ]).violations,
      ).toEqual([]);
    });

    it('pass composed records named by a component that a single get answers, and report them otherwise', () => {
      const other = { $ref: '#/components/schemas/Other' };
      const either = { $ref: '#/components/schemas/Either' };
      const composed = (operations: Record<string, unknown>[]) =>
        report(operations, {
          Thing,
          Other: { ...Thing, properties: { ...Thing.properties, extra: { type: 'string' } } },
          Either: { oneOf: [ref, other] },
        }).violations.filter(({ rule }) => rule === 'list-has-get');
      const unevaluated = [
        { rule: 'list-has-get', location: 'test things_list', unevaluated: 'oneOf' },
      ];
      expect(composed([records(either), get(either)])).toEqual([]);
      expect(composed([records(either), get({ ...either, description: 'One thing.' })])).toEqual(
        [],
      );
      expect(composed([records(either)])).toEqual(unevaluated);
      expect(composed([records(either), get(ref)])).toEqual(unevaluated);
      expect(composed([records({ oneOf: [ref, other] }), get({ oneOf: [ref, other] })])).toEqual(
        unevaluated,
      );
    });

    it('leave items composed of branches that carry no ID, and report them when a branch does', () => {
      const plain = (name: string) => ({
        type: 'object',
        properties: { [name]: { type: 'string' } },
      });
      expect(rules([records({ oneOf: [plain('tag'), plain('label')] })])).toEqual([]);
      expect(rules([records({ oneOf: [plain('tag'), ref] })])).toEqual([
        'list-has-get test things_list',
      ]);
    });

    it('leave a list whose items carry no ID, as a list computed on each read does', () => {
      expect(rules([records({ type: 'object', properties: { tag: { type: 'string' } } })])).toEqual(
        [],
      );
    });
  });

  describe('no-change-token', () => {
    it('report any operation that takes a changeToken, list or not', () => {
      const token = { name: 'changeToken', in: 'query', schema: { type: 'string' } };
      expect(
        report([
          list({ parameters: [cursor, limit(), token] }),
          { operationId: 'counts_get', parameters: [token], responses: {} },
          { operationId: 'things_get', responses: {} },
        ]).violations.map(({ rule, location }) => `${rule} ${location}`),
      ).toEqual(['no-change-token test counts_get', 'no-change-token test things_list']);
    });
  });

  describe('reading a document', () => {
    const operation = (fields: Record<string, unknown>) => ({
      operationId: 'things_create',
      responses: {},
      ...fields,
    });
    const loose = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'timestamp-rfc3339')
        .map(({ location }) => location);

    const paths = (fields: Record<string, unknown>) => ({
      '/v1/things': { post: operation(fields) },
    });
    const body = (schema: unknown) => paths({ requestBody: json(schema) });

    it('read the parameters a path declares for every operation on it, reusable parameters, request bodies and responses, and replies of every status', () => {
      const seen = { name: 'seenAt', in: 'query', schema: { type: 'integer' } };
      const seenBody = { type: 'object', properties: { seenAt: { type: 'integer' } } };
      expect(
        loose({
          paths: {
            '/v1/things': { parameters: [seen], post: operation({}) },
            '/v1/others': {
              post: operation({
                operationId: 'others_create',
                parameters: [{ $ref: '#/components/parameters/Seen' }],
              }),
              put: operation({
                operationId: 'others_replace',
                requestBody: { $ref: '#/components/requestBodies/Seen' },
              }),
              patch: operation({
                operationId: 'others_update',
                responses: { '200': { $ref: '#/components/responses/Seen' } },
              }),
              delete: operation({
                operationId: 'others_remove',
                responses: { '409': json(seenBody) },
              }),
            },
          },
          components: {
            schemas: {},
            parameters: { Seen: seen },
            requestBodies: { Seen: json(seenBody) },
            responses: { Seen: json(seenBody) },
          },
        }),
      ).toEqual([
        'test field["seenAt"]["others_create"]',
        'test field["seenAt"]["others_remove"]',
        'test field["seenAt"]["others_replace"]',
        'test field["seenAt"]["others_update"]',
        'test field["seenAt"]["things_create"]',
      ]);
    });

    it('refuse a `$ref` that is not a string, is not a `#/components/<kind>/<name>` reference or names no object the components hold, and a path that is a `$ref`, naming where the `$ref` is', () => {
      expect(() =>
        loose({ paths: paths({ parameters: [{ $ref: '#/components/parameters/Key' }] }) }),
      ).toThrow(
        'test things_create at #/paths/~1v1~1things/post/parameters/0 refers to #/components/parameters/Key, which names no component object in the document',
      );
      expect(() =>
        loose({
          paths: paths({ parameters: [{ $ref: '#/components/parameters/constructor' }] }),
          components: { parameters: {} },
        }),
      ).toThrow(
        'refers to #/components/parameters/constructor, which names no component object in the document',
      );
      expect(() =>
        loose({
          paths: paths({ parameters: [{ $ref: '#/components/parameters/Key' }] }),
          components: { parameters: { Key: null } },
        }),
      ).toThrow(
        'refers to #/components/parameters/Key, which names no component object in the document',
      );
      expect(() => loose({ paths: body({ $ref: '#/components/schemas/Missing' }) })).toThrow(
        'refers to #/components/schemas/Missing, which names no component object in the document',
      );
      expect(() =>
        loose({
          paths: {},
          components: {
            schemas: {
              Thing: {
                type: 'object',
                properties: { owner: { $ref: '#/components/schemas/Missing' } },
              },
            },
          },
        }),
      ).toThrow(
        'test #/components/schemas/Thing/properties/owner refers to #/components/schemas/Missing, which names no component object in the document',
      );
      expect(() => loose({ paths: body({ $ref: '#/$defs/Keyed' }) })).toThrow(
        'refers to #/$defs/Keyed, which is not a #/components/<kind>/<name> reference',
      );
      expect(() =>
        loose({ paths: paths({ requestBody: { $ref: 'https://example.com/body.json' } }) }),
      ).toThrow(
        'refers to https://example.com/body.json, which is not a #/components/<kind>/<name>',
      );
      expect(() => loose({ paths: body({ $ref: { path: 'Keyed' } }) })).toThrow(
        'has a $ref that is not a string: {"path":"Keyed"}',
      );
      expect(() =>
        loose({ paths: { '/v1/things': { $ref: '#/components/pathItems/Things' } } }),
      ).toThrow(
        'test #/paths/~1v1~1things is a path written as a $ref to #/components/pathItems/Things, which this check does not read',
      );
    });

    it('refuse a `$ref` to another kind of component where a rule reads a schema, a parameter, a request body or a response', () => {
      const seen = { name: 'seenAt', in: 'query', schema: { type: 'integer' } };
      const components = {
        schemas: { Seen: { type: 'object' } },
        parameters: { Seen: seen },
        requestBodies: { Seen: json({ type: 'object' }) },
        responses: { Seen: json({ type: 'object' }) },
      };
      expect(() =>
        loose({ paths: body({ $ref: '#/components/parameters/Seen' }), components }),
      ).toThrow(
        'test things_create at #/paths/~1v1~1things/post/requestBody/content/application~1json/schema refers to #/components/parameters/Seen, where this check reads only #/components/schemas/<name>',
      );
      expect(() =>
        loose({
          paths: paths({ parameters: [{ $ref: '#/components/schemas/Seen' }] }),
          components,
        }),
      ).toThrow(
        'refers to #/components/schemas/Seen, where this check reads only #/components/parameters/<name>',
      );
      expect(() =>
        loose({
          paths: paths({ requestBody: { $ref: '#/components/responses/Seen' } }),
          components,
        }),
      ).toThrow(
        'refers to #/components/responses/Seen, where this check reads only #/components/requestBodies/<name>',
      );
      expect(() =>
        loose({
          paths: paths({ responses: { '200': { $ref: '#/components/requestBodies/Seen' } } }),
          components,
        }),
      ).toThrow(
        'refers to #/components/requestBodies/Seen, where this check reads only #/components/responses/<name>',
      );
      expect(() =>
        loose({
          paths: {},
          components: {
            ...components,
            parameters: { Seen: { $ref: '#/components/schemas/Seen' } },
          },
        }),
      ).toThrow(
        'test #/components/parameters/Seen refers to #/components/schemas/Seen, where this check reads only #/components/parameters/<name>',
      );
    });

    it('refuse a `$ref` whose chain of components that are themselves `$ref`s leads back to it, schema aliases included', () => {
      expect(() =>
        loose({
          paths: {
            '/v1/things': {
              post: operation({ parameters: [{ $ref: '#/components/parameters/A' }] }),
            },
          },
          components: {
            schemas: {},
            parameters: {
              A: { $ref: '#/components/parameters/B' },
              B: { $ref: '#/components/parameters/A' },
            },
          },
        }),
      ).toThrow(
        'test things_create at #/paths/~1v1~1things/post/parameters/0 refers to #/components/parameters/A, whose chain of references leads back to itself',
      );
      expect(() =>
        loose({
          paths: {},
          components: {
            schemas: {
              A: { $ref: '#/components/schemas/B' },
              B: { $ref: '#/components/schemas/A', description: 'An alias.' },
            },
          },
        }),
      ).toThrow(
        'test #/components/schemas/A refers to #/components/schemas/B, whose chain of references leads back to itself',
      );
    });

    it('check a field or component named `examples`, `example` or `$ref` like any other, and leave only the values of example keywords and reusable examples', () => {
      for (const keyword of ['properties', 'patternProperties', 'dependentSchemas'])
        expect(() =>
          loose({
            paths: body({
              type: 'object',
              [keyword]: { examples: { $ref: '#/components/schemas/Missing' } },
            }),
          }),
        ).toThrow(
          `test things_create at #/paths/~1v1~1things/post/requestBody/content/application~1json/schema/${keyword}/examples refers to #/components/schemas/Missing, which names no component object in the document`,
        );
      expect(() =>
        loose({
          paths: {},
          components: { schemas: { example: { $ref: '#/components/schemas/Missing' } } },
        }),
      ).toThrow(
        'test #/components/schemas/example refers to #/components/schemas/Missing, which names no component object in the document',
      );
      expect(
        loose({
          paths: body({
            type: 'object',
            properties: { $ref: { type: 'string' }, seenAt: { type: 'integer' } },
          }),
        }),
      ).toEqual(['test field["seenAt"]["things_create"]']);
      expect(
        loose({
          paths: paths({
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', examples: [{ $ref: '#/components/schemas/Missing' }] },
                  example: { $ref: 1 },
                },
              },
            },
          }),
          components: { schemas: {}, examples: { Keyed: { value: { $ref: '#/nowhere' } } } },
        }),
      ).toEqual([]);
    });
  });

  describe('get-has-id', () => {
    const answering = (responses: Record<string, unknown>, path = '/v1/things/{thingId}') => ({
      [path]: { get: { operationId: 'things_get', responses } },
    });
    const get = (reply: unknown) => answering({ '200': json(reply) });
    const withId = (properties: Record<string, unknown> = {}, required: string[] = ['id']) => ({
      type: 'object',
      properties: { id: { type: 'string' }, ...properties },
      required,
    });
    const rules = (paths: Record<string, unknown>, schemas: Record<string, unknown> = {}) =>
      reportPaths(paths, schemas)
        .violations.filter(({ rule }) => rule === 'get-has-id')
        .map(({ location, unevaluated }) => `${location}${unevaluated ? ` (${unevaluated})` : ''}`);

    it('pass a get of one resource that answers an object requiring `id`, inline, through a component or on every branch', () => {
      expect(rules(get(withId()))).toEqual([]);
      expect(
        rules(get({ $ref: '#/components/schemas/Thing' }), {
          Thing: withId(),
        }),
      ).toEqual([]);
      expect(
        rules(
          get({
            oneOf: [
              withId({ kind: { const: 'file' } }),
              { type: 'null' },
              withId({ kind: { const: 'folder' } }),
            ],
          }),
        ),
      ).toEqual([]);
    });

    it('read a union marked open or closed as the union it is', () => {
      for (const marker of ['x-openknowledge-open-union', 'x-openknowledge-closed-union']) {
        const branches = [
          withId({ kind: { const: 'file' } }),
          withId({ kind: { const: 'folder' } }),
        ];
        expect(rules(get({ oneOf: branches, [marker]: true }))).toEqual([]);
        expect(
          rules(get({ oneOf: [...branches, { type: 'object', properties: {} }], [marker]: true })),
        ).toEqual(['test things_get']);
      }
    });

    it('report a get of one resource that names it by `…Id`, leaves `id` optional, has a branch without it, or may answer something other than an object', () => {
      const named = {
        type: 'object',
        properties: { thingId: { type: 'string' } },
        required: ['thingId'],
      };
      expect(rules(get(named))).toEqual(['test things_get']);
      expect(rules(get(withId({}, [])))).toEqual(['test things_get']);
      expect(rules(get({ anyOf: [withId(), named] }))).toEqual(['test things_get']);
      expect(rules(get({ ...withId(), type: ['object', 'string'] }))).toEqual(['test things_get']);
    });

    it('report a get of one resource whose `200` publishes no JSON body', () => {
      expect(rules(answering({ '200': { description: 'OK' } }))).toEqual(['test things_get']);
      expect(rules(answering({ '201': json(withId()) }))).toEqual(['test things_get']);
      expect(
        rules(answering({ '200': { content: { 'application/xml': { schema: withId() } } } })),
      ).toEqual(['test things_get']);
    });

    it('judge the branches of a union that names its discriminator', () => {
      const union = (branches: unknown[]) => ({
        oneOf: branches,
        discriminator: { propertyName: 'kind' },
      });
      expect(
        rules(
          get(union([withId({ kind: { const: 'file' } }), withId({ kind: { const: 'folder' } })])),
        ),
      ).toEqual([]);
      expect(
        rules(
          get(
            union([
              withId({ kind: { const: 'file' } }),
              { type: 'object', properties: { kind: { const: 'folder' } }, required: ['kind'] },
            ]),
          ),
        ),
      ).toEqual(['test things_get']);
    });

    it('report a union with fields declared beside it rather than judge its branches', () => {
      expect(
        rules(get({ ...withId(), oneOf: [{ properties: { kind: { const: 'file' } } }] })),
      ).toEqual(['test things_get (type and properties and required beside oneOf)']);
    });

    it('report an allOf branch, or a $ref with a keyword beside it, rather than judge it', () => {
      expect(rules(get({ allOf: [withId()] }))).toEqual(['test things_get (allOf)']);
      expect(
        rules(get({ $ref: '#/components/schemas/Thing', required: ['id'] }), { Thing: withId() }),
      ).toEqual(['test things_get (a $ref with required beside it)']);
    });

    it('leave a get whose path ends in a fixed segment, and an operation at a resource path that is not a get', () => {
      expect(
        rules({
          '/v1/things/{thingId}/settings': {
            get: { operationId: 'things_settings_get', responses: { '200': json({}) } },
          },
          '/v1/things/{thingId}': {
            patch: { operationId: 'things_update', responses: { '200': json({}) } },
          },
        }),
      ).toEqual([]);
    });
  });

  describe('record-has-id', () => {
    const named = (own: string, fields: Record<string, unknown> = {}, required = [own]) => ({
      type: 'object',
      properties: { [own]: { type: 'string' }, ...fields },
      required,
    });
    const withId = (own: string, fields: Record<string, unknown> = {}) =>
      named(own, { id: { type: 'string' }, ...fields }, ['id', own]);
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const listing = (items: unknown, operationId = 'things_list') => ({
      operationId,
      responses: {
        '200': json(page({ items: { type: 'array', items }, nextCursor: nullableString })),
      },
    });
    const rules = (paths: Record<string, unknown>, schemas: Record<string, unknown> = {}) =>
      reportPaths(paths, schemas)
        .violations.filter(({ rule }) => rule === 'record-has-id')
        .map(({ location }) => location);

    it('report a record a read lists that names itself by `<name>Id` and carries no `id`, under the component that declares it', () => {
      expect(
        rules({ '/v1/things': { get: listing(ref('Thing')) } }, { Thing: named('thingId') }),
      ).toEqual(['test record["thingId"]["Thing"]']);
    });

    it('pass the same record once `id` sits beside its named ID, and report it while that `id` is optional', () => {
      expect(
        rules({ '/v1/things': { get: listing(ref('Thing')) } }, { Thing: withId('thingId') }),
      ).toEqual([]);
      expect(
        rules(
          { '/v1/things': { get: listing(ref('Thing')) } },
          { Thing: named('thingId', { id: { type: 'string' } }) },
        ),
      ).toEqual(['test record["thingId"]["Thing"]']);
    });

    it('leave a field that points at another resource, however the record is reached', () => {
      expect(
        rules(
          { '/v1/things': { get: listing(ref('Thing')) } },
          {
            Thing: named('ownerId', {
              brainId: { type: 'string' },
              workspaceId: { type: 'string' },
            }),
          },
        ),
      ).toEqual([]);
    });

    it('leave a record only a write answers, and check one an action answers when its effect is read', () => {
      const answering = (method: string, effect: string) => ({
        '/v1/things': {
          [method]: {
            operationId: 'things_create',
            'x-openknowledge': { effect },
            responses: { '200': json(ref('Thing')) },
          },
        },
      });
      const schemas = { Thing: named('thingId') };
      expect(rules(answering('post', 'create'), schemas)).toEqual([]);
      expect(rules(answering('put', 'update'), schemas)).toEqual([]);
      expect(rules(answering('post', 'read'), schemas)).toEqual([
        'test record["thingId"]["Thing"]',
      ]);
    });

    it('name a record by any trailing words of its component name, up to a `With` that qualifies it', () => {
      expect(
        rules(
          {
            '/v1/threads': {
              get: {
                operationId: 'threads_get',
                responses: {
                  '200': json({
                    type: 'object',
                    properties: {
                      a: ref('CommentThread'),
                      b: ref('CommentThreadWithPassage'),
                      c: ref('ThreadPassage'),
                    },
                  }),
                },
              },
            },
          },
          {
            CommentThread: named('threadId'),
            CommentThreadWithPassage: named('commentThreadId'),
            ThreadPassage: named('threadId'),
          },
        ),
      ).toEqual([
        'test record["commentThreadId"]["CommentThreadWithPassage"]',
        'test record["threadId"]["CommentThread"]',
      ]);
    });

    it('name an inline listed record by the singular of the list’s resource, at the place it is declared', () => {
      expect(
        rules({
          '/v1/brains': {
            get: listing(named('brainId', { owner: named('ownerId') }), 'local_brains_list'),
          },
          '/v1/categories': { get: listing(named('categoryId'), 'categories_list') },
        }),
      ).toEqual([
        'test record["brainId"]["local_brains_list"]["properties/items/items"]',
        'test record["categoryId"]["categories_list"]["properties/items/items"]',
      ]);
    });

    it('leave a nested record under another property unnamed, even when it names the list’s own ID', () => {
      expect(
        rules({
          '/v1/brains': {
            get: listing(withId('brainId', { owner: named('brainId') }), 'local_brains_list'),
          },
        }),
      ).toEqual([]);
    });

    it('keep the list’s name for inline rows inside a referenced page', () => {
      expect(
        rules(
          {
            '/v1/brains': {
              get: { operationId: 'local_brains_list', responses: { '200': json(ref('Page')) } },
            },
          },
          {
            Page: page({
              items: { type: 'array', items: named('brainId') },
              nextCursor: nullableString,
            }),
          },
        ),
      ).toEqual(['test record["brainId"]["local_brains_list"]["properties/items/items"]']);
    });

    it('check a record with an items array of its own, and a child record moved into an allOf conjunct', () => {
      expect(
        rules(
          {
            '/v1/things/{thingId}': {
              get: { operationId: 'things_get', responses: { '200': json(ref('Thing')) } },
            },
          },
          {
            Thing: named('thingId', { items: { type: 'array', items: ref('Message') } }),
            Message: withId('messageId'),
          },
        ),
      ).toEqual(['test record["thingId"]["Thing"]']);
      expect(
        rules(
          {
            '/v1/things/{thingId}': {
              get: { operationId: 'things_get', responses: { '200': json(ref('Thing')) } },
            },
          },
          {
            Thing: {
              type: 'object',
              properties: { id: { type: 'string' }, thingId: { type: 'string' } },
              required: ['id', 'thingId'],
              allOf: [
                {
                  type: 'object',
                  properties: { messages: { type: 'array', items: ref('Message') } },
                },
              ],
            },
            Message: named('messageId'),
          },
        ),
      ).toEqual(['test record["messageId"]["Message"]']);
    });

    it('agree on a compliant record composed with allOf, and report it once id is no longer required', () => {
      const composed = (required: readonly string[]) => ({
        type: 'object',
        properties: {
          messages: { type: 'array', items: named('body') },
        },
        anyOf: [
          {
            type: 'object',
            properties: { thingId: { type: 'string' }, id: { type: 'string' } },
            required,
          },
        ],
      });
      const listing = (required: readonly string[]) =>
        rules({
          '/v1/things': {
            get: {
              operationId: 'things_list',
              responses: {
                '200': json(
                  page({
                    items: { type: 'array', items: composed(required) },
                    nextCursor: nullableString,
                  }),
                ),
              },
            },
          },
        });
      expect(listing(['id', 'thingId'])).toEqual([]);
      expect(listing(['thingId'])).toEqual([
        'test record["thingId"]["things_list"]["properties/items/items/anyOf/0"]',
      ]);
    });

    it('judge a union branch together with the fields its enclosing record declares', () => {
      expect(
        rules({
          '/v1/things/{thingId}': {
            get: {
              operationId: 'things_get',
              responses: {
                '200': json({
                  type: 'object',
                  properties: { id: { type: 'string' }, thingId: { type: 'string' } },
                  required: ['id', 'thingId'],
                  oneOf: [{ type: 'object', properties: { thingId: { type: 'string' } } }],
                }),
              },
            },
          },
        }),
      ).toEqual([]);
    });

    it('name a record through an alias of an alias by the component that declares it', () => {
      expect(
        rules(
          {
            '/v1/files': {
              get: {
                operationId: 'files_list',
                responses: {
                  '200': json(
                    page({
                      items: { type: 'array', items: ref('PendingAlias') },
                      nextCursor: nullableString,
                    }),
                  ),
                },
              },
            },
          },
          {
            PendingAlias: ref('UploadRequestPending'),
            UploadRequestPending: named('requestId'),
          },
        ),
      ).toEqual(['test record["requestId"]["UploadRequestPending"]']);
    });

    it('absorb the fields of allOf conjuncts, so a conjunct id that is not required still reports the record', () => {
      expect(
        rules({
          '/v1/things': {
            get: {
              operationId: 'things_list',
              responses: {
                '200': json(
                  page({
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        allOf: [
                          { properties: { thingId: { type: 'string' } } },
                          { properties: { id: { type: 'string' } }, required: ['thingId'] },
                        ],
                      },
                    },
                    nextCursor: nullableString,
                  }),
                ),
              },
            },
          },
        }),
      ).toEqual(['test record["thingId"]["things_list"]["properties/items/items"]']);
    });

    it('follow a component alias to the component that declares the page rows', () => {
      expect(
        rules(
          {
            '/v1/brains': {
              get: {
                operationId: 'local_brains_list',
                responses: { '200': json(ref('PageAlias')) },
              },
            },
          },
          {
            PageAlias: ref('Page'),
            Page: page({
              items: { type: 'array', items: named('brainId') },
              nextCursor: nullableString,
            }),
          },
        ),
      ).toEqual(['test record["brainId"]["local_brains_list"]["properties/items/items"]']);
    });

    it('report two inline records that carry the same ID field at their own places', () => {
      expect(
        rules({
          '/v1/things/{thingId}': {
            get: {
              operationId: 'things_get',
              responses: {
                '200': json({
                  oneOf: [
                    named('thingId', { requestId: { type: 'string' } }),
                    named('thingId', { requestId: { type: 'string' } }),
                  ],
                }),
              },
            },
          },
        }),
      ).toEqual([
        'test record["thingId"]["things_get"]["oneOf/0"]',
        'test record["thingId"]["things_get"]["oneOf/1"]',
      ]);
    });

    it('name rows of another array by its property, and judge a record composed with allOf once', () => {
      expect(
        rules({
          '/v1/things/{thingId}': {
            get: {
              operationId: 'things_get',
              responses: {
                '200': json({
                  type: 'object',
                  properties: {
                    things: {
                      type: 'array',
                      items: {
                        type: 'object',
                        allOf: [
                          { properties: { thingId: { type: 'string' } } },
                          { properties: { id: { type: 'string' } }, required: ['id', 'thingId'] },
                        ],
                      },
                    },
                  },
                }),
              },
            },
          },
        }),
      ).toEqual([]);
    });

    it('check records nested in a record and every branch of a union, at any depth', () => {
      expect(
        rules(
          {
            '/v1/things/{thingId}': {
              get: { operationId: 'things_get', responses: { '200': json(ref('Thing')) } },
            },
          },
          {
            Thing: withId('thingId', {
              messages: { type: 'array', items: ref('Message') },
              actor: { oneOf: [ref('User'), { type: 'null' }] },
            }),
            Message: named('messageId'),
            User: named('userId'),
          },
        ),
      ).toEqual(['test record["messageId"]["Message"]', 'test record["userId"]["User"]']);
    });
  });

  describe('get-has-list and include-on-list-and-get', () => {
    const Thing = {
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' } },
      required: ['id', 'name'],
    };
    const thing = { $ref: '#/components/schemas/Thing' };
    const include = (name: string) => ({ name, in: 'query', schema: { type: 'boolean' } });
    const listing = (operationId: string, item: unknown, parameters: unknown[] = []) => ({
      operationId,
      parameters,
      responses: {
        '200': json(page({ items: { type: 'array', items: item }, nextCursor: nullableString })),
      },
    });
    const reading = (operationId: string, reply: unknown, parameters: unknown[] = []) => ({
      operationId,
      parameters,
      responses: { '200': json(reply) },
    });
    const Found = {
      type: 'object',
      properties: { id: { type: 'string' }, score: { type: 'number' } },
      required: ['id', 'score'],
    };
    const Loose = { type: 'object', properties: { id: { type: 'string' } } };
    const rules = (paths: Record<string, unknown>) =>
      reportPaths(paths, {
        Thing,
        Other: { ...Thing, properties: { ...Thing.properties, content: { type: 'string' } } },
        Alias: thing,
        Found,
        Loose,
      })
        .violations.filter(
          ({ rule }) => rule === 'get-has-list' || rule === 'include-on-list-and-get',
        )
        .map(({ rule, location }) => `${rule} ${location}`);

    it('pass a get whose record a list carries exactly, wherever that list lives, through a component, an alias of it or inline', () => {
      expect(
        rules({
          '/v1/things': { get: listing('things_list', thing) },
          '/v1/rooms/{roomId}/things/{thingId}': { get: reading('rooms_things_get', thing) },
          '/v1/desks/{deskId}': {
            get: reading('desks_get', { $ref: '#/components/schemas/Alias' }),
          },
          '/v1/inline/{thingId}': { get: reading('inline_get', Thing) },
        }),
      ).toEqual([]);
    });

    it('count a list served by POST, and no GET whose name is not a list', () => {
      expect(
        rules({
          '/v1/search': { post: listing('search_list', { $ref: '#/components/schemas/Found' }) },
          '/v1/found/{foundId}': {
            get: reading('found_get', { $ref: '#/components/schemas/Found' }),
          },
          '/v1/usage': {
            get: reading('usage_get', page({ items: { type: 'array', items: Loose } })),
          },
          '/v1/usage/{itemId}': { get: reading('usage_items_get', Loose) },
        }),
      ).toEqual(['get-has-list test usage_items_get']);
    });

    it('report a get whose record no list carries, or that publishes no reply schema', () => {
      expect(
        rules({
          '/v1/things/{thingId}': { get: reading('things_get', thing) },
          '/v1/rooms': { get: listing('rooms_list', thing) },
          '/v1/rooms/{roomId}': {
            get: reading('rooms_get', { $ref: '#/components/schemas/Other' }),
          },
          '/v1/doors/{doorId}': {
            get: { operationId: 'doors_get', responses: { '200': { description: 'OK' } } },
          },
        }),
      ).toEqual(['get-has-list test doors_get', 'get-has-list test rooms_get']);
    });

    it('keep a constraint written beside a reference, so a list item that narrows a component is another record than the component', () => {
      const narrowed = { $ref: '#/components/schemas/Loose', required: ['id'] };
      expect(
        rules({
          '/v1/things': { get: listing('things_list', narrowed) },
          '/v1/things/{thingId}': {
            get: reading('things_get', { $ref: '#/components/schemas/Loose' }),
          },
          '/v1/rooms': { get: listing('rooms_list', narrowed) },
          '/v1/rooms/{roomId}': { get: reading('rooms_get', narrowed) },
        }),
      ).toEqual(['get-has-list test things_get']);
    });

    it('leave a get whose path ends in a fixed segment', () => {
      expect(
        rules({ '/v1/things/{thingId}/settings': { get: reading('things_settings_get', {}) } }),
      ).toEqual([]);
    });

    it('report each include parameter a get and every list carrying its record do not share, under the operation that lacks it, and leave includeTotalCount to the list', () => {
      expect(
        rules({
          '/v1/things': {
            get: listing('things_list', thing, [
              include('includeUsage'),
              include('includeTotalCount'),
            ]),
          },
          '/v1/rooms/{roomId}/things': {
            get: listing('rooms_things_list', thing, [
              include('includeUsage'),
              include('includeArchived'),
              include('includeHidden'),
            ]),
          },
          '/v1/things/{thingId}': {
            parameters: [include('includeOwners')],
            get: reading('things_get', thing, [include('includeUsage')]),
          },
        }),
      ).toEqual([
        'include-on-list-and-get test include["includeArchived"]["things_get"]',
        'include-on-list-and-get test include["includeHidden"]["things_get"]',
        'include-on-list-and-get test include["includeOwners"]["rooms_things_list"]',
        'include-on-list-and-get test include["includeOwners"]["things_list"]',
      ]);
    });

    it('report includeTotalCount on a get of one resource, which has no total to add', () => {
      expect(
        rules({
          '/v1/things': { get: listing('things_list', thing, [include('includeTotalCount')]) },
          '/v1/things/{thingId}': {
            get: reading('things_get', thing, [include('includeTotalCount')]),
          },
        }),
      ).toEqual(['include-on-list-and-get test include["includeTotalCount"]["things_get"]']);
    });
  });

  describe('path-id-has-get', () => {
    const rules = (paths: Record<string, unknown>) =>
      reportPaths(paths)
        .violations.filter(({ rule }) => rule === 'path-id-has-get')
        .map(({ location }) => location);
    const serving = (...methods: string[]) =>
      Object.fromEntries(
        methods.map((method) => [method, { operationId: `things_${method}`, responses: {} }]),
      );

    it('pass every ID a path names when a `GET` serves the path that ends with it, whatever the parameter is called there', () => {
      expect(
        rules({
          '/v1/things/{thingId}': serving('get', 'patch'),
          '/v1/things/{id}/parts': serving('get'),
          '/v1/things/{thingId}/parts/{partId}': serving('get', 'delete'),
        }),
      ).toEqual([]);
    });

    it('report each path that ends in an ID no `GET` reads, once, as the first path in sorted order names it', () => {
      expect(
        rules({
          '/v1/things/{thingId}': serving('patch', 'delete'),
          '/v1/things/{thingId}/restore': serving('post'),
          '/v1/rooms/{roomId}/doors/{doorId}/open': serving('post'),
          '/v1/rooms/{id}/doors': serving('get'),
        }),
      ).toEqual([
        'test path:/v1/rooms/{id}',
        'test path:/v1/rooms/{roomId}/doors/{doorId}',
        'test path:/v1/things/{thingId}',
      ]);
    });
  });

  describe('timestamp rules', () => {
    const dateTime = { type: 'string', format: 'date-time' };
    const loose = (schemas: Record<string, unknown>) => {
      const found = report([], schemas).violations;
      const of = (rule: string) =>
        found.filter((violation) => violation.rule === rule).map(({ location }) => location);
      return { names: of('timestamp-at-name'), formats: of('timestamp-rfc3339') };
    };
    const fields = (properties: Record<string, unknown>) =>
      loose({ Thing: { type: 'object', properties } });
    const at = (...names: string[]) => names.map((name) => `test field["${name}"]["Thing"]`);

    it('pass a time named `…At` and published as a string with `format: date-time`, nullable or not, and leave fields that hold no time', () => {
      expect(
        fields({
          createdAt: dateTime,
          endedAt: { anyOf: [dateTime, { type: 'null' }] },
          seenAt: { anyOf: [dateTime, { type: ['null'] }] },
          removedAt: { type: ['string', 'null'], format: 'date-time' },
          name: { type: 'string' },
          count: { type: 'integer' },
        }),
      ).toEqual({ names: [], formats: [] });
    });

    it('report a time not named `…At` in camel case or named with `Iso`, known by its format or by its name', () => {
      expect(
        fields({
          createdAtIso: dateTime,
          createdIsoAt: dateTime,
          createdISODate: dateTime,
          visibleUntil: dateTime,
          created_at: dateTime,
          last_seenAt: { type: 'integer' },
          timestamp: dateTime,
          lastTs: { type: 'integer' },
          lastTimestamp: { type: 'integer' },
        }).names,
      ).toEqual(
        at(
          'createdAtIso',
          'createdISODate',
          'createdIsoAt',
          'created_at',
          'lastTimestamp',
          'lastTs',
          'last_seenAt',
          'timestamp',
          'visibleUntil',
        ),
      );
    });

    it('know a time by a last word such as `Date` or `Time`, or by a unit after a time word, whatever its type', () => {
      expect(
        fields({
          createdDate: { type: 'string' },
          publishTime: { type: 'integer' },
          created_date: { type: 'string' },
          date: { type: 'string' },
          lastTS: { type: 'integer' },
          created_datetime: { type: 'string' },
          createdAtMs: { type: 'integer' },
          updatedMillis: { type: 'integer' },
          createdSeconds: { type: 'integer' },
          editedSecs: { type: 'integer' },
        }).names,
      ).toEqual(
        at(
          'createdAtMs',
          'createdDate',
          'createdSeconds',
          'created_date',
          'created_datetime',
          'date',
          'editedSecs',
          'lastTS',
          'publishTime',
          'updatedMillis',
        ),
      );
    });

    it('know a string under a name ending in a change word, such as the `modified` of the internal document listing, as a time, and a boolean or count of that name as none', () => {
      const changed = [
        'firstCreated',
        'lastEdited',
        'lastModified',
        'lastUpdated',
        'linkExpires',
        'modified',
        'published',
        'softDeleted',
        'tokenExpired',
      ];
      expect(
        fields({
          modified: { type: 'string' },
          lastModified: { type: ['string', 'null'] },
          published: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          firstCreated: { type: 'string' },
          lastUpdated: { type: 'string' },
          softDeleted: { type: 'string' },
          lastEdited: { type: 'string' },
          linkExpires: { type: 'string' },
          tokenExpired: { type: 'string' },
          created: { type: 'boolean' },
          deleted: { type: 'integer' },
          updated: { type: 'boolean' },
        }),
      ).toEqual({
        names: at(...changed),
        formats: at(...changed),
      });
    });

    it('leave a name whose last word is no time word, even with one inside it, and a duration named by its unit', () => {
      expect(
        fields({
          timeZone: { type: 'string' },
          dateFormat: { type: 'string' },
          timeout: { type: 'integer' },
          elapsedMs: { type: 'number' },
          retryAfterSeconds: { type: 'integer' },
          expiresInSeconds: { type: 'integer' },
          createdBy: { type: 'string' },
          runtimeVersion: { type: 'string' },
          chat: { type: 'string' },
          since: { type: 'string' },
        }),
      ).toEqual({ names: [], formats: [] });
    });

    it('report a time that is not a string with `format: date-time`, such as Unix milliseconds or a plain string', () => {
      expect(
        fields({
          createdAt: { type: 'integer' },
          updatedAt: { type: 'string' },
          expiresAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          sharedAt: { type: ['string', 'integer'], format: 'date-time' },
          last_seenAt: { type: 'integer' },
          timestamp: { type: 'string' },
        }).formats,
      ).toEqual(at('createdAt', 'expiresAt', 'last_seenAt', 'sharedAt', 'timestamp', 'updatedAt'));
    });

    it('report a loose time under the schema or operation that declares it, so a conforming use of the same name elsewhere stays out', () => {
      const comments = {
        operationId: 'comments_get',
        responses: { '200': json({ $ref: '#/components/schemas/Comment' }) },
      };
      expect(
        report([comments], {
          Invitation: { type: 'object', properties: { createdAt: dateTime } },
          Comment: { type: 'object', properties: { createdAt: { type: 'integer' } } },
        })
          .violations.filter(({ rule }) => rule === 'timestamp-rfc3339')
          .map(({ location }) => location),
      ).toEqual(['test field["createdAt"]["Comment"]']);
      const inline = report([
        {
          operationId: 'things_list',
          responses: {
            '200': json({ type: 'object', properties: { seenAt: { type: 'integer' } } }),
          },
        },
      ]).violations.filter(({ rule }) => rule === 'timestamp-rfc3339');
      expect(inline.map(({ location }) => location)).toEqual([
        'test field["seenAt"]["things_list"]',
      ]);
    });

    it('leave a field that a condition only tests', () => {
      expect(
        loose({
          Thing: {
            type: 'object',
            properties: { createdAt: dateTime },
            if: { properties: { createdAt: { const: '2026-01-01T00:00:00Z' } } },
          },
        }),
      ).toEqual({ names: [], formats: [] });
    });

    it('read fields declared beside a $ref and inside a conditional `else`, under the schema that declares them', () => {
      expect(
        loose({
          Base: { type: 'object', properties: { createdAt: dateTime } },
          Thing: {
            $ref: '#/components/schemas/Base',
            properties: { seenAt: { type: 'integer' } },
            if: { type: 'object' },
            else: { properties: { readAt: { type: 'integer' } } },
          },
        }).formats,
      ).toEqual(at('readAt', 'seenAt'));
    });

    it('read fields under every keyword that applies a schema to the value or its items, and not under `propertyNames`, which tests only names', () => {
      const declaring = (name: string) => ({ properties: { [name]: { type: 'integer' } } });
      const under = (keyword: string, schema: unknown) => ({ [keyword]: schema });
      expect(
        loose({
          Thing: {
            type: 'object',
            if: { type: 'object' },
            ...under('then', declaring('thenAt')),
            prefixItems: [declaring('prefixAt')],
            contains: declaring('containsAt'),
            unevaluatedItems: declaring('unevaluatedItemsAt'),
            patternProperties: { '^x-': declaring('patternAt') },
            dependentSchemas: { kind: declaring('dependentAt') },
            unevaluatedProperties: declaring('unevaluatedPropertiesAt'),
            propertyNames: declaring('nameAt'),
          },
        }).formats,
      ).toEqual(
        at(
          'containsAt',
          'dependentAt',
          'patternAt',
          'prefixAt',
          'thenAt',
          'unevaluatedItemsAt',
          'unevaluatedPropertiesAt',
        ),
      );
    });
  });

  describe('list-created-at and list-updated-at', () => {
    const records = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      json(
        page({
          items: { type: 'array', items: { type: 'object', properties } },
          nextCursor: nullableString,
          ...extra,
        }),
      );
    const things = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      '/v1/things': { get: list({ responses: { '200': records(properties, extra) } }) },
    });
    const patch = (path: string) => ({
      [path]: { patch: { operationId: 'patched_update', responses: {} } },
    });
    const rules = (paths: Record<string, unknown>) =>
      reportPaths(paths)
        .violations.filter(({ rule }) => rule === 'list-created-at' || rule === 'list-updated-at')
        .map(
          ({ rule, location, unevaluated }) =>
            `${rule} ${location}${unevaluated ? ` (${unevaluated})` : ''}`,
        );
    const id = { type: 'string' };
    const time = { type: 'string', format: 'date-time' };
    const deliveries = {
      type: 'array',
      items: { type: 'object', properties: { deliveryId: id, createdAt: time } },
    };

    it('pass records that carry `createdAt`, and `updatedAt` too under `items` where a PATCH sits one parameter below the list', () => {
      expect(rules(things({ id, createdAt: time }))).toEqual([]);
      expect(
        rules({
          ...things({ id, createdAt: time, updatedAt: time }, { deliveries }),
          ...patch('/v1/things/{thingId}'),
        }),
      ).toEqual([]);
    });

    it('report records without `createdAt`, and under its own rule records under `items` of a list with a PATCH below it that lack `updatedAt`', () => {
      expect(rules(things({ thingId: id, sharedAt: time }))).toEqual([
        'list-created-at test things_list',
      ]);
      expect(
        rules({ ...things({ id, createdAt: time }), ...patch('/v1/things/{thingId}') }),
      ).toEqual(['list-updated-at test things_list']);
      expect(
        rules(
          things(
            { id, createdAt: time },
            {
              deliveries: {
                type: 'array',
                items: { type: 'object', properties: { deliveryId: id } },
              },
            },
          ),
        ),
      ).toEqual(['list-created-at test things_list']);
    });

    it('judge the records of a reply that is itself an array, for `createdAt` and, with a PATCH below the list, `updatedAt`', () => {
      const array = (properties: Record<string, unknown>) => ({
        '/v1/things': {
          get: list({
            responses: { '200': json({ type: 'array', items: { type: 'object', properties } }) },
          }),
        },
      });
      const below = patch('/v1/things/{thingId}');
      expect(rules(array({ id }))).toEqual(['list-created-at test things_list']);
      expect(rules({ ...array({ id, createdAt: time }), ...below })).toEqual([
        'list-updated-at test things_list',
      ]);
      expect(rules({ ...array({ id, createdAt: time, updatedAt: time }), ...below })).toEqual([]);
    });

    it('judge each branch of records that are an anyOf or oneOf, skipping a branch with no ID', () => {
      const kinds = (second: Record<string, unknown>) =>
        things(
          {},
          {
            items: {
              type: 'array',
              items: {
                anyOf: [
                  { type: 'object', properties: { id, createdAt: time } },
                  { type: 'object', properties: second },
                ],
              },
            },
          },
        );
      expect(rules(kinds({ id, createdAt: time }))).toEqual([]);
      expect(rules(kinds({ tag: { type: 'string' } }))).toEqual([]);
      expect(rules(kinds({ id }))).toEqual(['list-created-at test things_list']);
    });

    it('report records whose ID sits beside their union rather than judge the branches', () => {
      expect(
        rules(
          things(
            {},
            {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { id },
                  anyOf: [{ properties: { kind: { const: 'file' } } }],
                },
              },
            },
          ),
        ),
      ).toEqual(['list-created-at test things_list (type and properties beside anyOf)']);
    });

    it('report a form it does not evaluate in any collection, even after another collection already fails', () => {
      expect(
        rules(
          things(
            { id },
            {
              deliveries: {
                type: 'array',
                items: { allOf: [{ type: 'object', properties: { deliveryId: id } }] },
              },
            },
          ),
        ),
      ).toEqual(['list-created-at test things_list (allOf)']);
    });

    it('require no `updatedAt` for a PATCH that is not one parameter below the list, and leave records that carry no ID', () => {
      expect(
        rules({
          ...things({ id, createdAt: time }),
          ...patch('/v1/things/{thingId}/settings'),
          ...patch('/v1/others/{otherId}'),
        }),
      ).toEqual([]);
      expect(rules(things({ tag: { type: 'string' } }))).toEqual([]);
    });
  });

  describe('no-deprecation-notes', () => {
    const notes = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'no-deprecation-notes')
        .map(({ location }) => location);

    it('report a description or summary anywhere that uses a listed phrase, in any case, once per phrase and declaration', () => {
      expect(
        notes({
          info: { description: 'Accepted for older clients and ignored.' },
          tags: [{ name: 'Brains', description: 'The earlier form names the same brain.' }],
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                summary: 'List things; an option is retired.',
                responses: {},
              },
            },
          },
          components: {
            schemas: {
              Brain: {
                type: 'object',
                description: 'A brain.',
                properties: {
                  brainId: {
                    type: 'string',
                    description:
                      'Prefixed `brn_` ID, or a UUID for a brain created before prefixed IDs.',
                  },
                  docId: {
                    type: 'string',
                    description: 'Or a UUID for a document created before prefixed IDs.',
                  },
                },
              },
              Folder: {
                type: 'object',
                description: 'Or a UUID for a folder created before prefixed IDs.',
              },
            },
          },
        }),
      ).toEqual([
        'test text["created before prefixed IDs"]["Brain"]',
        'test text["created before prefixed IDs"]["Folder"]',
        'test text["older clients"]["info"]',
        'test text["retired"]["things_list"]',
        'test text["the earlier form"]["tag:Brains"]',
      ]);
    });

    it('leave `deprecated` and `x-sunset` markers, the product saying old or older, a sentence about an earlier release that uses no listed phrase, and a phrase inside an example', () => {
      expect(
        notes({
          info: {
            description:
              'An operation is removed only after an earlier release marked it `deprecated`.',
          },
          paths: {
            '/v1/things': {
              post: {
                operationId: 'things_move',
                description: 'Each document that moved, with its old and new name.',
                deprecated: true,
                parameters: [
                  { name: 'source', in: 'query', deprecated: true, schema: { type: 'string' } },
                ],
                requestBody: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        description: 'An older version of the file.',
                        properties: { mode: { type: 'string', 'x-sunset': '2026-12-31' } },
                      },
                      examples: { default: { value: { description: 'legacy' } } },
                    },
                  },
                },
                responses: {},
              },
            },
          },
          components: {
            schemas: {},
            examples: { Thing: { value: { description: 'A legacy thing.' } } },
          },
        }),
      ).toEqual([]);
    });

    it('read the description of a field named `examples`, and not the values of reusable examples', () => {
      expect(
        notes({
          paths: {},
          components: {
            schemas: {
              Thing: {
                type: 'object',
                properties: {
                  examples: { type: 'array', description: 'Samples kept for compatibility.' },
                },
              },
            },
            examples: { Thing: { value: { description: 'A legacy thing.' } } },
          },
        }),
      ).toEqual(['test text["for compatibility"]["Thing"]']);
    });
  });

  describe('no-internal-machinery', () => {
    const machinery = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'no-internal-machinery')
        .map(({ location, reachedBy }) => ({ location, reachedBy }));
    const json = (ref: string) => ({
      content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } },
    });

    it('report each internal term by the JSON pointer of the text that names it, in any case and with a space, hyphen or nothing between its words', () => {
      expect(
        machinery({
          info: { description: 'The OpenFGA model decides.' },
          tags: [{ name: 'Usage', description: 'As the control-plane last counted.' }],
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                summary: 'List things from the Durable Objects.',
                responses: {},
              },
            },
          },
          components: {
            schemas: {
              Thing: {
                type: 'object',
                description: 'Kept in SQLite, then in R2.',
                properties: {
                  examples: { type: 'string', description: 'Written by the controlplane outbox.' },
                  links: {
                    type: 'string',
                    description: 'Answers once the link tables backfilled.',
                  },
                },
              },
            },
          },
        }).map(({ location }) => location),
      ).toEqual([
        'test internal["Durable Object"]["#/paths/~1v1~1things/get/summary"]',
        'test internal["OpenFGA"]["#/info/description"]',
        'test internal["R2"]["#/components/schemas/Thing/description"]',
        'test internal["SQLite"]["#/components/schemas/Thing/description"]',
        'test internal["backfill"]["#/components/schemas/Thing/properties/links/description"]',
        'test internal["control plane"]["#/components/schemas/Thing/properties/examples/description"]',
        'test internal["control plane"]["#/tags/0/description"]',
        'test internal["link table"]["#/components/schemas/Thing/properties/links/description"]',
        'test internal["outbox"]["#/components/schemas/Thing/properties/examples/description"]',
      ]);
    });

    it('name the operations that reach the text, through every $ref to its component, and none for text outside an operation', () => {
      expect(
        machinery({
          tags: [{ name: 'Brains', description: 'Each brain object answers.' }],
          paths: {
            '/v1/things': {
              parameters: [{ $ref: '#/components/parameters/Shard' }],
              get: { operationId: 'things_list', responses: { '200': json('Page') } },
              post: {
                operationId: 'things_create',
                description: 'Runs in a committing transaction.',
                responses: { '503': json('Refusal') },
              },
            },
            '/v1/others': {
              get: { operationId: 'others_list', responses: { '200': json('Thing') } },
            },
          },
          components: {
            parameters: {
              Shard: {
                name: 'shard',
                in: 'query',
                schema: { type: 'string' },
                description: 'The Neon branch.',
              },
            },
            schemas: {
              Page: {
                type: 'object',
                properties: { items: { $ref: '#/components/schemas/Thing' } },
              },
              Thing: { type: 'object', description: 'Written by the reconciler.' },
              Refusal: { type: 'object', description: 'Not ready until the storage migration.' },
            },
          },
        }),
      ).toEqual([
        {
          location: 'test internal["Neon"]["#/components/parameters/Shard/description"]',
          reachedBy: ['things_create', 'things_list'],
        },
        {
          location: 'test internal["brain object"]["#/tags/0/description"]',
          reachedBy: [],
        },
        {
          location:
            'test internal["committing transaction"]["#/paths/~1v1~1things/post/description"]',
          reachedBy: ['things_create'],
        },
        {
          location: 'test internal["reconciler"]["#/components/schemas/Thing/description"]',
          reachedBy: ['others_list', 'things_list'],
        },
        {
          location:
            'test internal["storage migration"]["#/components/schemas/Refusal/description"]',
          reachedBy: ['things_create'],
        },
      ]);
    });

    it('leave words that also name what a caller sees, a term inside a longer word, and terms inside examples', () => {
      expect(
        machinery({
          info: {
            description:
              'A worker, a delivery, a queued snapshot, a lease-lost part, the revision, an R2D2 robot, a neonate and a controlled plane.',
          },
          paths: {
            '/v1/things': {
              post: {
                operationId: 'things_create',
                requestBody: {
                  content: {
                    'application/json': {
                      schema: { type: 'object', example: { description: 'OpenFGA' } },
                      examples: { default: { value: { summary: 'the control plane' } } },
                    },
                  },
                },
                responses: {},
              },
            },
          },
          components: {
            schemas: {},
            examples: { Thing: { value: { description: 'Kept in SQLite.' } } },
          },
        }),
      ).toEqual([]);
    });

    it('report a term once per text however often the text repeats it', () => {
      expect(
        machinery({
          info: { description: 'OpenFGA and then OpenFGA again.' },
          paths: {},
        }),
      ).toEqual([{ location: 'test internal["OpenFGA"]["#/info/description"]', reachedBy: [] }]);
    });

    it('read a declaration named like a sample keyword, which is not a sample', () => {
      expect(
        machinery({
          paths: {},
          components: {
            schemas: {
              examples: { type: 'object', description: 'Kept in SQLite.' },
              Thing: {
                type: 'object',
                dependentSchemas: { example: { description: 'Written by the outbox.' } },
              },
            },
            examples: { Sample: { summary: 'Read from R2.', value: {} } },
          },
        }).map(({ location }) => location),
      ).toEqual([
        'test internal["SQLite"]["#/components/schemas/examples/description"]',
        'test internal["outbox"]["#/components/schemas/Thing/dependentSchemas/example/description"]',
      ]);
    });

    it('name only the operations that use the text, not one whose own parameter replaces it or whose sample names it', () => {
      expect(
        machinery({
          paths: {
            '/v1/things': {
              parameters: [{ $ref: '#/components/parameters/Shard' }],
              get: { operationId: 'things_list', responses: {} },
              post: {
                operationId: 'things_create',
                parameters: [{ name: 'shard', in: 'query', schema: { type: 'string' } }],
                requestBody: {
                  content: {
                    'application/json': {
                      schema: { type: 'object' },
                      example: { $ref: '#/components/schemas/Thing' },
                    },
                  },
                },
                responses: {},
              },
            },
          },
          components: {
            parameters: {
              Shard: {
                name: 'shard',
                in: 'query',
                schema: { type: 'string' },
                description: 'The Neon branch.',
              },
            },
            schemas: { Thing: { type: 'object', description: 'Written by the reconciler.' } },
          },
        }),
      ).toEqual([
        {
          location: 'test internal["Neon"]["#/components/parameters/Shard/description"]',
          reachedBy: ['things_list'],
        },
        {
          location: 'test internal["reconciler"]["#/components/schemas/Thing/description"]',
          reachedBy: [],
        },
      ]);
    });
  });

  it('read the same prose for the deprecation and internal machinery rules: declarations named example, not schema data', () => {
    const openapi = {
      paths: {},
      components: {
        schemas: {
          examples: { type: 'object', description: 'Legacy, kept in SQLite.' },
          Thing: {
            type: 'object',
            default: { description: 'Legacy, kept in SQLite.' },
            properties: { kind: { enum: [{ summary: 'Legacy, kept in SQLite.' }] } },
          },
        },
      },
    };
    const rules = apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
      .violations.filter(
        ({ rule }) => rule === 'no-deprecation-notes' || rule === 'no-internal-machinery',
      )
      .map(({ location }) => location);
    expect(rules).toEqual([
      'test text["legacy"]["examples"]',
      'test internal["SQLite"]["#/components/schemas/examples/description"]',
    ]);
  });

  describe('the operations that reach a text', () => {
    const reached = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'no-internal-machinery')
        .map(({ location, reachedBy }) => ({ location, reachedBy }));

    it('follow a $ref under a property named example, which is a declaration', () => {
      expect(
        reached({
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                responses: {
                  '200': {
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { example: { $ref: '#/components/schemas/Thing' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          components: { schemas: { Thing: { type: 'object', description: 'Kept in SQLite.' } } },
        }),
      ).toEqual([
        {
          location: 'test internal["SQLite"]["#/components/schemas/Thing/description"]',
          reachedBy: ['things_list'],
        },
      ]);
    });

    it('credit an inline path parameter only to the operations that do not replace it', () => {
      expect(
        reached({
          paths: {
            '/v1/things': {
              parameters: [
                {
                  name: 'shard',
                  in: 'query',
                  schema: { type: 'string' },
                  description: 'The Neon branch.',
                },
              ],
              get: { operationId: 'things_list', responses: {} },
              post: {
                operationId: 'things_create',
                parameters: [{ name: 'shard', in: 'query', schema: { type: 'string' } }],
                responses: {},
              },
            },
          },
        }),
      ).toEqual([
        {
          location: 'test internal["Neon"]["#/paths/~1v1~1things/parameters/0/description"]',
          reachedBy: ['things_list'],
        },
      ]);
    });
  });

  describe('description-length', () => {
    const overLength = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'description-length')
        .map(({ location, reachedBy }) => ({ location, reachedBy }));
    const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ');
    const json = (ref: string) => ({
      content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } },
    });

    it('report an operation description over 80 words, not counting its permissions section, and any other description over 40', () => {
      expect(
        overLength({
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                description: `${words(81)}\n\n### Required permissions\n\nNone.`,
                parameters: [
                  { name: 'q', in: 'query', schema: { type: 'string', description: words(41) } },
                ],
                responses: { '200': json('Thing') },
              },
              post: {
                operationId: 'things_create',
                description: `${words(80)}\n\n### Required permissions\n\n${words(200)}`,
                responses: {
                  '200': {
                    description: 'OK',
                    headers: { 'Retry-After': { description: words(41), schema: {} } },
                  },
                },
              },
            },
          },
          components: {
            schemas: {
              Thing: {
                type: 'object',
                description: words(40),
                properties: { name: { type: 'string', description: `  ${words(41)}  ` } },
              },
            },
          },
        }),
      ).toEqual([
        {
          location: 'test length["#/components/schemas/Thing/properties/name/description"]',
          reachedBy: ['things_list'],
        },
        {
          location: 'test length["#/paths/~1v1~1things/get/description"]',
          reachedBy: ['things_list'],
        },
        {
          location: 'test length["#/paths/~1v1~1things/get/parameters/query/q/schema/description"]',
          reachedBy: ['things_list'],
        },
        {
          location:
            'test length["#/paths/~1v1~1things/post/responses/200/headers/Retry-After/description"]',
          reachedBy: ['things_create'],
        },
      ]);
    });

    it('name a parameter by where it is sent and its name, so reordering parameters keeps its location', () => {
      const thing = (parameters: unknown[]) =>
        overLength({
          paths: {
            '/v1/things': {
              get: { operationId: 'things_list', parameters, responses: {} },
            },
          },
        }).map(({ location }) => location);
      const long = { name: 'q', in: 'query', schema: { type: 'string' }, description: words(41) };
      const short = { name: 'p', in: 'header', schema: { type: 'string' }, description: 'P.' };
      expect(thing([long, short])).toEqual(thing([short, long]));
      expect(thing([short, long])).toEqual([
        'test length["#/paths/~1v1~1things/get/parameters/query/q/description"]',
      ]);
    });

    it('leave text inside schema data such as a default or an enum value', () => {
      expect(
        overLength({
          paths: {},
          components: {
            schemas: {
              Thing: {
                type: 'object',
                default: { description: words(41) },
                properties: { kind: { const: { description: words(41) } } },
              },
            },
          },
        }),
      ).toEqual([]);
    });

    it('leave guides, the document’s own text, summaries and samples, which are not operation or field descriptions', () => {
      expect(
        overLength({
          info: { description: words(500) },
          tags: [{ name: 'Guide', description: words(500) }],
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                summary: words(41),
                responses: {
                  '200': {
                    description: 'OK',
                    content: {
                      'application/json': {
                        schema: { type: 'object' },
                        examples: { default: { description: words(41), value: {} } },
                      },
                    },
                  },
                },
              },
            },
          },
          components: {
            schemas: {},
            securitySchemes: { OkOAuth: { type: 'oauth2', description: words(100) } },
          },
        }),
      ).toEqual([]);
    });
  });

  describe('shared-components', () => {
    const repeats = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'shared-components')
        .map(({ location }) => location);
    const long = (text: string) =>
      `${text} ${'that the reference describes at length. '.repeat(3)}`;
    const notFound = {
      description: long('The thing does not exist'),
      content: { 'application/json': { schema: { $ref: '#/components/schemas/NotFound' } } },
    };
    const thingId = {
      in: 'path',
      name: 'thingId',
      required: true,
      schema: { type: 'string', description: long('Identifier of the thing') },
    };
    const retryAfter = { description: long('Seconds to wait'), schema: { type: 'string' } };
    const label = {
      type: 'object',
      description: long('Label of the thing'),
      properties: { text: { type: 'string' } },
    };
    it('exempts a warning composition only when it has no other constraints', () => {
      const warnings = {
        type: 'array',
        minItems: 1,
        items: { $ref: '#/components/schemas/Warning' },
      };
      const allOf = [
        { $ref: '#/components/schemas/Thing' },
        { type: 'object', properties: { warnings } },
      ];
      const constrained = { allOf, required: ['warnings'] };
      expect(
        repeats({
          components: { schemas: { Thing: { type: 'object' }, Warning: { type: 'object' } } },
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_get',
                responses: {
                  '200': json({
                    type: 'object',
                    properties: { a: { allOf }, b: { allOf }, c: constrained, d: constrained },
                  }),
                },
              },
            },
          },
        }),
      ).toEqual([
        'test repeated["schema"]["things_get"]["responses/200/content/application~1json/schema/properties/c"]',
      ]);
    });

    it('report a parameter, response, header and schema repeated inline, once each, at its first place', () => {
      expect(
        repeats({
          paths: {
            '/v1/things/{thingId}': {
              get: {
                operationId: 'things_get',
                parameters: [thingId],
                responses: {
                  '200': json({ type: 'object', properties: { label } }),
                  '404': notFound,
                  '429': { description: '429', headers: { 'Retry-After': retryAfter } },
                },
              },
              delete: {
                operationId: 'things_delete',
                parameters: [thingId],
                responses: {
                  '200': json({ type: 'object', properties: { label, gone: { type: 'boolean' } } }),
                  '404': notFound,
                  '503': { description: '503', headers: { 'Retry-After': retryAfter } },
                },
              },
            },
          },
          components: { schemas: { NotFound: { type: 'object' } } },
        }),
      ).toEqual([
        'test repeated["header"]["things_get"]["responses/429/headers/Retry-After"]',
        'test repeated["parameter"]["things_get"]["parameters/path/thingId"]',
        'test repeated["response"]["things_get"]["responses/404"]',
        'test repeated["schema"]["things_get"]["responses/200/content/application~1json/schema/properties/label"]',
      ]);
    });

    it('report a whole repeated response once, not again for the header or schema inside it', () => {
      const answer = {
        description: '429',
        headers: { 'Retry-After': retryAfter },
        content: { 'application/json': { schema: { type: 'object', properties: { label } } } },
      };
      expect(
        repeats({
          paths: {
            '/v1/things': {
              get: { operationId: 'things_list', responses: { '429': answer } },
              post: { operationId: 'things_create', responses: { '429': answer } },
            },
          },
        }),
      ).toEqual(['test repeated["response"]["things_list"]["responses/429"]']);
    });

    it('pass the same document once each repeat is a $ref to one component', () => {
      const ref = (kind: string, name: string) => ({ $ref: `#/components/${kind}/${name}` });
      const shared = (operationId: string) => ({
        operationId,
        parameters: [ref('parameters', 'ThingId')],
        responses: {
          '200': ref('responses', 'Thing'),
          '404': ref('responses', 'NotFound'),
          '429': { description: '429', headers: { 'Retry-After': ref('headers', 'RetryAfter') } },
        },
      });
      expect(
        repeats({
          paths: {
            '/v1/things/{thingId}': { get: shared('things_get'), delete: shared('things_delete') },
          },
          components: {
            schemas: { NotFound: { type: 'object' }, Label: label },
            parameters: { ThingId: thingId },
            headers: { RetryAfter: retryAfter },
            responses: {
              NotFound: notFound,
              Thing: json({ type: 'object', properties: { label: ref('schemas', 'Label') } }),
            },
          },
        }),
      ).toEqual([]);
    });

    it("leave an operation's list of errors alone, but report the data inside a branch that narrows no shared model", () => {
      const unlisted = {
        allOf: [
          { $ref: '#/components/schemas/UndefinedError' },
          {
            not: {
              required: ['defined', 'code'],
              properties: { defined: { const: true }, code: { enum: ['NOT_FOUND', 'GONE_AWAY'] } },
            },
          },
        ],
      };
      const gone = {
        type: 'object',
        properties: {
          code: { const: 'GONE_AWAY' },
          data: { type: 'object', description: long('What went away') },
        },
      };
      const answer = (description: string, branches: unknown[]) => ({
        description,
        content: { 'application/json': { schema: { oneOf: branches } } },
      });
      const notFoundOrUnlisted = [{ $ref: '#/components/schemas/NotFound' }, unlisted];
      expect(
        repeats({
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                responses: {
                  '404': answer('No such list.', notFoundOrUnlisted),
                  '410': answer('The list went away.', [gone, unlisted]),
                },
              },
              post: {
                operationId: 'things_create',
                responses: {
                  '404': answer('No such folder.', notFoundOrUnlisted),
                  '410': answer('The folder went away.', [gone, unlisted]),
                },
              },
            },
          },
          components: { schemas: { NotFound: { type: 'object' }, UndefinedError: {} } },
        }),
      ).toEqual([
        'test repeated["schema"]["things_list"]["responses/410/content/application~1json/schema/oneOf/0"]',
      ]);
    });

    it('leave a repeat under the byte threshold, one used once, and a bare $ref alone', () => {
      const short = { type: 'string', description: 'A name.' };
      expect(
        repeats({
          paths: {
            '/v1/things': {
              get: {
                operationId: 'things_list',
                responses: {
                  '200': json({
                    type: 'object',
                    properties: { a: short, b: short, c: { $ref: '#/components/schemas/Label' } },
                  }),
                },
              },
              post: {
                operationId: 'things_create',
                responses: { '201': json({ type: 'object', properties: { label } }) },
              },
            },
          },
          components: { schemas: { Label: label } },
        }),
      ).toEqual([]);
    });

    it('leave a repeated single value, or a repeated reference, nullable or not, with its own description, inline', () => {
      const stamp = { type: 'string', format: 'date-time', description: long('When it happened') };
      const choice = {
        type: 'string',
        enum: ['single', 'parts'],
        description: long('How it is sent'),
      };
      const maybe = { anyOf: [stamp, { type: 'null' }] };
      const tags = { type: 'array', items: stamp, description: long('Its tags') };
      const named = {
        $ref: '#/components/schemas/Thing',
        'x-openknowledge-omitted-when': 'not_supported',
        description: long('The thing it names'),
      };
      const absent = {
        anyOf: [{ $ref: '#/components/schemas/Thing' }, { type: 'null' }],
        description: long('The thing it names, or null when there is none'),
      };
      expect(
        repeats({
          paths: {},
          components: {
            schemas: {
              Thing: { type: 'object', properties: { at: { type: 'string' } } },
              One: { type: 'object', properties: { stamp, choice, maybe, tags, named, absent } },
              Two: {
                type: 'object',
                properties: {
                  stamp,
                  choice,
                  maybe,
                  tags,
                  named,
                  absent,
                  other: { type: 'boolean' },
                },
              },
            },
          },
        }),
      ).toEqual([]);
    });

    it('report a single value or a bare re-description, nullable or not, published as a component of its own, and never an object or union one', () => {
      expect(
        repeats({
          paths: {},
          components: {
            schemas: {
              Stamp: { type: 'string', format: 'date-time', description: 'When it happened.' },
              Maybe: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
              Kind: { type: 'string', enum: ['file', 'folder'] },
              Tags: { type: 'array', items: { type: 'string' } },
              Thing: {
                type: 'object',
                properties: { stamp: { $ref: '#/components/schemas/Stamp' } },
              },
              Either: {
                oneOf: [
                  { $ref: '#/components/schemas/Thing' },
                  { $ref: '#/components/schemas/Stamp' },
                ],
              },
              Alias: { $ref: '#/components/schemas/Stamp' },
              Absent: {
                anyOf: [{ $ref: '#/components/schemas/Thing' }, { type: 'null' }],
                description: 'The thing, or null.',
              },
            },
          },
        }),
      ).toEqual([
        'test alias["Absent"]',
        'test alias["Alias"]',
        'test single-value["Kind"]',
        'test single-value["Maybe"]',
        'test single-value["Stamp"]',
        'test single-value["Tags"]',
      ]);
    });

    it('leave a schema alone when it repeats only because a larger repeat around it does', () => {
      const pair = { type: 'object', properties: { first: label, kind: { type: 'string' } } };
      expect(
        repeats({
          paths: {},
          components: {
            schemas: {
              One: { type: 'object', properties: { pair } },
              Two: { type: 'object', properties: { pair, other: { type: 'boolean' } } },
            },
          },
        }),
      ).toEqual(['test repeated["schema"]["One"]["properties/pair"]']);
    });

    it('report a repeated schema once where it sits inside a larger repeat, and a component root never', () => {
      const pair = { type: 'object', properties: { first: label, second: label } };
      expect(
        repeats({
          paths: {},
          components: {
            schemas: {
              Label: label,
              One: { type: 'object', properties: { pair } },
              Two: { type: 'object', properties: { pair, other: label } },
            },
          },
        }),
      ).toEqual([
        'test repeated["schema"]["One"]["properties/pair"]',
        'test repeated["schema"]["One"]["properties/pair/properties/first"]',
      ]);
    });
  });

  describe('enum-value-snake-case', () => {
    const enumViolations = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} }).violations.filter(
        ({ rule }) => rule === 'enum-value-snake-case',
      );
    const values = (openapi: Record<string, unknown>) =>
      enumViolations(openapi).map(({ location }) => location);
    const component = (schema: Record<string, unknown>, others: Record<string, unknown> = {}) => ({
      paths: {},
      components: { schemas: { Reference: schema }, ...others },
    });
    const twoFields = (verdicts: unknown[], reasons: unknown[], keyword = 'enum') =>
      component({
        type: 'object',
        properties: {
          scanVerdict: { type: 'string', [keyword]: verdicts },
          storedFileReason: { type: 'string', enum: reasons },
        },
      });
    const reply = 'responses/200/content/application~1json/schema';

    it('report a kebab-case or camelCase value in an enum, an x-extensible-enum or a const, at the schema path of its declaration', () => {
      expect(
        values({
          paths: {
            '/v1/things/{thingId}': {
              parameters: [
                { name: 'view', in: 'query', schema: { enum: ['full', 'side-by-side'] } },
              ],
              post: {
                operationId: 'things_update',
                parameters: [
                  { name: 'order', in: 'query', schema: { type: 'string', enum: ['filesFirst'] } },
                  { name: 'order', in: 'header', schema: { type: 'string', enum: ['filesFirst'] } },
                ],
                requestBody: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: { mode: { type: 'string', enum: ['merge', 'keep-both'] } },
                      },
                    },
                    'application/x-www-form-urlencoded': {
                      schema: {
                        type: 'object',
                        properties: { mode: { type: 'string', enum: ['keep-both'] } },
                      },
                    },
                  },
                },
                responses: {
                  '200': json({
                    type: 'object',
                    properties: {
                      state: { type: 'string', 'x-extensible-enum': ['ok', 'nearFull'] },
                      notices: {
                        type: 'array',
                        items: {
                          oneOf: [
                            { properties: { reason: { enum: ['check-failed'] } } },
                            { properties: { reason: { enum: ['check-failed'] } } },
                          ],
                        },
                      },
                      pair: { prefixItems: [{ const: 'side-a' }, { const: 'side-a' }] },
                    },
                  }),
                },
              },
            },
          },
          components: {
            schemas: {
              Created: { type: 'object', properties: { kind: { const: 'asset-create' } } },
              Kind: { type: 'string', enum: ['asset-delete'] },
            },
          },
        }),
      ).toEqual([
        'test value["asset-create"]["Created"]["properties/kind"]',
        'test value["asset-delete"]["Kind"]',
        `test value["check-failed"]["things_update"]["${reply}/properties/notices/items/oneOf/0/properties/reason"]`,
        `test value["check-failed"]["things_update"]["${reply}/properties/notices/items/oneOf/1/properties/reason"]`,
        'test value["filesFirst"]["things_update"]["parameters/header/order/schema"]',
        'test value["filesFirst"]["things_update"]["parameters/query/order/schema"]',
        'test value["keep-both"]["things_update"]["requestBody/content/application~1json/schema/properties/mode"]',
        'test value["keep-both"]["things_update"]["requestBody/content/application~1x-www-form-urlencoded/schema/properties/mode"]',
        `test value["nearFull"]["things_update"]["${reply}/properties/state"]`,
        `test value["side-a"]["things_update"]["${reply}/properties/pair/prefixItems/0"]`,
        `test value["side-a"]["things_update"]["${reply}/properties/pair/prefixItems/1"]`,
        'test value["side-by-side"]["/v1/things/{thingId}"]["parameters/query/view/schema"]',
      ]);
    });

    it('read every subschema whatever its name, encoded content included, and leave the data in defaults and examples', () => {
      expect(
        values(
          component(
            {
              type: 'object',
              default: { const: 'keep-both', enum: ['keep-both'] },
              example: { enum: ['keep-both'] },
              examples: [{ const: 'keep-both' }],
              properties: {
                examples: { type: 'string', enum: ['side-by-side'] },
                mode: { type: 'string', enum: ['merge'], default: 'not-a-choice' },
                payload: {
                  type: 'string',
                  contentMediaType: 'application/json',
                  contentSchema: { const: 'keep-both' },
                },
              },
              dependentSchemas: { examples: { properties: { order: { const: 'filesFirst' } } } },
            },
            { examples: { Reason: { value: { enum: ['kebab-case'] } } } },
          ),
        ),
      ).toEqual([
        'test value["filesFirst"]["Reference"]["dependentSchemas/examples/properties/order"]',
        'test value["keep-both"]["Reference"]["properties/payload/contentSchema"]',
        'test value["side-by-side"]["Reference"]["properties/examples"]',
      ]);
    });

    it('pass a snake_case value, a single lowercase word, a value an outside standard, product or registry spells, and a value that is not a string, and spell an exempt value exactly', () => {
      expect(
        values({
          paths: {
            '/v1/uploads/{uploadId}': {
              put: {
                operationId: 'uploads_put',
                parameters: [
                  {
                    name: 'locale',
                    in: 'query',
                    schema: { enum: ['en', 'pt-BR', 'zh-Hant', 'pt-bR'] },
                  },
                ],
                responses: {
                  '200': json({
                    type: 'object',
                    properties: {
                      method: { const: 'PUT' },
                      docExt: { enum: ['.md', '.mdx', ''] },
                      code: { enum: ['BAD_REQUEST', 'INSUFFICIENT_STORAGE'] },
                      type: { enum: ['urn:openknowledge:error:storage-full'] },
                      reset: { type: 'array', items: { enum: ['editor.wordWrap'] } },
                      target: {
                        enum: ['claude-code', 'lm-studio', 'claude-desktop', 'Claude-Code'],
                      },
                      backend: { enum: ['skills.sh'] },
                      attempt: { enum: [1, 2, true, null] },
                      reason: {
                        type: 'string',
                        enum: ['already_exists', 'storage_quota_exceeded', 'ready', 'utf8'],
                      },
                    },
                  }),
                },
              },
            },
          },
          components: { schemas: {} },
        }),
      ).toEqual([
        'test value["Claude-Code"]["uploads_put"]["responses/200/content/application~1json/schema/properties/target"]',
        'test value["claude-desktop"]["uploads_put"]["responses/200/content/application~1json/schema/properties/target"]',
        'test value["pt-bR"]["uploads_put"]["parameters/query/locale/schema"]',
      ]);
    });

    it('cover only the listed value in its own field, through a move from enum to x-extensible-enum', () => {
      const backlog = {
        'test value["not-scanned"]["Reference"]["properties/scanVerdict"]': {
          rules: ['enum-value-snake-case'],
          reason: 'Published before the rule.',
        },
      };
      const unlisted = (openapi: Record<string, unknown>) =>
        backlogDifferences(enumViolations(openapi), backlog).unlisted.map(
          ({ location }) => location,
        );
      expect(unlisted(twoFields(['not-scanned', 'clean'], ['not-scanned', 'over_limit']))).toEqual([
        'test value["not-scanned"]["Reference"]["properties/storedFileReason"]',
      ]);
      expect(unlisted(twoFields(['not-scanned', 'scan-failed', 'scan_failed'], []))).toEqual([
        'test value["scan-failed"]["Reference"]["properties/scanVerdict"]',
      ]);
      expect(
        backlogDifferences(
          enumViolations(twoFields(['not-scanned'], [], 'x-extensible-enum')),
          backlog,
        ),
      ).toEqual({ unlisted: [], stale: [] });
    });

    it('write a field named with [*] so that its exception matches that field literally', () => {
      const labels = (names: string[]) =>
        component({
          type: 'object',
          properties: Object.fromEntries(names.map((name) => [name, { enum: ['keep-both'] }])),
        });
      const [listed] = values(labels(['labels[*]']));
      expect(listed).toBe('test value["keep-both"]["Reference"]["properties/labels[\\u002a]"]');
      const backlog = {
        [String(listed)]: {
          rules: ['enum-value-snake-case'],
          reason: 'Published before the rule.',
        },
      };
      expect(
        backlogDifferences(enumViolations(labels(['labels[*]', 'labels.foo'])), backlog),
      ).toEqual({
        unlisted: [
          {
            rule: 'enum-value-snake-case',
            location: 'test value["keep-both"]["Reference"]["properties/labels.foo"]',
          },
        ],
        stale: [],
      });
    });
  });

  it('describe a violation by location, rule and what every list does instead', () => {
    expect(describeApiPatternViolation({ rule: 'list-limit', location: 'public tags_list' })).toBe(
      'public tags_list: list-limit. Every list takes an optional numeric query `limit`',
    );
    expect(
      describeApiPatternViolation({
        rule: 'list-limit',
        location: 'public tags_list',
        unevaluated: 'allOf',
      }),
    ).toBe(
      'public tags_list: list-limit. Every list takes an optional numeric query `limit`. This check reads a schema written plainly or through $refs to components, and found allOf, which it reports rather than evaluates',
    );
  });

  describe('reply-union-declared', () => {
    const undeclared = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'reply-union-declared')
        .map(({ location }) => location);
    const reply = 'responses/201/content/application~1json/schema';
    const replying = (
      schema: unknown,
      schemas: Record<string, unknown> = {},
      request: unknown = { type: 'object' },
    ) => ({
      paths: {
        '/v1/things': {
          post: {
            operationId: 'things_create',
            requestBody: json(request),
            responses: { '201': json(schema) },
          },
        },
      },
      components: { schemas },
    });
    const branch = (kind: string) => ({
      type: 'object',
      properties: { kind: { type: 'string', const: kind } },
      required: ['kind'],
    });
    const union = (marks: Record<string, unknown>, kinds = ['document', 'folder']) => ({
      oneOf: kinds.map(branch),
      ...marks,
    });
    const open = { 'x-openknowledge-open-union': true };
    const closed = { 'x-openknowledge-closed-union': true };

    it('pass a reply whose unions are each declared open or closed', () => {
      expect(
        undeclared(
          replying(
            {
              type: 'object',
              properties: {
                row: union(open),
                items: { type: 'array', items: { $ref: '#/components/schemas/Subject' } },
              },
            },
            { Subject: union(closed, ['brain', 'workspace']) },
          ),
        ),
      ).toEqual([]);
    });

    it('report an undeclared union in a reply, inline or in a component it reaches, at its schema path', () => {
      expect(
        undeclared(
          replying(
            {
              type: 'object',
              properties: {
                row: union({}),
                subject: {
                  anyOf: [{ $ref: '#/components/schemas/Subject' }, { type: 'null' }],
                },
              },
            },
            { Subject: union({}, ['brain', 'workspace']) },
          ),
        ).sort(),
      ).toEqual([
        'test union["Subject"]',
        `test union["things_create"]["${reply}/properties/row"]`,
      ]);
    });

    it('leave a union read only in a request body to the request', () => {
      expect(undeclared(replying({ type: 'object' }, {}, union({})))).toEqual([]);
    });

    it('report a union marked both open and closed', () => {
      expect(undeclared(replying(union({ ...open, ...closed })))).toEqual([
        `test union["things_create"]["${reply}"]`,
      ]);
    });

    it('report an open union with a branch of the kind clients read an unknown row as', () => {
      expect(undeclared(replying(union(open, ['document', 'unknown'])))).toEqual([
        `test union["things_create"]["${reply}"]`,
      ]);
      expect(undeclared(replying(union(closed, ['document', 'unknown'])))).toEqual([]);
    });
  });

  it('describe a text naming internal machinery with the operations that reach it, or say none does', () => {
    const location = 'public internal["OpenFGA"]["#/components/schemas/Thing/description"]';
    expect(
      describeApiPatternViolation({
        rule: 'no-internal-machinery',
        location,
        reachedBy: ['things_create', 'things_list'],
      }),
    ).toMatch(/\. Operations that reach it: things_create, things_list$/);
    expect(
      describeApiPatternViolation({ rule: 'no-internal-machinery', location, reachedBy: [] }),
    ).toMatch(/\. No operation reaches it: it is text of the document itself, such as a guide$/);
  });

  it('describe a description over its word cap with the operations that reach it', () => {
    expect(
      describeApiPatternViolation({
        rule: 'description-length',
        location: 'public length["#/components/schemas/Thing/description"]',
        reachedBy: ['things_list'],
      }),
    ).toMatch(/over 80 words.*over 40 words.*\. Operations that reach it: things_list$/);
  });

  describe('reply-enum-declared', () => {
    const undeclared = (openapi: Record<string, unknown>) =>
      apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
        .violations.filter(({ rule }) => rule === 'reply-enum-declared')
        .map(({ location }) => location);
    const reply = 'responses/200/content/application~1json/schema';
    const replying = (
      schema: unknown,
      schemas: Record<string, unknown> = {},
      request: unknown = { type: 'object' },
    ) => ({
      paths: {
        '/v1/things': {
          post: {
            operationId: 'things_create',
            requestBody: json(request),
            responses: { '201': json(schema), '409': json({ type: 'string', enum: ['taken'] }) },
          },
        },
      },
      components: { schemas },
    });
    const closed = {
      type: 'string',
      enum: ['single', 'parts'],
      'x-openknowledge-closed-enum': true,
    };
    const open = {
      type: 'string',
      'x-extensible-enum': ['ok', 'full'],
      examples: ['ok', 'full'],
    };

    it('pass a reply whose value lists are each declared open or closed', () => {
      expect(
        undeclared(
          replying({
            type: 'object',
            properties: { mode: closed, state: open, items: { type: 'array', items: open } },
          }),
        ),
      ).toEqual([]);
    });

    it('report a bare enum in a reply, inline or in a component it reaches, at its schema path', () => {
      expect(
        undeclared(
          replying(
            {
              type: 'object',
              properties: {
                mode: { type: 'string', enum: ['single', 'parts'] },
                thing: { $ref: '#/components/schemas/Thing' },
              },
            },
            {
              Thing: {
                type: 'object',
                properties: {
                  kind: { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }] },
                },
              },
            },
            { type: 'object', properties: { thing: { $ref: '#/components/schemas/Thing' } } },
          ),
        ).sort(),
      ).toEqual([
        'test enum["Thing"]["properties/kind/anyOf/0"]',
        `test enum["things_create"]["${reply.replace('200', '201')}/properties/mode"]`,
      ]);
    });

    it('report a value list marked both open and closed', () => {
      expect(
        undeclared(
          replying({
            type: 'object',
            properties: { kind: { ...open, 'x-openknowledge-closed-enum': true } },
          }),
        ),
      ).toEqual([`test enum["things_create"]["${reply.replace('200', '201')}/properties/kind"]`]);
    });

    it('report a value list published open that also carries a restrictive enum, inside array items', () => {
      expect(
        undeclared(
          replying({
            type: 'object',
            properties: { kinds: { type: 'array', items: { ...open, enum: ['ok', 'full'] } } },
          }),
        ),
      ).toEqual([
        `test enum["things_create"]["${reply.replace('200', '201')}/properties/kinds/items"]`,
      ]);
    });

    it('leave value lists that only requests and error replies use alone', () => {
      expect(
        undeclared(
          replying(
            { type: 'object' },
            { Unused: { type: 'string', enum: ['x'] } },
            { type: 'object', properties: { mode: { type: 'string', enum: ['merge'] } } },
          ),
        ),
      ).toEqual([]);
    });
  });

  describe('reply-field-required', () => {
    const OMITTED = 'x-openknowledge-omitted-when';
    const nullable = { type: ['string', 'null'] };
    const reply = '["responses/200/content/application~1json/schema';
    const things = (responses: Record<string, unknown>, fields: Record<string, unknown> = {}) => ({
      operationId: 'things_get',
      responses,
      ...fields,
    });
    const query = (name: string) => ({ name, in: 'query', schema: { type: 'boolean' } });
    const leftOut = (
      operations: Record<string, unknown>[],
      schemas: Record<string, unknown> = {},
    ): string[] =>
      report(operations, schemas)
        .violations.filter(({ rule }) => rule === 'reply-field-required')
        .map(({ location }) => location)
        .sort();
    const inline = (field: string, path: string) =>
      `test field["${field}"]["things_get"]${reply}/${path}"]`;
    const object = (properties: Record<string, unknown>, required: string[] = []) => ({
      type: 'object',
      properties,
      required,
    });
    const under = (keyword: string, schema: unknown) => ({ [keyword]: schema });

    it('accept required fields, query switches and the declared omission causes', () => {
      expect(
        leftOut([
          things(
            {
              '200': json(
                object(
                  {
                    name: { type: 'string' },
                    trialEndsAt: nullable,
                    reasons: { type: 'array', items: { type: 'string' } },
                    usage: { type: 'object' },
                    brains: { type: 'array', [OMITTED]: 'not_permitted' },
                    capabilities: { type: 'object', [OMITTED]: 'not_supported' },
                    summaryDigest: { type: 'string', [OMITTED]: 'not_applicable' },
                    descriptors: { type: 'array', [OMITTED]: 'not_requested_in_body' },
                  },
                  ['name', 'trialEndsAt', 'reasons'],
                ),
              ),
            },
            { parameters: [query('includeUsage')] },
          ),
        ]),
      ).toEqual([]);
    });

    it('report a field left out with no cause, behind a query parameter that is not its `include…` or an `include…` parameter outside the query, or with a cause the convention does not name, and a required field that carries any cause', () => {
      expect(
        leftOut([
          things(
            {
              '200': json(
                object(
                  {
                    name: { type: 'string', [OMITTED]: 'not_permitted' },
                    alias: { type: 'string', [OMITTED]: 'none_to_report' },
                    deactivatedAt: nullable,
                    usage: { type: 'object' },
                    breakdown: { type: 'object' },
                    warnings: { type: 'array', [OMITTED]: 'none_to_report' },
                  },
                  ['name', 'alias'],
                ),
              ),
            },
            {
              parameters: [
                query('limit'),
                query('includeBreakdowns'),
                { name: 'includeUsage', in: 'header', schema: { type: 'boolean' } },
              ],
            },
          ),
        ]),
      ).toEqual(
        ['alias', 'breakdown', 'deactivatedAt', 'name', 'usage', 'warnings']
          .map((field) => inline(field, `properties/${field}`))
          .sort(),
      );
    });

    it('allow only an optional non-empty array of Warning references named `warnings`', () => {
      const list = { type: 'array', minItems: 1, items: { $ref: '#/components/schemas/Warning' } };
      expect(
        leftOut(
          [
            things({
              '200': json(
                object({
                  warnings: list,
                  notices: list,
                  empty: object({ warnings: { ...list, minItems: 0 } }),
                  other: object({ warnings: { type: 'array', items: { type: 'string' } } }, []),
                  elsewhere: object({ warnings: { $ref: '#/components/schemas/SkillWarnings' } }),
                }),
              ),
            }),
            {
              operationId: 'things_update',
              responses: { '200': json(object({ warnings: list }, ['warnings'])) },
            },
          ],
          { Warning: { type: 'object' }, SkillWarnings: { type: 'array' } },
        ),
      ).toEqual(
        [
          'properties/elsewhere',
          'properties/elsewhere/properties/warnings',
          'properties/empty',
          'properties/empty/properties/warnings',
          'properties/notices',
          'properties/other',
          'properties/other/properties/warnings',
        ]
          .map((path) => inline(path.split('/').at(-1) ?? path, path))
          .sort(),
      );
    });

    it('report a field its `include…` parameter asks for when another operation answers it without taking that parameter', () => {
      const workspace = object({ usage: { type: 'object' } });
      const get = {
        operationId: 'workspaces_get',
        parameters: [query('includeUsage')],
        responses: { '200': json({ $ref: '#/components/schemas/Workspace' }) },
      };
      const create = {
        operationId: 'workspaces_create',
        responses: { '201': json({ $ref: '#/components/schemas/Workspace' }) },
      };
      const join = {
        operationId: 'workspaces_join',
        responses: { '200': json({ $ref: '#/components/schemas/Workspace' }) },
      };
      const requiring = {
        operationId: 'workspaces_update',
        responses: {
          '200': json({ $ref: '#/components/schemas/Workspace', required: ['usage'] }),
        },
      };
      expect(leftOut([get, requiring], { Workspace: workspace })).toEqual([]);
      expect(leftOut([get, create], { Workspace: workspace })).toEqual([
        'test field["usage"]["Workspace"]["properties/usage"]["workspaces_create"]',
      ]);
      expect(leftOut([get, create, join], { Workspace: workspace })).toEqual([
        'test field["usage"]["Workspace"]["properties/usage"]["workspaces_create"]',
        'test field["usage"]["Workspace"]["properties/usage"]["workspaces_join"]',
      ]);
      expect(leftOut([create], { Workspace: workspace })).toEqual([
        'test field["usage"]["Workspace"]["properties/usage"]',
      ]);
    });

    it('read the fields a grouped `include…` parameter switches', () => {
      const optional = (properties: Record<string, unknown>, parameter: string) =>
        leftOut([things({ '200': json(object(properties)) }, { parameters: [query(parameter)] })]);
      expect(optional({ link: nullable, expiresAt: nullable }, 'includeDownloadLink')).toEqual([]);
      expect(
        optional({ body: nullable, files: nullable, frontmatter: nullable }, 'includeContent'),
      ).toEqual([]);
      expect(optional({ content: nullable }, 'includeContent')).toEqual([
        inline('content', 'properties/content'),
      ]);
    });

    it('report a cause the convention does not name even on a field its `include…` parameter switches', () => {
      expect(
        leftOut([
          things(
            {
              '200': json(object({ usage: { type: 'object', [OMITTED]: 'not_requested' } })),
            },
            { parameters: [query('includeUsage')] },
          ),
        ]),
      ).toEqual([inline('usage', 'properties/usage')]);
    });

    it('judge a component once for each distinct set of required names, even names that join to the same text', () => {
      const ref = { $ref: '#/components/schemas/Thing' };
      expect(
        leftOut(
          [
            things({
              '200': json({ allOf: [ref, { required: ['a', 'b'] }] }),
              '201': json({ allOf: [ref, { required: ['a,b'] }] }),
            }),
          ],
          { Thing: object({ a: nullable, b: nullable, 'a,b': nullable }) },
        ),
      ).toEqual([
        'test field["a"]["Thing"]["properties/a"]',
        'test field["a,b"]["Thing"]["properties/a,b"]',
        'test field["b"]["Thing"]["properties/b"]',
      ]);
    });

    it('read nested objects, list items, union branches and `allOf` conjuncts, locating each declaration by its own path', () => {
      expect(
        leftOut([
          things({
            '200': json(
              object(
                {
                  plan: object({ id: { type: 'string' }, name: nullable }, ['id']),
                  items: { type: 'array', items: object({ perSeat: { type: 'boolean' } }) },
                  state: {
                    oneOf: [
                      object({ kind: { type: 'string' }, quota: nullable }, ['kind']),
                      object({ quota: nullable }),
                    ],
                  },
                  merged: {
                    allOf: [
                      object({ a: { type: 'string' } }),
                      object({ b: { type: 'string' } }, ['a']),
                    ],
                  },
                },
                ['plan', 'items', 'state', 'merged'],
              ),
            ),
          }),
        ]),
      ).toEqual(
        [
          inline('b', 'properties/merged/allOf/1/properties/b'),
          inline('quota', 'properties/state/oneOf/0/properties/quota'),
          inline('quota', 'properties/state/oneOf/1/properties/quota'),
          inline('name', 'properties/plan/properties/name'),
          inline('perSeat', 'properties/items/items/properties/perSeat'),
        ].sort(),
      );
    });

    it('take `required` from beside a `$ref` and from nested and referenced conjuncts, and judge a component in each place it is required', () => {
      const thing = object({ usage: { type: 'object' }, name: { type: 'string' } });
      const via = (schema: unknown) =>
        leftOut([things({ '200': json(schema) })], { Thing: thing, Named: object({}, ['name']) });
      const ref = { $ref: '#/components/schemas/Thing' };
      expect(via({ allOf: [ref, { required: ['usage', 'name'] }] })).toEqual([]);
      expect(via({ ...ref, required: ['usage', 'name'] })).toEqual([]);
      expect(
        via({
          allOf: [
            ref,
            { allOf: [{ $ref: '#/components/schemas/Named' }, { required: ['usage'] }] },
          ],
        }),
      ).toEqual([]);
      expect(via({ allOf: [ref, { required: ['usage'] }] })).toEqual([
        'test field["name"]["Thing"]["properties/name"]',
      ]);
    });

    it('report a required field that carries a cause even when reached through a component', () => {
      expect(
        leftOut(
          [
            things({
              '200': json({
                allOf: [{ $ref: '#/components/schemas/Thing' }, { required: ['usage'] }],
              }),
            }),
          ],
          {
            Thing: object({ usage: { type: 'object', [OMITTED]: 'not_permitted' } }),
          },
        ),
      ).toEqual(['test field["usage"]["Thing"]["properties/usage"]']);
    });

    it('start each tuple element with its own requirements', () => {
      expect(
        leftOut([
          things({
            '200': json({
              anyOf: [
                object({ name: { type: 'string' } }, ['name']),
                { type: 'array', prefixItems: [object({ name: { type: 'string' } })] },
              ],
              required: ['name'],
            }),
          }),
        ]),
      ).toEqual([inline('name', 'anyOf/1/prefixItems/0/properties/name')]);
    });

    it('read the fields under every keyword that applies a schema to the reply or to a value in it, and none under `not`, `if` or `propertyNames`', () => {
      const loose = object({ note: nullable });
      expect(
        leftOut([
          things({
            '200': json({
              patternProperties: { '^x-': loose },
              additionalProperties: loose,
              unevaluatedProperties: loose,
              dependentSchemas: { name: loose },
              ...under('then', loose),
              else: loose,
              contains: loose,
              unevaluatedItems: loose,
              not: loose,
              if: loose,
              propertyNames: loose,
            }),
          }),
        ]),
      ).toEqual(
        [
          'patternProperties/^x-',
          'additionalProperties',
          'unevaluatedProperties',
          'dependentSchemas/name',
          'then',
          'else',
          'contains',
          'unevaluatedItems',
        ]
          .map((path) => inline('note', `${path}/properties/note`))
          .sort(),
      );
    });

    it('read no field under a `then` or `else` that has no `if` beside it, since neither applies', () => {
      const loose = object({ note: nullable });
      expect(
        leftOut([
          things({
            '200': json({
              ...loose,
              ...under('then', loose),
              else: loose,
            }),
          }),
        ]),
      ).toEqual([inline('note', 'properties/note')]);
    });

    it('take a `required` inside `then`, `else` or `dependentSchemas` as conditional, so it makes required only a field declared beside it', () => {
      expect(
        leftOut([
          things({
            '200': json({
              ...object({ note: nullable }),
              if: { required: ['kind'] },
              ...under('then', object({ extra: nullable }, ['note', 'extra'])),
              else: { required: ['note'] },
              dependentSchemas: { note: { required: ['note'] } },
            }),
          }),
        ]),
      ).toEqual([inline('note', 'properties/note')]);
    });

    it('read a `2XX` reply, and credit a reply shared under `components.responses` to that response, whatever the order of operations', () => {
      const shared = { $ref: '#/components/responses/Things' };
      const byOrder = (first: string, second: string) =>
        apiPatternReport(
          {
            name: 'test',
            openapi: {
              paths: {
                '/v1/a': { get: { operationId: first, responses: { '200': shared } } },
                '/v1/b': { get: { operationId: second, responses: { '200': shared } } },
                '/v1/d': {
                  get: {
                    operationId: 'aliases_get',
                    responses: { '200': { $ref: '#/components/responses/Alias' } },
                  },
                },
                '/v1/c': {
                  get: {
                    operationId: 'ranges_get',
                    responses: { '2XX': json(object({ note: nullable })) },
                  },
                },
              },
              components: {
                schemas: {},
                responses: {
                  Things: json(object({ total: nullable })),
                  Alias: { $ref: '#/components/responses/Things' },
                },
              },
            },
          },
          { ...LIMITS, exceptions: {} },
        )
          .violations.filter(({ rule }) => rule === 'reply-field-required')
          .map(({ location }) => location)
          .sort();
      const expected = [
        'test field["note"]["ranges_get"]["responses/2XX/content/application~1json/schema/properties/note"]',
        'test field["total"]["responses:Things"]["content/application~1json/schema/properties/total"]',
      ];
      expect(byOrder('things_get', 'others_get')).toEqual(expected);
      expect(byOrder('others_get', 'things_get')).toEqual(expected);
    });

    it('read only `2xx` JSON replies, never requests or errors', () => {
      const body = (properties: Record<string, unknown>) => ({ type: 'object', properties });
      expect(
        leftOut(
          [
            things(
              {
                '201': json({ $ref: '#/components/schemas/Thing' }),
                '409': json(body({ reason: { type: 'string' } })),
                '200': {
                  content: { 'text/plain': { schema: body({ text: { type: 'string' } }) } },
                },
              },
              { requestBody: json(body({ idempotencyKey: { type: 'string' } })) },
            ),
          ],
          { Thing: body({ summary: { type: 'string' } }) },
        ),
      ).toEqual(['test field["summary"]["Thing"]["properties/summary"]']);
    });
  });

  describe('alias-input-documented', () => {
    const aliasInputViolations = (
      paths: Record<string, unknown>,
      schemas: Record<string, unknown> = {},
    ) =>
      reportPaths(paths, schemas)
        .violations.filter(({ rule }) => rule === 'alias-input-documented')
        .map(({ location }) => location);

    it('require workspace path parameters to say they accept an ID or alias, and reject ID-only or silent descriptions', () => {
      const makeWorkspacePath = (description?: string) => ({
        '/v1/workspaces/{workspaceId}/invitations': {
          post: {
            operationId: 'workspaces_invitations_create',
            parameters: [
              {
                name: 'workspaceId',
                in: 'path',
                required: true,
                schema: { type: 'string', ...(description === undefined ? {} : { description }) },
              },
            ],
            responses: { '200': json({ type: 'object' }) },
          },
        },
      });
      expect(aliasInputViolations(makeWorkspacePath())).toEqual([
        'test input["workspaceId"]["workspaces_invitations_create"]["parameters/path/workspaceId"]',
      ]);
      expect(aliasInputViolations(makeWorkspacePath('Workspace ID.'))).toEqual([
        'test input["workspaceId"]["workspaces_invitations_create"]["parameters/path/workspaceId"]',
      ]);
      expect(aliasInputViolations(makeWorkspacePath('Workspace ID only, not an alias.'))).toEqual([
        'test input["workspaceId"]["workspaces_invitations_create"]["parameters/path/workspaceId"]',
      ]);
      expect(
        aliasInputViolations(
          makeWorkspacePath('Workspace ID only. Accepts a workspace ID or alias.'),
        ),
      ).toEqual([
        'test input["workspaceId"]["workspaces_invitations_create"]["parameters/path/workspaceId"]',
      ]);
      expect(
        aliasInputViolations(
          makeWorkspacePath(
            'Workspace ID or alias. Accepts a workspace ID, current alias, or former alias.',
          ),
        ),
      ).toEqual([]);
    });

    it('require workspace-scoped brain path parameters to say they accept an ID or alias', () => {
      const makeWorkspaceBrainPath = (brainDescription: string) => ({
        '/v1/workspaces/{workspaceId}/brains/{brainId}': {
          get: {
            operationId: 'workspaces_brains_get',
            parameters: [
              {
                name: 'workspaceId',
                in: 'path',
                required: true,
                schema: { type: 'string', description: 'Workspace ID or alias.' },
              },
              {
                name: 'brainId',
                in: 'path',
                required: true,
                schema: { type: 'string', description: brainDescription },
              },
            ],
            responses: { '200': json({ type: 'object' }) },
          },
        },
      });
      expect(aliasInputViolations(makeWorkspaceBrainPath('Brain ID.'))).toEqual([
        'test input["brainId"]["workspaces_brains_get"]["parameters/path/brainId"]',
      ]);
      expect(aliasInputViolations(makeWorkspaceBrainPath('Brain ID only, not an alias.'))).toEqual([
        'test input["brainId"]["workspaces_brains_get"]["parameters/path/brainId"]',
      ]);
      expect(
        aliasInputViolations(
          makeWorkspaceBrainPath('Brain ID, or the current or a former alias of the brain.'),
        ),
      ).toEqual([]);
    });

    it('require canonical /v1/brains/{brainId} paths to state ID only and point to the alias path form', () => {
      const makeBrainPath = (brainDescription: string) => ({
        '/v1/brains/{brainId}/documents': {
          get: {
            operationId: 'brains_documents_list',
            parameters: [
              {
                name: 'brainId',
                in: 'path',
                required: true,
                schema: { type: 'string', description: brainDescription },
              },
            ],
            responses: { '200': json({ type: 'object' }) },
          },
        },
      });
      expect(aliasInputViolations(makeBrainPath('Brain ID.'))).toEqual([
        'test input["brainId"]["brains_documents_list"]["parameters/path/brainId"]',
      ]);
      expect(aliasInputViolations(makeBrainPath('Brain ID or alias.'))).toEqual([
        'test input["brainId"]["brains_documents_list"]["parameters/path/brainId"]',
      ]);
      expect(aliasInputViolations(makeBrainPath('Brain ID only, not an alias.'))).toEqual([
        'test input["brainId"]["brains_documents_list"]["parameters/path/brainId"]',
      ]);
      expect(
        aliasInputViolations(
          makeBrainPath(
            'Brain ID only, not an alias. On Cloud, address by alias via /v1/workspaces/{workspaceId}/brains/{brainId}.',
          ),
        ),
      ).toEqual([]);
    });

    it('require query and nested JSON request body workspace/brain inputs (including $ref and anyOf) to state ID-only or ID-or-alias', () => {
      const invalid = aliasInputViolations(
        {
          '/v1/notifications/read': {
            post: {
              operationId: 'notifications_markRead',
              parameters: [
                {
                  name: 'workspaceId',
                  in: 'query',
                  schema: { type: 'string', description: 'Filter by workspace.' },
                },
                {
                  name: 'targetWorkspaceId',
                  in: 'query',
                  schema: { type: 'string', description: 'Destination workspace.' },
                },
                {
                  name: 'documentId',
                  in: 'query',
                  schema: { type: 'string', description: 'Document ID.' },
                },
              ],
              requestBody: json({
                anyOf: [
                  {
                    type: 'object',
                    properties: {
                      brainId: { $ref: '#/components/schemas/PlainBrainId' },
                    },
                  },
                  {
                    type: 'object',
                    properties: {
                      brains: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            brainId: { type: 'string', description: 'Brain ID.' },
                          },
                        },
                      },
                    },
                  },
                ],
              }),
              responses: {
                '200': json({
                  type: 'object',
                  properties: {
                    workspaceId: { type: 'string', description: 'Workspace ID.' },
                    brainId: { type: 'string', description: 'Brain ID.' },
                  },
                }),
              },
            },
          },
        },
        {
          PlainBrainId: { type: 'string', description: 'Brain ID.' },
        },
      );
      expect(invalid).toEqual([
        'test input["brainId"]["notifications_markRead"]["requestBody/content/application~1json/schema/anyOf/0/properties/brainId"]',
        'test input["brainId"]["notifications_markRead"]["requestBody/content/application~1json/schema/anyOf/1/properties/brains/items/properties/brainId"]',
        'test input["targetWorkspaceId"]["notifications_markRead"]["parameters/query/targetWorkspaceId"]',
        'test input["workspaceId"]["notifications_markRead"]["parameters/query/workspaceId"]',
      ]);

      const valid = aliasInputViolations(
        {
          '/v1/notifications/read': {
            post: {
              operationId: 'notifications_markRead',
              parameters: [
                {
                  name: 'workspaceId',
                  in: 'query',
                  schema: { type: 'string', description: 'Workspace ID or alias.' },
                },
                {
                  name: 'targetWorkspaceId',
                  in: 'query',
                  schema: { type: 'string', description: 'Workspace ID only, not an alias.' },
                },
                {
                  name: 'documentId',
                  in: 'query',
                  schema: { type: 'string', description: 'Document ID.' },
                },
              ],
              requestBody: json({
                anyOf: [
                  {
                    type: 'object',
                    properties: {
                      brainId: { $ref: '#/components/schemas/DescribedBrainId' },
                    },
                  },
                  {
                    type: 'object',
                    properties: {
                      brains: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            brainId: {
                              type: 'string',
                              description: 'Brain ID only, not an alias.',
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              }),
              responses: {
                '200': json({
                  type: 'object',
                  properties: {
                    workspaceId: { type: 'string', description: 'Workspace ID.' },
                    brainId: { type: 'string', description: 'Brain ID.' },
                  },
                }),
              },
            },
          },
        },
        {
          DescribedBrainId: { type: 'string', description: 'Brain ID only, not an alias.' },
        },
      );
      expect(valid).toEqual([]);

      const contradictoryAndComponent = aliasInputViolations(
        {
          '/v1/batches': {
            post: {
              operationId: 'batches_create',
              parameters: [
                {
                  name: 'workspaceId',
                  in: 'query',
                  schema: {
                    type: 'string',
                    description: 'Workspace ID only. Accepts a workspace ID or alias.',
                  },
                },
              ],
              requestBody: json({ $ref: '#/components/schemas/BatchInput' }),
              responses: { '200': json({ type: 'object' }) },
            },
          },
        },
        {
          BatchInput: {
            type: 'object',
            properties: {
              brainIds: { type: 'array', description: 'Target brains.' },
            },
          },
        },
      );
      expect(contradictoryAndComponent).toEqual([
        'test input["brainIds"]["batches_create"]["requestBody/content/application~1json/schema/properties/brainIds"]',
        'test input["workspaceId"]["batches_create"]["parameters/query/workspaceId"]',
      ]);
    });
  });

  describe('kind-is-discriminator', () => {
    const object = (properties: Record<string, unknown>) => ({
      type: 'object',
      properties,
      required: Object.keys(properties),
    });
    const kindConst = (value: string) => ({ type: 'string', const: value });
    const badKinds = (
      operations: Record<string, unknown>[],
      schemas: Record<string, unknown> = {},
    ) =>
      report(operations, schemas)
        .violations.filter(({ rule }) => rule === 'kind-is-discriminator')
        .map(({ location }) => location);

    it('pass a kind that holds one literal on each branch of a union, even when the branches share every other field', () => {
      const workspace = (kind: string) =>
        object({ kind: kindConst(kind), name: { type: 'string' } });
      expect(
        badKinds(
          [
            {
              operationId: 'workspaces_create',
              requestBody: json({
                oneOf: [
                  object({ kind: kindConst('personal') }),
                  object({ kind: { type: 'string', enum: ['team'] }, name: { type: 'string' } }),
                ],
              }),
              responses: { '201': json({ $ref: '#/components/schemas/Workspace' }) },
            },
          ],
          {
            Workspace: {
              oneOf: [
                { $ref: '#/components/schemas/PersonalWorkspace' },
                { $ref: '#/components/schemas/TeamWorkspace' },
              ],
            },
            PersonalWorkspace: workspace('personal'),
            TeamWorkspace: workspace('team'),
          },
        ),
      ).toEqual([]);
    });

    it('allows an excluded kind list only on the fallback branch of an open reply', () => {
      const fallback = object({ kind: { type: 'string', not: { enum: ['team'] } } });
      const ref = { $ref: '#/components/schemas/UnknownWorkspace' };
      const reply = {
        'x-openknowledge-open-union': true,
        oneOf: [object({ kind: kindConst('team') }), ref],
      };
      const list = { operationId: 'workspaces_list', responses: { '200': json(reply) } };
      const schemas = { UnknownWorkspace: fallback };
      expect(badKinds([list], schemas)).toEqual([]);
      const nullable = { ...reply, oneOf: [ref, { type: 'null' }] };
      expect(badKinds([{ ...list, responses: { '200': json(nullable) } }], schemas)).toEqual([
        'test kind["UnknownWorkspace"]',
      ]);
      expect(
        badKinds(
          [
            list,
            {
              operationId: 'workspaces_create',
              requestBody: json(fallback),
              responses: { '200': json(fallback) },
            },
          ],
          schemas,
        ),
      ).toEqual([
        'test kind["workspaces_create"]["requestBody/content/application~1json/schema"]',
        'test kind["workspaces_create"]["responses/200/content/application~1json/schema"]',
      ]);
      expect(
        badKinds(
          [
            list,
            {
              operationId: 'workspaces_create',
              requestBody: json(ref),
              responses: {},
            },
          ],
          schemas,
        ),
      ).toEqual(['test kind["UnknownWorkspace"]']);
    });

    it('report a kind that can hold several values in one schema, open or closed, or holds free text', () => {
      expect(
        badKinds(
          [
            {
              operationId: 'things_move',
              requestBody: json(
                object({
                  kind: { type: 'string', enum: ['file', 'folder'] },
                  path: { type: 'string' },
                }),
              ),
              responses: {
                '200': json({
                  oneOf: [
                    object({ kind: { type: 'string', enum: ['document', 'asset'] } }),
                    object({ kind: kindConst('symlink') }),
                  ],
                }),
              },
            },
            {
              operationId: 'things_list',
              responses: {
                '200': json(
                  object({
                    items: {
                      type: 'array',
                      items: object({ kind: { type: 'string' }, id: { type: 'string' } }),
                    },
                  }),
                ),
              },
            },
          ],
          {},
        ),
      ).toEqual([
        'test kind["things_list"]["responses/200/content/application~1json/schema/properties/items/items"]',
        'test kind["things_move"]["requestBody/content/application~1json/schema"]',
        'test kind["things_move"]["responses/200/content/application~1json/schema/oneOf/0"]',
      ]);
      expect(
        badKinds(
          [
            {
              operationId: 'workspaces_get',
              responses: { '200': json({ $ref: '#/components/schemas/Workspace' }) },
            },
          ],
          {
            Workspace: object({
              kind: { type: 'string', 'x-extensible-enum': ['personal', 'team'] },
              name: { type: 'string' },
            }),
          },
        ),
      ).toEqual(['test kind["Workspace"]']);
    });
  });

  describe('union-kind-discriminator', () => {
    const object = (
      properties: Record<string, unknown>,
      required: string[] = Object.keys(properties),
    ) => ({
      type: 'object',
      properties,
      required,
    });
    const variant = (kind: unknown, extra: Record<string, unknown> = {}) =>
      object({ kind, ...extra });
    const kindConst = (value: unknown) => ({ type: 'string', const: value });
    const post = (fields: Record<string, unknown>) => ({
      operationId: 'things_create',
      responses: {},
      ...fields,
    });
    const badUnions = (
      operations: Record<string, unknown>[],
      schemas: Record<string, unknown> = {},
    ) =>
      report(operations, schemas)
        .violations.filter(({ rule }) => rule === 'union-kind-discriminator')
        .map(({ location }) => location);

    it('checks known kinds even when a disjoint fallback handles future kinds', () => {
      const errors = (second: string, excluded: string[]) =>
        badUnions([
          post({
            responses: {
              '200': json({
                'x-openknowledge-open-union': true,
                oneOf: [
                  variant(kindConst('document')),
                  variant(kindConst(second)),
                  variant({ type: 'string', not: { enum: excluded } }),
                ],
              }),
            },
          }),
        ]);
      expect(errors('asset', ['document', 'asset'])).toEqual([]);
      expect(errors('document', ['document'])).toHaveLength(1);
      expect(errors('asset', ['document'])).toHaveLength(1);
    });

    it('pass object unions whose non-null branches each require a disjoint snake_case const or closed enum kind', () => {
      const target = {
        oneOf: [
          variant(kindConst('doc'), { docId: { type: 'string' } }),
          variant(kindConst('external_url'), { url: { type: 'string' } }),
          variant({ type: 'string', enum: ['folder', 'asset'] }, { path: { type: 'string' } }),
          { type: 'null' },
        ],
      };
      expect(
        badUnions(
          [
            post({
              requestBody: json({ $ref: '#/components/schemas/Target' }),
              responses: { '201': json(target) },
            }),
          ],
          { Target: target },
        ),
      ).toEqual([]);
    });

    it('report unions distinguished by field presence, another discriminator field, a boolean, or an optional kind', () => {
      expect(
        badUnions([
          post({
            operationId: 'by_presence',
            requestBody: json({
              anyOf: [
                object({ threadId: { type: 'string' } }),
                object({ workspaceId: { type: 'string' } }),
              ],
            }),
          }),
          post({
            operationId: 'by_status',
            responses: {
              '200': json({
                oneOf: [
                  object({ status: kindConst('current'), text: { type: 'string' } }),
                  object({ status: kindConst('lost') }),
                ],
              }),
            },
          }),
          post({
            operationId: 'by_boolean',
            responses: {
              '200': json({
                oneOf: [
                  object({ complete: { type: 'boolean', const: true } }),
                  object({
                    complete: { type: 'boolean', const: false },
                    cursor: { type: 'string' },
                  }),
                ],
              }),
            },
          }),
          post({
            operationId: 'optional_kind',
            requestBody: json({
              anyOf: [
                object({ kind: kindConst('workspace'), email: { type: 'string' } }, ['email']),
                variant(kindConst('file'), { documentId: { type: 'string' } }),
              ],
            }),
          }),
        ]),
      ).toEqual([
        'test union["by_boolean"]["responses/200/content/application~1json/schema"]',
        'test union["by_presence"]["requestBody/content/application~1json/schema"]',
        'test union["by_status"]["responses/200/content/application~1json/schema"]',
        'test union["optional_kind"]["requestBody/content/application~1json/schema"]',
      ]);
    });

    it('report non-snake_case, open-enum, non-string, and duplicate kind values across branches', () => {
      expect(
        badUnions([
          post({
            operationId: 'kebab_kind',
            responses: {
              '200': json({
                oneOf: [variant(kindConst('sha256')), variant(kindConst('sha256-parts'))],
              }),
            },
          }),
          post({
            operationId: 'camel_kind',
            requestBody: json({
              oneOf: [variant(kindConst('snapshot')), variant(kindConst('afterOperation'))],
            }),
          }),
          post({
            operationId: 'open_enum_kind',
            responses: {
              '200': json({
                oneOf: [
                  variant({ type: 'string', 'x-extensible-enum': ['applied'] }),
                  variant({ type: 'string', 'x-extensible-enum': ['refused'] }),
                ],
              }),
            },
          }),
          post({
            operationId: 'duplicate_kind',
            responses: {
              '200': json({
                oneOf: [
                  variant({ type: 'string', enum: ['file', 'page'] }),
                  variant(kindConst('page')),
                ],
              }),
            },
          }),
          post({
            operationId: 'numeric_kind',
            responses: {
              '200': json({
                oneOf: [
                  variant({ type: 'integer', const: 1 }),
                  variant({ type: 'integer', const: 2 }),
                ],
              }),
            },
          }),
        ]),
      ).toEqual([
        'test union["camel_kind"]["requestBody/content/application~1json/schema"]',
        'test union["duplicate_kind"]["responses/200/content/application~1json/schema"]',
        'test union["kebab_kind"]["responses/200/content/application~1json/schema"]',
        'test union["numeric_kind"]["responses/200/content/application~1json/schema"]',
        'test union["open_enum_kind"]["responses/200/content/application~1json/schema"]',
      ]);
    });

    it('leave nullable wrappers, primitive or JSON-value unions, single-object anyOf constraint overlays, and error responses alone', () => {
      const jsonValue = {
        anyOf: [
          { type: 'string' },
          { type: 'number' },
          { type: 'boolean' },
          { type: 'array' },
          { type: 'object' },
        ],
      };
      const cellValue = {
        anyOf: [
          { type: 'string' },
          { type: 'number' },
          object({ b64: { type: 'string' } }),
          { type: 'null' },
        ],
      };
      const settingsPatch = {
        type: 'object',
        properties: {
          set: { type: 'object' },
          reset: { type: 'array', items: { type: 'string' } },
        },
        anyOf: [
          { required: ['set'], properties: { set: { minProperties: 1 } } },
          { required: ['reset'], properties: { reset: { minItems: 1 } } },
        ],
      };
      expect(
        badUnions([
          post({
            requestBody: json(settingsPatch),
            responses: {
              '200': json(
                object({
                  nullableObj: { anyOf: [object({ id: { type: 'string' } }), { type: 'null' }] },
                  host: { anyOf: [{ type: 'string', enum: ['claude'] }, kindConst('agents')] },
                  value: jsonValue,
                  cell: cellValue,
                }),
              ),
              '409': json({
                anyOf: [
                  object({ reason: { type: 'string' } }),
                  object({ type: { type: 'string' } }),
                ],
              }),
            },
          }),
        ]),
      ).toEqual([]);
    });

    it('report a oneOf over properties of an enclosing object schema, an anyOf adding new fields directly or via allOf, and unions admitting non-object values', () => {
      expect(
        badUnions([
          post({
            operationId: 'parent_oneof',
            requestBody: json({
              type: 'object',
              properties: { a: { type: 'string' }, b: { type: 'string' } },
              oneOf: [{ required: ['a'] }, { required: ['b'] }],
            }),
          }),
          post({
            operationId: 'parent_anyof_new_fields',
            requestBody: json({
              type: 'object',
              properties: { id: { type: 'string' } },
              anyOf: [
                { required: ['url'], properties: { url: { type: 'string' } } },
                { required: ['fileId'], properties: { fileId: { type: 'string' } } },
              ],
            }),
          }),
          post({
            operationId: 'parent_anyof_allof_fields',
            requestBody: json({
              type: 'object',
              properties: { id: { type: 'string' } },
              anyOf: [
                { allOf: [{ required: ['url'], properties: { url: { type: 'string' } } }] },
                { allOf: [{ required: ['fileId'], properties: { fileId: { type: 'string' } } }] },
              ],
            }),
          }),
          post({
            operationId: 'parent_oneof_narrowed_kind',
            requestBody: json({
              type: 'object',
              required: ['kind'],
              properties: { kind: { type: 'string' } },
              oneOf: [
                {
                  properties: { kind: kindConst('file'), id: { type: 'string' } },
                  required: ['id'],
                },
                {
                  properties: { kind: kindConst('folder'), path: { type: 'string' } },
                  required: ['path'],
                },
              ],
            }),
          }),
          post({
            operationId: 'mixed_primitive',
            responses: {
              '200': json({
                anyOf: [
                  variant(kindConst('first')),
                  variant(kindConst('second')),
                  { type: 'string' },
                ],
              }),
            },
          }),
          post({
            operationId: 'mixed_type_array',
            responses: {
              '200': json({
                anyOf: [
                  {
                    type: ['object', 'string'],
                    required: ['kind'],
                    properties: { kind: kindConst('file') },
                  },
                  variant(kindConst('folder')),
                ],
              }),
            },
          }),
          post({
            operationId: 'nested_object_wrapper_mixed_primitive',
            responses: {
              '200': json({
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    oneOf: [variant(kindConst('alpha')), variant(kindConst('beta'))],
                  },
                ],
              }),
            },
          }),
        ]),
      ).toEqual([
        'test union["mixed_primitive"]["responses/200/content/application~1json/schema"]',
        'test union["mixed_type_array"]["responses/200/content/application~1json/schema"]',
        'test union["nested_object_wrapper_mixed_primitive"]["responses/200/content/application~1json/schema"]',
        'test union["parent_anyof_allof_fields"]["requestBody/content/application~1json/schema"]',
        'test union["parent_anyof_new_fields"]["requestBody/content/application~1json/schema"]',
        'test union["parent_oneof"]["requestBody/content/application~1json/schema"]',
      ]);
    });

    it('resolve allOf, nested wrapper unions (with or without type: object), cross-level duplicates, and shared components while ignoring not, if, and propertyNames', () => {
      const base = object({ id: { type: 'string' } });
      const nestedPass = {
        oneOf: [
          { allOf: [{ $ref: '#/components/schemas/Base' }, variant(kindConst('alpha'))] },
          {
            type: 'object',
            oneOf: [variant(kindConst('beta')), variant(kindConst('gamma'))],
          },
        ],
      };
      const nestedDuplicate = {
        oneOf: [
          variant(kindConst('alpha')),
          {
            oneOf: [variant(kindConst('alpha')), variant(kindConst('beta'))],
          },
        ],
      };
      const bad = {
        oneOf: [object({ a: { type: 'string' } }), object({ b: { type: 'string' } })],
      };
      expect(
        apiPatternReport(
          {
            name: 'test',
            openapi: {
              paths: {
                '/v1/things': {
                  post: {
                    operationId: 'things_create',
                    requestBody: { $ref: '#/components/requestBodies/SharedInput' },
                    responses: {
                      '200': { $ref: '#/components/responses/SharedOutput' },
                      '201': json({
                        ...nestedPass,
                        not: bad,
                        if: bad,
                        propertyNames: bad,
                      }),
                      '202': json(nestedDuplicate),
                    },
                  },
                },
              },
              components: {
                schemas: { Base: base, SharedBad: bad },
                requestBodies: { SharedInput: json(bad) },
                responses: { SharedOutput: json({ $ref: '#/components/schemas/SharedBad' }) },
              },
            },
          },
          { ...LIMITS, exceptions: {} },
        )
          .violations.filter(({ rule }) => rule === 'union-kind-discriminator')
          .map(({ location }) => location),
      ).toEqual([
        'test union["SharedBad"]',
        'test union["requestBodies:SharedInput"]["content/application~1json/schema"]',
        'test union["things_create"]["responses/202/content/application~1json/schema"]',
      ]);
    });
  });

  describe('reply-reference-objects', () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const string = { type: 'string' };
    const strings = { type: 'array', items: string };
    const object = (properties: Record<string, unknown>) => ({
      type: 'object',
      properties,
      required: Object.keys(properties),
    });
    const reading = (reply: unknown, status = '200') => ({
      '/v1/things/{thingId}': {
        get: { operationId: 'things_get', responses: { [status]: json(reply) } },
      },
    });
    const located = (
      rule: ApiPatternRule,
      paths: Record<string, unknown>,
      schemas: Record<string, unknown> = {},
    ) =>
      reportPaths(paths, schemas)
        .violations.filter((violation) => violation.rule === rule)
        .map(({ location }) => location)
        .sort();
    const rules = (paths: Record<string, unknown>, schemas: Record<string, unknown> = {}) =>
      located('reply-reference-objects', paths, schemas);

    it('report an array of strings named `…Ids` in a reply, under the operation or the component that declares it, nullable or not', () => {
      expect(
        rules(reading(object({ id: string, workspaceIds: strings, removal: ref('Removal') })), {
          Removal: object({ memberIDs: { anyOf: [strings, { type: 'null' }] } }),
        }),
      ).toEqual(['test field["memberIDs"]["Removal"]', 'test field["workspaceIds"]["things_get"]']);
    });

    it('report an ID-string list that is only one branch of a union, of the field or of its items', () => {
      expect(
        rules(
          reading(
            object({
              id: string,
              workspaceIds: { oneOf: [strings, { type: 'array', items: ref('Owner') }] },
              memberIds: { type: 'array', items: { oneOf: [string, ref('Owner')] } },
            }),
          ),
          { Owner: object({ id: string, name: string }) },
        ),
      ).toEqual([
        'test field["memberIds"]["things_get"]',
        'test field["workspaceIds"]["things_get"]',
      ]);
    });

    it('pass arrays of reference objects and of whole resources, and an array of strings that are not IDs', () => {
      expect(
        rules(
          reading(
            object({
              id: string,
              workspaces: { type: 'array', items: object({ workspaceId: string }) },
              documents: { type: 'array', items: object({ brainId: string, documentId: string }) },
              owners: { type: 'array', items: ref('Owner') },
              tags: strings,
            }),
          ),
          { Owner: object({ id: string, name: string }) },
        ),
      ).toEqual([]);
    });

    it('leave a request body and an error reply that hold arrays of ID strings', () => {
      expect(
        rules({
          '/v1/things': {
            post: {
              operationId: 'things_create',
              requestBody: json(object({ brainIds: strings })),
              responses: { '400': json(object({ brainIds: strings })) },
            },
          },
        }),
      ).toEqual([]);
    });

    it('let record-has-id read a row of a named array that holds only IDs and `kind` as a reference, and a row with any other field as a record', () => {
      expect(
        located(
          'record-has-id',
          reading(
            object({
              id: string,
              workspaces: {
                type: 'array',
                items: object({
                  workspaceId: string,
                  kind: { type: 'string', const: 'workspace' },
                }),
              },
              members: { type: 'array', items: object({ memberId: string, name: string }) },
            }),
          ),
        ),
      ).toEqual(['test record["memberId"]["things_get"]["properties/members/items"]']);
    });
  });
});

describe('no-internal-reply-fields', () => {
  const string = { type: 'string' };
  const object = (properties: Record<string, unknown>) => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
  });
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const located = (openapi: Record<string, unknown>) =>
    apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
      .violations.filter(({ rule }) => rule === 'no-internal-reply-fields')
      .map(({ location }) => location)
      .sort();

  it('reports a listed name in a success reply, inline or through a $ref, at any depth and in any branch', () => {
    expect(
      located({
        paths: {
          '/v1/things/{thingId}': {
            get: {
              operationId: 'things_get',
              responses: {
                '200': json(
                  object({
                    id: string,
                    elapsedMs: { type: 'number' },
                    runs: { type: 'array', items: { oneOf: [ref('Run'), { type: 'null' }] } },
                  }),
                ),
              },
            },
          },
        },
        components: {
          schemas: {
            Run: object({ id: string, detail: ref('RunDetail') }),
            RunDetail: object({ jobId: string, failureReason: string }),
          },
        },
      }),
    ).toEqual([
      'test field["elapsedMs"]["things_get"]',
      'test field["failureReason"]["RunDetail"]',
      'test field["jobId"]["RunDetail"]',
    ]);
  });

  it('reports a listed name reachable only through an error reply shared under components, in any media type', () => {
    expect(
      located({
        paths: {
          '/v1/things': {
            post: {
              operationId: 'things_create',
              responses: {
                '201': json(object({ id: string })),
                '409': { $ref: '#/components/responses/Conflict' },
                '503': { content: { 'application/problem+json': { schema: ref('Busy') } } },
              },
            },
          },
        },
        components: {
          responses: { Conflict: json(object({ data: object({ deliveryId: string }) })) },
          schemas: { Busy: object({ queueId: string }) },
        },
      }),
    ).toEqual(['test field["deliveryId"]["things_create"]', 'test field["queueId"]["Busy"]']);
  });

  it('reports a listed name in a streamed item schema, a content schema, a key that propertyNames allows, and under a property named like a keyword', () => {
    expect(
      located({
        paths: {
          '/v1/things/stream': {
            get: {
              operationId: 'things_stream',
              responses: {
                '200': {
                  content: {
                    'application/jsonl': { itemSchema: object({ id: string, jobId: string }) },
                    'text/plain': {
                      schema: {
                        type: 'string',
                        contentSchema: object({ elapsedMs: { type: 'number' } }),
                      },
                    },
                  },
                },
              },
            },
          },
          '/v1/things/{thingId}': {
            get: {
              operationId: 'things_get',
              responses: {
                '200': json(
                  object({
                    id: string,
                    byKey: {
                      type: 'object',
                      propertyNames: { enum: ['ready', 'queueId'] },
                      additionalProperties: string,
                    },
                    description: object({ deliveryId: string }),
                    byRefKey: {
                      type: 'object',
                      propertyNames: ref('InternalKey'),
                      additionalProperties: string,
                    },
                    byBranchKey: {
                      type: 'object',
                      propertyNames: { anyOf: [{ const: 'ready' }, { enum: ['appliedRevision'] }] },
                      additionalProperties: string,
                    },
                  }),
                ),
              },
            },
          },
        },
        components: { schemas: { InternalKey: { type: 'string', const: 'failureReason' } } },
      }),
    ).toEqual([
      'test field["appliedRevision"]["things_get"]',
      'test field["deliveryId"]["things_get"]',
      'test field["elapsedMs"]["things_stream"]',
      'test field["failureReason"]["things_get"]',
      'test field["jobId"]["things_stream"]',
      'test field["queueId"]["things_get"]',
    ]);
  });

  it('passes generic names with a caller role, and a listed name a request sends or a parameter takes', () => {
    expect(
      located({
        paths: {
          '/v1/things/{thingId}': {
            put: {
              operationId: 'things_update',
              parameters: [{ name: 'jobId', in: 'query', schema: string }],
              requestBody: json(object({ appliedRevision: string, deliveries: string })),
              responses: {
                '200': json(
                  object({
                    id: string,
                    revision: string,
                    version: string,
                    sequence: { type: 'integer' },
                    operationId: string,
                    startedAt: string,
                    code: string,
                    reason: string,
                  }),
                ),
              },
            },
          },
        },
      }),
    ).toEqual([]);
  });

  it('reports a listed name in a Cloud tool output or one of its operation outputs, and passes generic names', () => {
    expect(
      internalToolOutputFields({
        tools: {
          brains: {
            inputSchema: object({ failureReason: string }),
            outputSchema: { anyOf: [object({ id: string, reopeningStartedAt: string })] },
            operationOutputs: {
              get: object({ id: string, revision: string, status: string }),
              list: object({
                items: { type: 'array', items: object({ deliveryIds: string }) },
              }),
            },
          },
          search: { outputSchema: object({ items: { type: 'array' }, code: string }) },
        },
      }),
    ).toEqual(['field["deliveryIds"]["brains.list"]', 'field["reopeningStartedAt"]["brains"]']);
  });
});

describe('union-branch-named', () => {
  const unnamed = (openapi: Record<string, unknown>) =>
    apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
      .violations.filter(({ rule }) => rule === 'union-branch-named')
      .map(({ location }) => location);
  const thing = { $ref: '#/components/schemas/Thing' };
  const fields = (name: string) => ({
    type: 'object',
    properties: { [name]: { type: 'string' } },
    required: [name],
  });
  const reply = (schema: unknown) => ({
    content: { 'application/json': { schema } },
    description: 'Reply.',
  });

  it('report each union that holds a branch with fields of its own, in a component, a field, a request body or an error reply', () => {
    expect(
      unnamed({
        components: {
          schemas: {
            Thing: fields('name'),
            Target: { oneOf: [fields('documentId'), thing] },
            Share: {
              type: 'object',
              properties: { sharedBy: { anyOf: [fields('userId'), { type: 'null' }] } },
            },
          },
        },
        paths: {
          '/v1/things': {
            post: {
              operationId: 'things_create',
              requestBody: reply({ oneOf: [fields('label'), fields('tag')] }),
              responses: {
                '200': reply(thing),
                '409': reply({
                  type: 'object',
                  properties: { data: { anyOf: [fields('reason'), thing] } },
                }),
              },
            },
          },
        },
      }),
    ).toEqual([
      'test union["Share"]["properties/sharedBy"]',
      'test union["Target"]',
      'test union["things_create"]["requestBody/content/application~1json/schema"]',
      'test union["things_create"]["responses/409/content/application~1json/schema/properties/data"]',
    ]);
  });

  it('pass named branches, null, scalar and list branches, a map of further values, and an anyOf that only constrains its parent object', () => {
    expect(
      unnamed({
        components: {
          schemas: {
            Thing: fields('name'),
            Other: fields('label'),
            Either: { oneOf: [thing, { $ref: '#/components/schemas/Other' }] },
            Maybe: { anyOf: [thing, { type: 'null' }] },
            Value: {
              anyOf: [
                { type: 'string' },
                { type: 'number' },
                { type: 'array', items: { $ref: '#/components/schemas/Value' } },
                { type: 'object', additionalProperties: { $ref: '#/components/schemas/Value' } },
                { type: 'object', properties: {} },
              ],
            },
            Change: {
              type: 'object',
              properties: { set: { type: 'object' }, reset: { type: 'array' } },
              anyOf: [
                { required: ['set'], properties: { set: { minProperties: 1 } } },
                { required: ['reset'], properties: { reset: { minItems: 1 } } },
              ],
            },
          },
        },
        paths: {},
      }),
    ).toEqual([]);
  });

  it('report an anyOf whose branches add a field the parent object does not declare, or that has no parent object', () => {
    expect(
      unnamed({
        components: {
          schemas: {
            Widened: {
              type: 'object',
              properties: { set: { type: 'object' } },
              anyOf: [
                { required: ['set'], properties: { set: { minProperties: 1 } } },
                { required: ['reset'], properties: { reset: { minItems: 1 } } },
              ],
            },
            Loose: {
              anyOf: [
                { required: ['set'], properties: { set: { minProperties: 1 } } },
                { required: ['reset'], properties: { reset: { minItems: 1 } } },
              ],
            },
          },
        },
        paths: {},
      }),
    ).toEqual(['test union["Loose"]', 'test union["Widened"]']);
  });
});

describe('vendor prefix rules', () => {
  const located = (openapi: Record<string, unknown>, rule: ApiPatternRule) =>
    apiPatternReport({ name: 'test', openapi }, { ...LIMITS, exceptions: {} })
      .violations.filter((violation) => violation.rule === rule)
      .map(({ location }) => location);
  const header = (name: string, location = 'header') => ({
    name,
    in: location,
    schema: { type: 'string' },
  });
  const withHeaders = (
    parameters: readonly unknown[],
    headers: Record<string, unknown> = {},
    components: Record<string, unknown> = {},
  ) => ({
    paths: {
      '/v1/things': {
        post: {
          operationId: 'things_create',
          parameters,
          responses: { '200': { description: 'Created.', headers } },
        },
      },
    },
    components: { schemas: {}, ...components },
  });

  describe('header-name-prefix', () => {
    it('report a request or reply header named outside the vendor prefix, once per name, wherever the document declares it', () => {
      expect(
        located(
          withHeaders(
            [header('x-ok-thing'), header('X-Thing'), header('OpenKnowledge-Thing')],
            { 'x-ok-thing': { schema: { type: 'string' } }, 'ok-thing': {} },
            {
              parameters: { Named: header('x-named') },
              responses: { Shared: { description: 'Shared.', headers: { 'x-shared': {} } } },
              securitySchemes: { Key: { type: 'apiKey', in: 'header', name: 'x-key' } },
            },
          ),
          'header-name-prefix',
        ),
      ).toEqual([
        'test header:OpenKnowledge-Thing',
        'test header:X-Thing',
        'test header:ok-thing',
        'test header:x-key',
        'test header:x-named',
        'test header:x-ok-thing',
        'test header:x-shared',
      ]);
    });

    it('pass a lowercase openknowledge- header, a standard header in any case, the named exceptions, and names that are not headers', () => {
      expect(
        located(
          withHeaders(
            [
              header('openknowledge-thing'),
              header('idempotency-key'),
              header('If-Match'),
              header('traceparent'),
              header('x-request-id'),
              header('x-captcha-response'),
              header('x-thing', 'query'),
            ],
            {
              'Retry-After': {},
              ETag: {},
              'X-Retry-After': {},
              'openknowledge-min-app-version': {},
            },
            {
              securitySchemes: {
                Session: { type: 'apiKey', in: 'cookie', name: '__Secure-session' },
              },
            },
          ),
          'header-name-prefix',
        ),
      ).toEqual([]);
    });
  });

  describe('extension-name-prefix', () => {
    it('report an extension named outside the vendor prefix on any object the document holds, once per name', () => {
      expect(
        located(
          {
            info: { 'x-thing': true },
            tags: [{ name: 'Things', 'x-ok': {} }],
            paths: {
              'x-paths-note': true,
              '/v1/things': {
                get: {
                  operationId: 'things_get',
                  'x-ok': { effect: 'read' },
                  responses: {
                    'x-responses-note': true,
                    default: { description: 'Refused.', 'x-ok-problem-types': {} },
                    '200': {
                      description: 'A thing.',
                      content: {
                        'application/json': {
                          schema: { type: 'object', properties: { id: { 'x-ok': 1 } } },
                        },
                      },
                    },
                  },
                },
              },
            },
            components: { schemas: { Thing: { type: 'object', 'x-open-knowledge-kind': 'a' } } },
          },
          'extension-name-prefix',
        ),
      ).toEqual([
        'test extension:x-ok',
        'test extension:x-ok-problem-types',
        'test extension:x-open-knowledge-kind',
        'test extension:x-paths-note',
        'test extension:x-responses-note',
        'test extension:x-thing',
      ]);
    });

    it('pass the vendor extensions and those another tool defines, and leave names, example data and extension values alone', () => {
      expect(
        located(
          {
            'x-tagGroups': [{ name: 'All', tags: ['Things'], 'x-inside': true }],
            tags: [{ name: 'Things', 'x-displayName': 'Things' }],
            security: [{ 'x-scheme': [] }],
            paths: {
              '/v1/things': {
                get: {
                  operationId: 'things_get',
                  'x-openknowledge': { effect: 'read', 'x-inside': true },
                  'x-stability-level': 'beta',
                  'x-sunset': '2027-01-01',
                  'x-openknowledge-replacement': 'things_list',
                  responses: {
                    '200': {
                      description: 'A thing.',
                      headers: { 'x-request-id': { schema: { type: 'string' } } },
                      content: {
                        'application/json': {
                          schema: {
                            type: 'object',
                            properties: {
                              'x-field': { type: 'string', 'x-extensible-enum': ['a'] },
                              state: {
                                type: 'string',
                                enum: ['a'],
                                'x-openknowledge-closed-enum': true,
                                default: { 'x-default': 1 },
                              },
                            },
                          },
                          example: { 'x-example': 1 },
                        },
                      },
                    },
                  },
                },
              },
            },
            components: {
              schemas: { 'x-named': { type: 'object' } },
              securitySchemes: {
                Key: {
                  type: 'oauth2',
                  flows: { clientCredentials: { tokenUrl: '/t', scopes: { 'x-scope': '' } } },
                },
              },
              examples: { Thing: { value: { 'x-example': 1 } } },
            },
          },
          'extension-name-prefix',
        ),
      ).toEqual([]);
    });
  });
});

describe('error-reply-body', () => {
  const errorBody = { $ref: '#/components/schemas/ErrorBody' };
  const coded = (code: string) => ({
    allOf: [errorBody, { type: 'object', properties: { code: { enum: [code] } } }],
  });
  const located = (
    responses: Record<string, unknown>,
    method = 'get',
    components: Record<string, unknown> = {},
  ) =>
    apiPatternReport(
      {
        name: 'test',
        openapi: {
          paths: { '/v1/things': { [method]: { operationId: 'things_get', responses } } },
          components: {
            schemas: {
              ErrorBody: {
                type: 'object',
                properties: { code: { type: 'string' }, message: { type: 'string' }, data: {} },
                required: ['code', 'message'],
              },
              NotReady: coded('ASSET_NOT_READY'),
              Problem: {
                type: 'object',
                properties: { type: { type: 'string' }, title: { type: 'string' } },
              },
            },
            ...components,
          },
        },
      },
      { ...LIMITS, exceptions: {} },
    )
      .violations.filter(({ rule }) => rule === 'error-reply-body')
      .map(({ location }) => location);

  it('report an error reply sent as problem details, beside JSON, or with a body that is not the /v1 error body', () => {
    expect(
      located(
        {
          '200': { description: 'Thing.', content: { 'text/markdown': { schema: {} } } },
          '400': {
            description: 'Bad.',
            content: {
              'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
            },
          },
          '404': {
            description: 'Missing.',
            content: {
              'application/json': { schema: errorBody },
              'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
            },
          },
          '405': {
            description: 'Wrong method.',
            content: {
              'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
            },
          },
          '409': { $ref: '#/components/responses/Shared' },
          '500': json({ $ref: '#/components/schemas/Problem' }),
          '503': json({ anyOf: [coded('BRAIN_BUSY'), { $ref: '#/components/schemas/Problem' }] }),
          '504': {
            description: 'Late.',
            content: { 'text/plain': { schema: { type: 'string' } } },
          },
          '5XX': json({ type: 'object', properties: { code: { type: 'string' } } }),
        },
        'get',
        {
          responses: {
            Shared: {
              description: 'Conflict.',
              content: { 'application/problem+json': { schema: {} } },
            },
          },
        },
      ),
    ).toEqual([
      'test things_get 400',
      'test things_get 404',
      'test things_get 405',
      'test things_get 409',
      'test things_get 500',
      'test things_get 503',
      'test things_get 504',
      'test things_get 5XX',
    ]);
  });

  it('pass the /v1 error body by component, allOf or union, a reply with no body, a plain-text 405 and a HEAD operation', () => {
    expect(
      located({
        '400': json(errorBody),
        '403': json(coded('FORBIDDEN')),
        '405': {
          description: 'Wrong method.',
          content: { 'text/plain': { schema: { type: 'string' } } },
        },
        '409': json({ $ref: '#/components/schemas/NotReady' }),
        '416': { description: 'Range not satisfiable.' },
        '429': { description: 'Busy.', content: {} },
        '503': json({ anyOf: [coded('BRAIN_BUSY'), { $ref: '#/components/schemas/NotReady' }] }),
        '4XX': json({ oneOf: [errorBody, coded('CONFLICT')] }),
      }),
    ).toEqual([]);
    expect(
      located(
        {
          '404': {
            description: 'Missing.',
            content: {
              'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
            },
          },
        },
        'head',
      ),
    ).toEqual([]);
  });

  it('rejects error schemas whose body is not an object, whose code or message is not a string, or whose allOf adds incompatible constraints', () => {
    expect(
      located({
        '400': json({
          type: 'object',
          properties: { code: { type: 'integer' }, message: { type: 'string' } },
          required: ['code', 'message'],
        }),
        '401': json({
          type: 'object',
          properties: { code: { type: 'string' }, message: { type: ['string', 'null'] } },
          required: ['code', 'message'],
        }),
        '403': json({
          type: 'array',
          properties: { code: { type: 'string' }, message: { type: 'string' } },
          required: ['code', 'message'],
        }),
        '404': json({
          allOf: [errorBody, { type: 'object', properties: { code: { type: 'integer' } } }],
        }),
        '409': json({
          allOf: [errorBody, { type: 'object', properties: { extra: { type: 'string' } } }],
        }),
        '500': json({
          allOf: [errorBody, { type: 'array' }],
        }),
      }),
    ).toEqual([
      'test things_get 400',
      'test things_get 401',
      'test things_get 403',
      'test things_get 404',
      'test things_get 409',
      'test things_get 500',
    ]);
  });
});

describe('API pattern backlog', () => {
  const listed = { rule: 'list-paginated', location: 'public tags_list' } as const;
  const other = { rule: 'list-paginated', location: 'public links_list' } as const;

  it('prune only what no longer occurs, never listing a violation that was not listed', () => {
    const pruned = prunedBacklog([listed, other], {
      'public gone_list': { rules: ['list-paginated'], reason: 'Gone.' },
      'public tags_list': { rules: ['list-paginated', 'list-limit'], reason: 'Tags.' },
    });
    expect(pruned).toEqual({ 'public tags_list': { rules: ['list-paginated'], reason: 'Tags.' } });
    expect(backlogDifferences([listed, other], pruned)).toEqual({ unlisted: [other], stale: [] });
  });

  describe('time exceptions', () => {
    const tracked = {
      'first group': {
        'public things_list': ['list-created-at', 'list-updated-at'],
        'public field["timestamp"]["Thing"]': ['timestamp-at-name'],
      },
    } as const satisfies TrackedExceptions;
    const listed = {
      'public things_list': { rules: ['list-created-at', 'list-updated-at'], reason: 'Things.' },
      'public field["timestamp"]["Thing"]': {
        rules: ['timestamp-at-name'],
        reason: 'Thing versions.',
      },
    } as const;

    it('accept exactly the tracked exceptions, beside exceptions to other rules', () => {
      expect(
        timeExceptionDifferences(
          {
            ...listed,
            'public others_list': { rules: ['list-paginated', 'list-has-get'], reason: 'Others.' },
          },
          tracked,
        ),
      ).toEqual({ untracked: [], stale: [] });
      expect(timeExceptionDifferences({}, {})).toEqual({ untracked: [], stale: [] });
    });

    it('refuse a time exception at a new location, or under a rule its tracked location does not have', () => {
      expect(
        timeExceptionDifferences(
          {
            ...listed,
            'public field["timestamp"]["Thing"]': {
              rules: ['timestamp-at-name', 'timestamp-rfc3339'],
              reason: 'Thing versions, now loose in format too.',
            },
            'public field["createdDate"]["Thing"]': {
              rules: ['timestamp-at-name', 'timestamp-rfc3339'],
              reason: 'A new time not named …At.',
            },
            'public others_list': {
              rules: ['list-paginated', 'list-created-at'],
              reason: 'Others.',
            },
          },
          tracked,
        ).untracked,
      ).toEqual([
        'public field["timestamp"]["Thing"]: timestamp-rfc3339',
        'public field["createdDate"]["Thing"]: timestamp-at-name',
        'public field["createdDate"]["Thing"]: timestamp-rfc3339',
        'public others_list: list-created-at',
      ]);
    });

    it('report a tracked exception the allowlist no longer lists, whole or under one of its rules, so the tracked list shrinks with it', () => {
      expect(
        timeExceptionDifferences(
          { 'public things_list': { rules: ['list-created-at'], reason: 'Things.' } },
          tracked,
        ),
      ).toEqual({
        untracked: [],
        stale: [
          'public things_list: list-updated-at',
          'public field["timestamp"]["Thing"]: timestamp-at-name',
        ],
      });
    });

    it('prune the tracked list to what the pruned backlog still lists, dropping emptied locations and groups', () => {
      expect(
        prunedTimeExceptions(
          { ...tracked, 'second group': { 'public gone_list': ['list-created-at'] } },
          {
            'public things_list': {
              rules: ['list-paginated', 'list-created-at'],
              reason: 'Things.',
            },
          },
        ),
      ).toEqual({ 'first group': { 'public things_list': ['list-created-at'] } });
      expect(timeExceptionDifferences(listed, prunedTimeExceptions(tracked, listed))).toEqual({
        untracked: [],
        stale: [],
      });
    });

    it('write the pruned tracked list, and leave the file untouched when nothing is pruned', () => {
      const directory = mkdtempSync(join(tmpdir(), 'api-pattern-time-exceptions-'));
      const target = join(directory, 'time-exceptions.json');
      const original = '{"original":true}\n';
      writeFileSync(target, original);
      try {
        expect(publishPrunedTimeExceptions(target, tracked, listed)).toBe('unchanged');
        expect(readFileSync(target, 'utf8')).toBe(original);
        expect(
          publishPrunedTimeExceptions(target, tracked, {
            'public things_list': { rules: ['list-created-at'], reason: 'Things.' },
          }),
        ).toBe('written');
        expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({
          'first group': { 'public things_list': ['list-created-at'] },
        });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  describe('publishing a pruned backlog', () => {
    const original = '{"original":true}\n';
    const withFiles = (run: (targets: PruneTargets) => void) => {
      const directory = mkdtempSync(join(tmpdir(), 'api-patterns-'));
      const targets = {
        backlog: join(directory, 'allowlist.json'),
        timeExceptions: join(directory, 'time-exceptions.json'),
        pagingExceptions: join(directory, 'paging-exceptions.json'),
      };
      writeFileSync(targets.backlog, original);
      writeFileSync(targets.timeExceptions, original);
      writeFileSync(targets.pagingExceptions, original);
      try {
        run(targets);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    const tags = { rules: ['list-paginated'], reason: 'Tags.' };
    const backlog = {
      'public gone_list': { rules: ['list-paginated', 'list-created-at'], reason: 'Gone.' },
    };
    const tracked = {
      'first group': { 'public gone_list': ['list-created-at'] },
    } as const satisfies TrackedExceptions;

    it('replace the file with the pruned backlog', () => {
      withFiles((targets) => {
        expect(
          publishPrunedBacklog(targets, [], [listed], { ...backlog, 'public tags_list': tags }, {}),
        ).toBe('written');
        expect(JSON.parse(readFileSync(targets.backlog, 'utf8'))).toEqual({
          'public tags_list': tags,
        });
      });
    });

    it('name each entry that kept only some of its rules, after writing the pruned backlog and the tracked list pruned to match', () => {
      withFiles((targets) => {
        expect(() =>
          publishPrunedBacklog(
            targets,
            [],
            [listed],
            {
              ...backlog,
              'public tags_list': { rules: ['list-paginated', 'list-limit'], reason: 'Tags.' },
            },
            tracked,
          ),
        ).toThrow(
          'These entries lost some of their rules, so revise each reason for the rules left: public tags_list',
        );
        expect(JSON.parse(readFileSync(targets.backlog, 'utf8'))).toEqual({
          'public tags_list': tags,
        });
        expect(JSON.parse(readFileSync(targets.timeExceptions, 'utf8'))).toEqual({});
      });
    });

    it('leave both files untouched when nothing changes', () => {
      withFiles((targets) => {
        expect(publishPrunedBacklog(targets, [], [listed], { 'public tags_list': tags }, {})).toBe(
          'unchanged',
        );
        expect(readFileSync(targets.backlog, 'utf8')).toBe(original);
        expect(readFileSync(targets.timeExceptions, 'utf8')).toBe(original);
      });
    });

    it('drop a tracked pair a hand edit removed from the allowlist, though the allowlist itself needs no pruning', () => {
      withFiles((targets) => {
        expect(
          publishPrunedBacklog(targets, [], [listed], { 'public tags_list': tags }, tracked),
        ).toBe('written');
        expect(readFileSync(targets.backlog, 'utf8')).toBe(original);
        expect(JSON.parse(readFileSync(targets.timeExceptions, 'utf8'))).toEqual({});
      });
    });

    it('prune the tracked paging exceptions with the backlog, leaving the time exceptions alone', () => {
      withFiles((targets) => {
        expect(
          publishPrunedBacklog(
            targets,
            [],
            [listed],
            {
              'public tags_list': tags,
              'public gone_list': { rules: ['list-limit', 'list-created-at'], reason: 'Gone.' },
            },
            {},
            {
              'second group': {
                'public tags_list': ['list-paginated'],
                'public gone_list': ['list-limit'],
              },
            },
          ),
        ).toBe('written');
        expect(JSON.parse(readFileSync(targets.pagingExceptions, 'utf8'))).toEqual({
          'second group': { 'public tags_list': ['list-paginated'] },
        });
        expect(readFileSync(targets.timeExceptions, 'utf8')).toBe(original);
      });
    });

    it('refuse when a document matched no list operation or the backlog names an unknown rule, keeping both files', () => {
      withFiles((targets) => {
        expect(() => publishPrunedBacklog(targets, ['local'], [listed], backlog, tracked)).toThrow(
          'No list operation matched in these documents: local',
        );
        expect(() =>
          publishPrunedBacklog(
            targets,
            [],
            [listed],
            { ...backlog, 'public tags_list': { rules: ['list-size'], reason: 'Tags.' } },
            tracked,
          ),
        ).toThrow('unknown rules: list-size');
        expect(readFileSync(targets.backlog, 'utf8')).toBe(original);
        expect(readFileSync(targets.timeExceptions, 'utf8')).toBe(original);
      });
    });
  });
});

describe('the published /v1 documents', () => {
  const OPEN_KNOWLEDGE_ROOT = new URL('../../../../', import.meta.url);
  const limits: ListLimitPolicy = {
    limitDefault: PAGE_LIMIT_DEFAULT,
    limitMax: PAGE_LIMIT_MAX,
    exceptions: PAGINATION_EXCEPTIONS,
  };
  const published = PUBLISHED_DOCUMENTS.map(({ name, path }) => {
    const document = JSON.parse(
      readFileSync(fileURLToPath(new URL(path, OPEN_KNOWLEDGE_ROOT)), 'utf8'),
    );
    return {
      name,
      sharedNames: SHARED_COMPONENT_KINDS.flatMap((kind) =>
        Object.keys(document.components[kind] ?? {}),
      ),
      ...apiPatternReport({ name, openapi: document }, limits, COUNT_EXCEPTION_LOCATIONS),
    };
  });
  it.each(published)(
    '$name gives shared components short names without ordinal suffixes',
    ({ sharedNames }) => {
      expect(sharedNames.filter((name) => !name || name.length > 80)).toEqual([]);
      expect(
        sharedNames.filter((name) => /\d$/.test(name) && !/(Status\d{3}|Sha256)$/.test(name)),
      ).toEqual([]);
    },
  );

  const everyViolation = published.flatMap(({ violations }) => violations);
  const found = everyViolation.filter(({ rule }) => rule !== LENGTH_RULE);
  const overLength = new Set(
    everyViolation.filter(({ rule }) => rule === LENGTH_RULE).map(({ location }) => location),
  );
  const unmatched = published.filter(({ lists }) => lists.length === 0).map(({ name }) => name);

  const pruning = process.env.OK_PRUNE_API_PATTERN_BACKLOG === '1';
  const lengthExceptions = pruning
    ? prunedLengthExceptions(LENGTH_EXCEPTIONS, overLength)
    : LENGTH_EXCEPTIONS;
  if (
    pruning &&
    unmatched.length === 0 &&
    unknownRules(committedBacklog).length === 0 &&
    JSON.stringify(lengthExceptions) !== JSON.stringify(LENGTH_EXCEPTIONS)
  )
    atomicWriteFileSync(
      fileURLToPath(new URL('./api-patterns.length-exceptions.json', import.meta.url)),
      `${JSON.stringify(lengthExceptions, null, 2)}\n`,
    );
  if (pruning)
    publishPrunedBacklog(
      {
        backlog: fileURLToPath(new URL('./api-patterns.allowlist.json', import.meta.url)),
        timeExceptions: fileURLToPath(
          new URL('./api-patterns.time-exceptions.json', import.meta.url),
        ),
        pagingExceptions: fileURLToPath(
          new URL('./api-patterns.paging-exceptions.json', import.meta.url),
        ),
      },
      unmatched,
      found,
      committedBacklog,
      TRACKED_TIME_EXCEPTIONS,
      TRACKED_PAGING_EXCEPTIONS,
    );
  const backlog = pruning ? prunedBacklog(found, committedBacklog) : committedBacklog;
  const tracked = pruning
    ? prunedTimeExceptions(TRACKED_TIME_EXCEPTIONS, backlog)
    : TRACKED_TIME_EXCEPTIONS;
  const trackedPaging = pruning
    ? prunedTrackedExceptions(isPagingRule, TRACKED_PAGING_EXCEPTIONS, backlog)
    : TRACKED_PAGING_EXCEPTIONS;

  it('requires every published list to declare its order without exceptions', () => {
    expect(found.filter(({ rule }) => rule === 'list-default-order')).toEqual([]);
  });

  it('publishes no internal reply field in either document or in the Cloud tool contract outputs, with no exception', () => {
    expect(found.filter(({ rule }) => rule === 'no-internal-reply-fields')).toEqual([]);
    expect(
      Object.keys(committedBacklog).filter((location) =>
        committedBacklog[location]?.rules.includes('no-internal-reply-fields'),
      ),
    ).toEqual([]);
    const contract = JSON.parse(
      readFileSync(fileURLToPath(new URL(CLOUD_TOOL_CONTRACT, OPEN_KNOWLEDGE_ROOT)), 'utf8'),
    );
    expect(Object.keys(contract.tools).length).toBeGreaterThan(0);
    expect(internalToolOutputFields(contract)).toEqual([]);
  });

  it('hold the shared list limit at the decided default of 50 and maximum of 100', () => {
    expect(
      { limitDefault: PAGE_LIMIT_DEFAULT, limitMax: PAGE_LIMIT_MAX },
      'The API decisions page decides a list limit that defaults to 50 and caps at 100; change it there before changing these values',
    ).toEqual({ limitDefault: 50, limitMax: 100 });
  });

  it('keep the list limit exceptions to the ones decided, with their decided numbers', () => {
    const numbers = Object.fromEntries(
      Object.entries(PAGINATION_EXCEPTIONS).map(([operationId, { reason: _reason, ...rest }]) => [
        operationId,
        rest,
      ]),
    );
    expect(
      numbers,
      `PAGINATION_EXCEPTIONS in brain-content-schemas.ts holds the list limit and cursor length exceptions decided so far. The decided row says: ${PAGING_DECISION}. A new number exception, or a change to one of these numbers, is decided on the API Patterns row of the API decisions page before it lands here; until then, page the list with the shared limits.`,
    ).toEqual({
      brains_files_list: { limitMax: 5000 },
      me_notifications_list: { cursorMaxLength: 1024 },
      me_sharedDocuments_list: { limitMax: 50, limitDefault: 20 },
    });
  });

  it('state the shared list limit values beside the constants the limit-values rule names', () => {
    const printed = describeApiPatternViolation({
      rule: 'list-limit-values',
      location: 'public things_list',
    });
    const message =
      'The list-limit-values text, which API.md repeats, names each limit constant after its value';
    expect(printed, message).toContain(`${PAGE_LIMIT_DEFAULT} (\`PAGE_LIMIT_DEFAULT\`)`);
    expect(printed, message).toContain(`${PAGE_LIMIT_MAX} (\`PAGE_LIMIT_MAX\`)`);
  });

  it('find list operations in every published document, and only known rules in the backlog', () => {
    expect(
      unmatched,
      'No list operation matched in these documents, so the rules checked nothing there: no operationId ends in _list',
    ).toEqual([]);
    expect(
      unknownRules(committedBacklog),
      `Rules ${BACKLOG_FILE} names that the check does not define`,
    ).toEqual([]);
  });

  it('keep the backlog sorted by location, with each entry in a published document, its rules in rule order and a reason of its own', () => {
    const locations = Object.keys(backlog);
    expect(locations).toEqual([...locations].sort());
    for (const [location, { rules, reason }] of Object.entries(backlog)) {
      expect(location, location).toMatch(
        new RegExp(`^(${PUBLISHED_DOCUMENTS.map(({ name }) => name).join('|')}) \\S`),
      );
      expect(rules.length, location).toBeGreaterThan(0);
      expect(rules, location).toEqual(API_PATTERN_RULES.filter((rule) => rules.includes(rule)));
      expect(reason.trim().length, location).toBeGreaterThan(0);
    }
    const reasons = Object.values(backlog).map(({ reason }) => reason);
    expect(
      reasons.filter((reason, index) => reasons.indexOf(reason) !== index),
      'Each entry needs a reason of its own, true for that operation',
    ).toEqual([]);
  });

  it('find no violation the backlog does not list', () => {
    expect(
      backlogDifferences(found, backlog).unlisted.map(describeApiPatternViolation),
      `Follow the pattern instead. Adding one of these to ${BACKLOG_FILE}, with a reason true for that operation, is an exception that review has to approve, for an operation that cannot follow the pattern yet, except under ${[...TIME_RULES, ...PAGING_RULES].join(', ')}, which take no new exception, and ${COUNT_RULE}, whose exceptions go in ${COUNT_EXCEPTIONS_FILE} with a reason.`,
    ).toEqual([]);
  });

  const timeExceptions = timeExceptionDifferences(backlog, tracked);

  it('track time exceptions only in the original groups, and only time rules', () => {
    expect(
      Object.keys(TRACKED_TIME_EXCEPTIONS).filter(
        (group) => !TIME_EXCEPTION_GROUPS.includes(group),
      ),
      `${TIME_EXCEPTIONS_FILE} takes no new group: it holds the time exceptions that existed on 2026-12-06 under ${TIME_EXCEPTION_GROUPS.join(', ')}. Fix the field or the list instead of tracking a new exception, under a new group or one of these.`,
    ).toEqual([]);
    expect(
      Object.values(TRACKED_TIME_EXCEPTIONS)
        .flatMap((entries) => Object.values(entries).flat())
        .filter((rule) => !isTimeRule(rule)),
    ).toEqual([]);
  });

  it('list a time exception only for a tracked operation and rule', () => {
    expect(
      timeExceptions.untracked,
      `${TIME_RULES.join(', ')} take no new exception: the API decisions page names times \`…At\`, sends them as RFC 3339 strings, and gives every list of stored records \`createdAt\`, and \`updatedAt\` where a record can change. Fix the field or the list instead of listing it in ${BACKLOG_FILE}. ${TIME_EXCEPTIONS_FILE} holds the exceptions that existed on 2026-12-06 for local themes and lists that are ${COMPUTED_ON_EACH_READ}, and is closed to new entries: do not add the pair there too.`,
    ).toEqual([]);
  });

  it('track only the time exceptions the backlog still lists', () => {
    expect(
      timeExceptions.stale,
      `These ${TIME_EXCEPTIONS_FILE} entries are no longer in ${BACKLOG_FILE}, so they leave the tracked list too: ${PRUNE_COMMAND} removes them with the allowlist entries.`,
    ).toEqual([]);
  });

  const pagingExceptions = trackedExceptionDifferences(isPagingRule, backlog, trackedPaging);

  it('track paging exceptions only for local mention candidates, and only paging rules', () => {
    expect(
      Object.keys(TRACKED_PAGING_EXCEPTIONS).filter(
        (group) => !PAGING_EXCEPTION_GROUPS.includes(group),
      ),
      `${PAGING_EXCEPTIONS_FILE} takes no new group: it holds the paging exception that existed on 2026-12-08, under ${PAGING_EXCEPTION_GROUPS.join(', ')}. The decided row says: ${PAGING_DECISION}. Page the list instead of tracking a new exception, under a new group or this one.`,
    ).toEqual([]);
    expect(
      Object.values(TRACKED_PAGING_EXCEPTIONS)
        .flatMap((entries) => Object.values(entries).flat())
        .filter((rule) => !isPagingRule(rule)),
    ).toEqual([]);
  });

  it('list a paging exception only for a tracked operation and rule', () => {
    expect(
      pagingExceptions.untracked,
      `${PAGING_RULES.join(', ')} take no new exception. The decided row says: ${PAGING_DECISION}, answering \`items\` and \`nextCursor\`. Page the list instead of listing it in ${BACKLOG_FILE}. ${PAGING_EXCEPTIONS_FILE} holds the one exception that existed on 2026-12-08 for local mention candidates, and review keeps it closed to new entries: do not add the pair there too.`,
    ).toEqual([]);
  });

  it('track only the paging exceptions the backlog still lists', () => {
    expect(
      pagingExceptions.stale,
      `These ${PAGING_EXCEPTIONS_FILE} entries are no longer in ${BACKLOG_FILE}, so they leave the tracked list too: ${PRUNE_COMMAND} removes them with the allowlist entries.`,
    ).toEqual([]);
  });

  it('keep the count exceptions sorted, each a list in a published document with a reason of its own', () => {
    const locations = Object.keys(COUNT_EXCEPTIONS);
    expect(locations).toEqual([...locations].sort());
    for (const [location, reason] of Object.entries(COUNT_EXCEPTIONS)) {
      expect(location, location).toMatch(
        new RegExp(`^(${PUBLISHED_DOCUMENTS.map(({ name }) => name).join('|')}) \\S+_list$`),
      );
      expect(reason.trim().length, location).toBeGreaterThan(0);
    }
    const reasons = Object.values(COUNT_EXCEPTIONS);
    expect(
      reasons.filter((reason, index) => reasons.indexOf(reason) !== index),
      'Each count exception needs a reason of its own, true for that list',
    ).toEqual([]);
  });

  it('list a count exception only for a paged list that declares neither includeTotalCount nor totalCount', () => {
    const uncounted = new Set(published.flatMap(({ uncountedLists }) => uncountedLists));
    expect(
      [...COUNT_EXCEPTION_LOCATIONS].filter((location) => !uncounted.has(location)),
      `These ${COUNT_EXCEPTIONS_FILE} entries no longer name a paged list without a count: the list now counts, stopped paging or is gone. Remove them from the file.`,
    ).toEqual([]);
  });

  it(`take ${COUNT_RULE} exceptions only through the count exceptions file`, () => {
    expect(
      Object.entries(committedBacklog)
        .filter(([, { rules }]) => rules.includes(COUNT_RULE))
        .map(([location]) => location),
      `The decided row says: ${COUNT_DECISION}. A paged list that cannot take the shared fields goes in ${COUNT_EXCEPTIONS_FILE} with its reason, not in ${BACKLOG_FILE}.`,
    ).toEqual([]);
  });

  it('list only violations that still occur', () => {
    expect(
      backlogDifferences(found, backlog).stale,
      `These follow the pattern now or no longer exist. Remove them from ${BACKLOG_FILE}: ${PRUNE_COMMAND} does it.`,
    ).toEqual([]);
  });

  const listedOverLength = new Set(lengthExceptionLocations(lengthExceptions));

  it('find no description over its word cap that the length exceptions do not list', () => {
    expect(
      everyViolation
        .filter(({ rule, location }) => rule === LENGTH_RULE && !listedOverLength.has(location))
        .map(describeApiPatternViolation),
      `Cut the text to what a caller needs, and fix text that many fields share once where it is defined. ${LENGTH_EXCEPTIONS_FILE} holds only the texts over the caps when ${LENGTH_RULE} was added on 2026-12-11 and takes no new one.`,
    ).toEqual([]);
  });

  it('list only descriptions still over their word cap', () => {
    expect(
      [...listedOverLength].filter((location) => !overLength.has(location)),
      `These descriptions are within the caps now or no longer exist. Remove them from ${LENGTH_EXCEPTIONS_FILE}: ${PRUNE_COMMAND} does it.`,
    ).toEqual([]);
  });

  it('group the length exceptions by source file, each with a reason of its own naming the folder-sync contract', () => {
    const sources = Object.keys(LENGTH_EXCEPTIONS);
    expect(sources).toEqual([...sources].sort());
    for (const [source, { reason, texts }] of Object.entries(LENGTH_EXCEPTIONS)) {
      expect(source, source).toMatch(/^[\w-]+(\/[\w.-]+)*\.ts$/);
      expect(reason, source).toContain(`\`${source}\``);
      expect(reason, source).toMatch(LENGTH_EXCEPTION_REASON);
      for (const [document, pointers] of Object.entries(texts)) {
        expect(
          PUBLISHED_DOCUMENTS.map(({ name }) => name),
          source,
        ).toContain(document);
        expect(pointers.length, source).toBeGreaterThan(0);
        expect(pointers, source).toEqual([...new Set(pointers)].sort());
      }
    }
    const locations = lengthExceptionLocations(LENGTH_EXCEPTIONS);
    expect(locations.filter((location, index) => locations.indexOf(location) !== index)).toEqual(
      [],
    );
  });

  it(`take ${LENGTH_RULE} exceptions only through the length exceptions file`, () => {
    expect(
      Object.entries(committedBacklog)
        .filter(([, { rules }]) => rules.includes(LENGTH_RULE))
        .map(([location]) => location),
      `Exceptions to ${LENGTH_RULE} are listed in ${LENGTH_EXCEPTIONS_FILE}, grouped by source file, not in ${BACKLOG_FILE}.`,
    ).toEqual([]);
  });

  it('enforce format-no-redundant-pattern and domain-format-hostname on synthetic OpenAPI documents', () => {
    const report = apiPatternReport(
      {
        name: 'test',
        openapi: {
          components: {
            schemas: {
              Good: {
                type: 'object',
                properties: {
                  companyDomain: {
                    anyOf: [{ type: 'string', format: 'hostname' }, { type: 'null' }],
                  },
                  createdAt: { type: 'string', format: 'date-time' },
                  email: { type: 'string', format: 'email' },
                },
                required: ['companyDomain', 'createdAt', 'email'],
              },
              Bad: {
                type: 'object',
                properties: {
                  companyDomain: { type: ['string', 'null'] },
                  canonicalHost: { type: 'string' },
                  email: { type: 'string', format: 'email', pattern: '^.+@.+$' },
                  createdAt: { type: 'string', format: 'date-time', pattern: '^\\d{4}' },
                },
                required: ['companyDomain', 'canonicalHost', 'email', 'createdAt'],
              },
            },
          },
          paths: {
            '/v1/good/{domain}': {
              put: {
                operationId: 'good_domain_put',
                parameters: [
                  { name: 'domain', in: 'path', schema: { type: 'string', format: 'hostname' } },
                ],
                responses: { '200': { description: 'OK' } },
              },
            },
            '/v1/bad/{domain}': {
              put: {
                operationId: 'bad_domain_put',
                parameters: [{ name: 'domain', in: 'path', schema: { type: 'string' } }],
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        },
      },
      { defaultLimit: 50, maxLimit: 100 },
    );
    const rules = (name: string) =>
      report.violations.filter((v) => v.rule === name).map((v) => v.location);
    expect(rules('format-no-redundant-pattern')).toEqual([
      'test format["date-time"]["Bad"]["properties/createdAt"]',
      'test format["email"]["Bad"]["properties/email"]',
    ]);
    expect(rules('domain-format-hostname')).toEqual([
      'test field["canonicalHost"]["Bad"]',
      'test field["companyDomain"]["Bad"]',
      'test field["domain"]["bad_domain_put"]',
    ]);
  });
});
