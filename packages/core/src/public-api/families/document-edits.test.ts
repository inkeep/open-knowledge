import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { FrontmatterPatchRequestSchema } from '../../schemas/api/agent-write.ts';
import { publicApiContract } from '../contract.ts';
import { listPublicApiProcedures } from '../procedures.ts';
import { readingOpenUnions } from '../response-union.ts';
import { DocumentHintsSchema } from './document-edits.ts';

test('document writes keep orphan hints and preserve unfamiliar hints for older readers', () => {
  const orphan = { kind: 'orphan', message: 'Add a link', candidates: [] };
  const raw = { kind: 'redirect', target: 'notes.md' };
  const reader = readingOpenUnions(DocumentHintsSchema);
  expect(reader.parse([orphan, raw])).toEqual([orphan, { kind: 'unknown', raw }]);
  expect(reader.safeParse([{ kind: 'orphan' }]).success).toBe(false);
  expect(DocumentHintsSchema.safeParse([raw]).success).toBe(false);
});

const DOCUMENT_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';

const patchInput = listPublicApiProcedures(publicApiContract).find(
  ({ route }) => route.operationId === 'brains_documents_content_frontmatter_patch',
)?.input;

type Value = string | number | boolean | Value[] | { [key: string]: Value };

const { value } = fc.letrec<{ value: Value }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small' },
    fc.string(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.boolean(),
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(
      fc.string().filter((key) => key !== '__proto__'),
      tie('value'),
      { maxKeys: 4 },
    ),
  ),
}));

function asStored(input: Value, inList = false): Value {
  if (Array.isArray(input)) return input.map((item) => asStored(item, true));
  if (typeof input === 'object')
    return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, asStored(item)]));
  return inList && typeof input !== 'string' ? String(input) : input;
}

describe('the published property patch value', () => {
  test('refuses a prototype-setter key at every record boundary without polluting Object.prototype', () => {
    const patch = JSON.parse(
      '{"__proto__":{"__ok_property_pollution_probe__":true},"key":{"__proto__":false,"constructor":3,"items":[{"__proto__":true,"keep":false}]}}',
    );
    const read = FrontmatterPatchRequestSchema.safeParse({ documentPath: 'notes', patch });
    expect(read.success).toBe(false);
    expect(read.error?.issues.map((issue) => issue.path)).toContainEqual(['patch', '__proto__']);
    expect({}).not.toHaveProperty('__ok_property_pollution_probe__');
  });

  test('keeps ordinary object properties named like prototype members', () => {
    const input = {
      documentPath: 'notes',
      patch: { key: { constructor: 3, items: [{ keep: false }] } },
    };
    const parsed = FrontmatterPatchRequestSchema.parse(input).patch;
    expect(parsed).toEqual({ key: { constructor: 3, items: [{ keep: false }] } });
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(patchInput).toBeDefined();
    if (!patchInput) return;
    const published = patchInput.parse({
      brainId: 'brain',
      documentId: DOCUMENT_ID,
      set: input.patch,
    }).set;
    expect(published).toEqual({ key: { constructor: 3, items: [{ keep: false }] } });
    expect(Object.getPrototypeOf(published)).toBe(Object.prototype);
  });

  test.each([
    {
      name: 'a top-level null value',
      candidate: JSON.parse('{"__proto__":null}'),
      path: ['patch', 'key', '__proto__'],
    },
    {
      name: 'a nested list number value',
      candidate: JSON.parse('{"items":[[{"__proto__":0}]]}'),
      path: ['patch', 'key', 'items', 0, 0, '__proto__'],
    },
  ])('refuses $name in the published patch input', ({ candidate, path }) => {
    const published = patchInput?.safeParse({
      brainId: 'brain',
      documentId: DOCUMENT_ID,
      set: { key: candidate },
    });
    const read = FrontmatterPatchRequestSchema.safeParse({
      documentPath: 'notes',
      patch: { key: candidate },
    });
    expect(published?.success).toBe(false);
    expect(read.success).toBe(false);
    expect(read.error?.issues.map((issue) => issue.path)).toContainEqual(path);
  });

  test('accepts exactly the values the server reads', () => {
    expect(patchInput).toBeDefined();
    fc.assert(
      fc.property(fc.jsonValue(), (candidate) => {
        const published = patchInput?.safeParse({
          brainId: 'brain',
          documentId: DOCUMENT_ID,
          set: { key: candidate },
        }).success;
        const read = FrontmatterPatchRequestSchema.safeParse({
          documentPath: 'notes',
          patch: { key: candidate },
        }).success;
        expect(published).toBe(read && candidate !== null);
      }),
    );
  });

  test('is stored with every number or boolean that is a list item as text', () => {
    fc.assert(
      fc.property(value, (candidate) => {
        expect(
          FrontmatterPatchRequestSchema.parse({ documentPath: 'notes', patch: { key: candidate } })
            .patch.key,
        ).toEqual(asStored(candidate));
      }),
    );
  });
});

describe('the published list changes', () => {
  const body = (fields: object) => ({ brainId: 'brain', documentId: DOCUMENT_ID, ...fields });
  const issues = (fields: object) =>
    patchInput
      ?.safeParse(body(fields))
      .error?.issues.map(({ path, message }) => ({ path, message })) ?? [];

  test('accepts set, remove and list changes alone or together on different properties', () => {
    for (const fields of [
      { listChanges: { tags: { add: ['a'] } } },
      { listChanges: { tags: { remove: ['a'] }, aliases: { add: ['b'], remove: ['c'] } } },
      { set: {} },
      { remove: ['obsolete'] },
      { set: { status: 'done' }, listChanges: { tags: { add: ['a'] } } },
      { set: { status: 'done' }, remove: ['obsolete'], listChanges: { tags: { add: ['a'] } } },
    ])
      expect(issues(fields), JSON.stringify(fields)).toEqual([]);
  });

  test('refuses a prototype-setter property in published listChanges input', () => {
    const candidate = JSON.parse('{"__proto__":{"add":["a"]},"tags":{"add":["b"]}}');
    const published = patchInput?.safeParse(body({ listChanges: candidate }));
    const read = FrontmatterPatchRequestSchema.safeParse({
      documentPath: 'notes',
      listChanges: candidate,
    });
    expect(published?.success).toBe(false);
    expect(published?.error?.issues.map((issue) => issue.path)).toContainEqual([
      'listChanges',
      '__proto__',
    ]);
    expect(read.success).toBe(false);
    expect(read.error?.issues.map((issue) => issue.path)).toContainEqual([
      'listChanges',
      '__proto__',
    ]);
  });

  test.each([
    [
      'none of set, remove and listChanges',
      {},
      [],
      'Send set, remove, listChanges or a mix of them',
    ],
    ['an empty remove', { remove: [] }, ['remove'], 'Name at least one property in remove'],
    [
      'a property removed twice',
      { remove: ['a', 'a'] },
      ['remove'],
      'Each property can appear once in remove',
    ],
    [
      'a property set and removed',
      { set: { a: 'x' }, remove: ['a'] },
      [],
      'A property cannot be in both set and remove',
    ],
    [
      'a property removed and in listChanges',
      { remove: ['tags'], listChanges: { tags: { add: ['b'] } } },
      ['listChanges', 'tags'],
      'tags is named in both remove and listChanges; name each property once',
    ],
    ['a null set value', { set: { a: null } }, ['set', 'a'], 'Invalid input'],
    [
      'a prototype-setter removal',
      { remove: ['__proto__'] },
      ['remove', 0],
      'Unsupported frontmatter key: __proto__',
    ],
    [
      'an empty listChanges',
      { listChanges: {} },
      ['listChanges'],
      'Name at least one property in listChanges',
    ],
    [
      'a property set and in listChanges',
      { set: { tags: ['a'] }, listChanges: { tags: { add: ['b'] } } },
      ['listChanges', 'tags'],
      'tags is named in both set and listChanges; name each property once',
    ],
    [
      'a change with no values',
      { listChanges: { tags: {} } },
      ['listChanges', 'tags'],
      'Name at least one value to add or remove',
    ],
    [
      'a value added twice',
      { listChanges: { tags: { add: ['a', 'a'] } } },
      ['listChanges', 'tags', 'add'],
      'Each value can appear once in add',
    ],
    [
      'a value removed twice',
      { listChanges: { tags: { remove: ['a', 'a'] } } },
      ['listChanges', 'tags', 'remove'],
      'Each value can appear once in remove',
    ],
    [
      'a value added and removed',
      { listChanges: { tags: { add: ['a'], remove: ['a'] } } },
      ['listChanges', 'tags'],
      'A value cannot be in both add and remove',
    ],
  ])('refuses %s', (_label, fields, path, message) => {
    expect(issues(fields)).toEqual([{ path, message }]);
  });

  test('refuses values that are not text', () => {
    expect(issues({ listChanges: { tags: { add: [2026] } } })).toEqual([
      {
        path: ['listChanges', 'tags', 'add', 0],
        message: 'Invalid input: expected string, received number',
      },
    ]);
  });
});
