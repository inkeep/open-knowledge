import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import {
  brandedResourceIdSchema,
  CommentOperationIdSchema,
  DocumentEpochSchema,
  FolderSyncIncarnationIdSchema,
  generateResourceId,
  IdempotencyKeySchema,
  ImportAttemptIdSchema,
  isResourceId,
  isResourceIdOfUuid,
  isSameResourceId,
  mintedResourceIdFromUuid,
  parseResourceId,
  prefixedResourceIdOfLegacyId,
  RESOURCE_ID_KINDS,
  RESOURCE_ID_PREFIXES,
  RequestIdSchema,
  type ResourceIdKind,
  ResourceIdSchemas,
  resourceIdFormsOfUuid,
  resourceIdFromUuid,
  type UuidBackedResourceIdKind,
  uuidFromResourceId,
} from './resource-ids.ts';

const AUTH_RECORD_KINDS = ['workspace', 'membership', 'invitation', 'fileInvitation'] as const;
const UUID_KINDS = [
  'brain',
  'document',
  'folder',
  'asset',
  'symlink',
  'commentThread',
  'commentMessage',
  'upload',
  'trashEntry',
  'catalogEvent',
  'historyCapture',
  'folderSyncBinding',
  'folderSyncBatch',
  'site',
  'publishedPage',
  'siteSnapshot',
  'publishJob',
  'brainOperation',
  'grant',
  'trialOffer',
  'trial',
] as const satisfies readonly ResourceIdKind[];
const UUID_BACKED_KINDS = RESOURCE_ID_KINDS.filter(
  (kind): kind is UuidBackedResourceIdKind => kind !== 'user',
);

const FIXED_UUID = '0b5f2f7e-8c4a-4d3e-9f21-6a7b8c9d0e1f';
const LEGACY_BASE62 = 'vQnX7wR5njszaYJbTD2UPCh4mEL0Agk9';

function hyphenate(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const anyGuid = fc
  .tuple(fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.boolean())
  .map(([bytes, upper]) => {
    const guid = hyphenate(
      Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    );
    return upper ? guid.toUpperCase() : guid;
  });

const USER_ID = 'usr_k3x9q0m2a7bz';

test.each(UUID_BACKED_KINDS)('every %s ID the module mints carries its kind', (kind) => {
  const id = generateResourceId(kind);
  expect(id.startsWith(RESOURCE_ID_PREFIXES[kind])).toBe(true);
  expect(parseResourceId(id)).toEqual({ form: 'prefixed', kind });
});

test.each(UUID_KINDS)('the %s ID minted from a UUID is an ID of that UUID', (kind) => {
  const id = mintedResourceIdFromUuid(kind, FIXED_UUID);
  expect(isResourceId(kind, id)).toBe(true);
  expect(isResourceIdOfUuid(kind, id, FIXED_UUID)).toBe(true);
});

test('parses a prefixed user ID', () => {
  expect(parseResourceId(USER_ID)).toEqual({ form: 'prefixed', kind: 'user' });
});

describe('conversion between UUIDs and prefixed IDs', () => {
  test.each(UUID_BACKED_KINDS)('%s round-trips every 128-bit value', (kind) => {
    fc.assert(
      fc.property(anyGuid, (uuid) => {
        const id = resourceIdFromUuid(kind, uuid);
        expect(parseResourceId(id)).toEqual({ form: 'prefixed', kind });
        expect(uuidFromResourceId(kind, id)).toBe(uuid.toLowerCase());
      }),
      { numRuns: 25, examples: [[FIXED_UUID]] },
    );
  });

  test.each(UUID_KINDS)(
    'a legacy %s UUID converts to the prefixed ID of the same value',
    (kind) => {
      expect(prefixedResourceIdOfLegacyId(kind, FIXED_UUID.toUpperCase())).toBe(
        resourceIdFromUuid(kind, FIXED_UUID),
      );
      const prefixed = resourceIdFromUuid(kind, FIXED_UUID);
      expect(prefixedResourceIdOfLegacyId(kind, prefixed)).toBeUndefined();
      expect(prefixedResourceIdOfLegacyId(kind, 'not-an-id')).toBeUndefined();
    },
  );

  test('a legacy asset version ID of 32 hex digits converts to the prefixed ID of its value', () => {
    const hex = FIXED_UUID.replaceAll('-', '');
    const converted = prefixedResourceIdOfLegacyId('assetVersion', hex);
    expect(converted).toBe(resourceIdFromUuid('assetVersion', FIXED_UUID));
    expect(uuidFromResourceId('assetVersion', converted ?? '').replaceAll('-', '')).toBe(hex);
  });

  test.each(AUTH_RECORD_KINDS)('a legacy %s ID has no prefixed form to convert to', (kind) => {
    expect(
      prefixedResourceIdOfLegacyId(kind, `${RESOURCE_ID_PREFIXES[kind]}${FIXED_UUID}`),
    ).toBeUndefined();
  });

  test('a comment thread ID is thr_ plus the encoding of the operation ID that created it', () => {
    const operationId = crypto.randomUUID();
    const threadId = resourceIdFromUuid('commentThread', operationId);
    expect(threadId.startsWith(RESOURCE_ID_PREFIXES.commentThread)).toBe(true);
    expect(threadId).toHaveLength(RESOURCE_ID_PREFIXES.commentThread.length + 26);
    expect(CommentOperationIdSchema.parse(uuidFromResourceId('commentThread', threadId))).toBe(
      operationId,
    );
  });

  test('text that is not a UUID is the ID of nothing', () => {
    for (const notUuid of ['', 'not-a-uuid', resourceIdFromUuid('commentThread', FIXED_UUID)]) {
      expect(isResourceIdOfUuid('commentThread', notUuid, notUuid)).toBe(false);
      expect(isResourceIdOfUuid('commentThread', FIXED_UUID, notUuid)).toBe(false);
    }
  });

  test('an ID of another kind made from the same UUID is not recognised', () => {
    expect(
      isResourceIdOfUuid(
        'commentThread',
        resourceIdFromUuid('commentMessage', FIXED_UUID),
        FIXED_UUID,
      ),
    ).toBe(false);
  });

  test.each(UUID_KINDS)(
    'two %s IDs of one UUID are the same ID whatever the casing and argument order',
    (kind) => {
      const upper = FIXED_UUID.toUpperCase();
      const prefixed = resourceIdFromUuid(kind, FIXED_UUID);
      const spellings = [upper, FIXED_UUID, prefixed];
      const other = crypto.randomUUID();
      expect(isSameResourceId(kind, FIXED_UUID, other)).toBe(false);
      expect(isSameResourceId(kind, prefixed, resourceIdFromUuid(kind, other))).toBe(false);
      expect(isSameResourceId(kind, prefixed, other)).toBe(false);
      for (const left of spellings)
        for (const right of spellings) {
          expect(isSameResourceId(kind, left, right)).toBe(true);
          expect(isSameResourceId(kind, left, crypto.randomUUID().toUpperCase())).toBe(false);
        }
    },
  );

  test.each(UUID_KINDS)(
    'a %s ID in any form is the ID of its UUID whatever the casing of either',
    (kind) => {
      const upper = FIXED_UUID.toUpperCase();
      const prefixed = resourceIdFromUuid(kind, FIXED_UUID);
      expect(resourceIdFormsOfUuid(kind, FIXED_UUID)).toEqual([FIXED_UUID, prefixed]);
      expect(isResourceIdOfUuid(kind, crypto.randomUUID(), FIXED_UUID)).toBe(false);
      expect(
        isResourceIdOfUuid(kind, resourceIdFromUuid(kind, crypto.randomUUID()), FIXED_UUID),
      ).toBe(false);
      for (const id of [upper, FIXED_UUID, prefixed])
        for (const uuid of [upper, FIXED_UUID])
          expect(isResourceIdOfUuid(kind, id, uuid)).toBe(true);
      expect(isResourceIdOfUuid(kind, crypto.randomUUID().toUpperCase(), upper)).toBe(false);
    },
  );

  test('IDs of another kind or shape are the same ID only when they are equal', () => {
    const message = resourceIdFromUuid('commentMessage', FIXED_UUID);
    const thread = resourceIdFromUuid('commentThread', FIXED_UUID);
    expect(isSameResourceId('commentThread', message, FIXED_UUID)).toBe(false);
    expect(isSameResourceId('commentThread', FIXED_UUID, message)).toBe(false);
    expect(isSameResourceId('commentThread', message, thread)).toBe(false);
    expect(isSameResourceId('commentThread', 'thread', 'thread')).toBe(true);
    expect(isSameResourceId('commentThread', 'thread', 'other')).toBe(false);
  });

  test('refuses a UUID it cannot read and an ID of another kind or shape', () => {
    expect(() => resourceIdFromUuid('brain', 'not-a-uuid')).toThrow(TypeError);
    expect(() => uuidFromResourceId('brain', resourceIdFromUuid('document', FIXED_UUID))).toThrow(
      TypeError,
    );
    expect(() => uuidFromResourceId('brain', FIXED_UUID)).toThrow(TypeError);
    expect(() =>
      uuidFromResourceId('workspace', `${RESOURCE_ID_PREFIXES.workspace}${FIXED_UUID}`),
    ).toThrow(TypeError);
  });
});

describe('malformed prefixed IDs', () => {
  const validSuffix = resourceIdFromUuid('brain', FIXED_UUID).slice(
    RESOURCE_ID_PREFIXES.brain.length,
  );
  const malformedSuffixes = [
    validSuffix.toUpperCase(),
    validSuffix.slice(1),
    `${validSuffix}0`,
    `8${validSuffix.slice(1)}`,
    `${validSuffix.slice(0, 25)}i`,
    `${validSuffix.slice(0, 25)}l`,
    `${validSuffix.slice(0, 25)}o`,
    `${validSuffix.slice(0, 25)}u`,
    FIXED_UUID.replaceAll('-', ''),
    '',
  ];

  test.each(UUID_BACKED_KINDS)('are never read as a prefixed %s ID', (kind) => {
    for (const suffix of malformedSuffixes) {
      const value = `${RESOURCE_ID_PREFIXES[kind]}${suffix}`;
      expect(parseResourceId(value)?.form, value).not.toBe('prefixed');
      expect(() => uuidFromResourceId(kind, value)).toThrow(TypeError);
    }
  });
});

describe('parsing', () => {
  test('tells file invitations from workspace invitations', () => {
    const fileInvitationId = resourceIdFromUuid('fileInvitation', FIXED_UUID);
    const invitationId = resourceIdFromUuid('invitation', FIXED_UUID);
    expect(parseResourceId(fileInvitationId)).toEqual({ form: 'prefixed', kind: 'fileInvitation' });
    expect(parseResourceId(invitationId)).toEqual({ form: 'prefixed', kind: 'invitation' });
  });

  test('a bare UUID is a legacy ID of any kind that holds UUIDs today', () => {
    const parsed = parseResourceId(FIXED_UUID);
    expect(parsed?.form).toBe('legacy');
    expect(new Set(parsed?.form === 'legacy' ? parsed.kinds : [])).toEqual(
      new Set([...UUID_KINDS, ...AUTH_RECORD_KINDS]),
    );
  });

  test('a legacy prefixed UUID names its kind', () => {
    expect(parseResourceId(`${RESOURCE_ID_PREFIXES.membership}${FIXED_UUID}`)).toEqual({
      form: 'legacy',
      kinds: ['membership'],
    });
  });

  test('a pre-October auth ID is a legacy workspace, membership or invitation ID', () => {
    expect(parseResourceId(LEGACY_BASE62)).toEqual({
      form: 'legacy',
      kinds: [...AUTH_RECORD_KINDS],
    });
  });

  test('text that is no ID parses as nothing', () => {
    for (const value of [
      '',
      'not an id',
      'doc_',
      'brn_x',
      'usr_',
      'PREFIX_00000000000000000000000000',
      'pre.fix_00000000000000000000000000',
    ]) {
      expect(parseResourceId(value), value).toBeUndefined();
    }
  });
});

describe('the registry', () => {
  test('gives every kind its own prefix: a TypeID type name and one underscore', () => {
    const prefixes = Object.values(RESOURCE_ID_PREFIXES);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const prefix of prefixes) {
      expect(prefix.indexOf('_')).toBe(prefix.length - 1);
      expect(prefix.slice(0, -1)).toMatch(/^[a-z]([a-z_]{0,61}[a-z])?$/);
    }
  });
});

describe('JSON Schema output', () => {
  test('token schemas emit exactly what z.uuid() and z.guid() emit', () => {
    for (const schema of [
      RequestIdSchema,
      IdempotencyKeySchema,
      ImportAttemptIdSchema,
      CommentOperationIdSchema,
    ]) {
      expect(z.toJSONSchema(schema)).toEqual(z.toJSONSchema(z.uuid()));
    }
    for (const schema of [DocumentEpochSchema, FolderSyncIncarnationIdSchema]) {
      expect(z.toJSONSchema(schema)).toEqual(z.toJSONSchema(z.guid()));
    }
  });

  test('the branded schema is the same runtime schema', () => {
    expect(brandedResourceIdSchema('brain')).toBe(ResourceIdSchemas.brain);
  });
});
