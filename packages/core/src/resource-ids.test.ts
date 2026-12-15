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
  parseResourceId,
  RESOURCE_ID_KINDS,
  RESOURCE_ID_PREFIXES,
  RequestIdSchema,
  type ResourceIdKind,
  ResourceIdSchemas,
  resourceIdFromUuid,
  type UuidBackedResourceIdKind,
  uuidFromResourceId,
} from './resource-ids.ts';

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
  expect(parseResourceId(id)).toBe(kind);
});

test.each(UUID_KINDS)('the %s ID made from a UUID is a prefixed ID of that UUID', (kind) => {
  const id = resourceIdFromUuid(kind, FIXED_UUID);
  expect(isResourceId(kind, id)).toBe(true);
  expect(uuidFromResourceId(kind, id)).toBe(FIXED_UUID);
});

test('parses a prefixed user ID', () => {
  expect(parseResourceId(USER_ID)).toBe('user');
});

describe('conversion between UUIDs and prefixed IDs', () => {
  test.each(UUID_BACKED_KINDS)('%s round-trips every 128-bit value', (kind) => {
    fc.assert(
      fc.property(anyGuid, (uuid) => {
        const id = resourceIdFromUuid(kind, uuid);
        expect(parseResourceId(id)).toBe(kind);
        expect(uuidFromResourceId(kind, id)).toBe(uuid.toLowerCase());
      }),
      { numRuns: 25, examples: [[FIXED_UUID]] },
    );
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
      expect(parseResourceId(value), value).toBeUndefined();
      expect(() => uuidFromResourceId(kind, value)).toThrow(TypeError);
    }
  });
});

describe('parsing', () => {
  test('tells file invitations from workspace invitations', () => {
    const fileInvitationId = resourceIdFromUuid('fileInvitation', FIXED_UUID);
    const invitationId = resourceIdFromUuid('invitation', FIXED_UUID);
    expect(parseResourceId(fileInvitationId)).toBe('fileInvitation');
    expect(parseResourceId(invitationId)).toBe('invitation');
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
      FIXED_UUID,
      `${RESOURCE_ID_PREFIXES.membership}${FIXED_UUID}`,
      'vQnX7wR5njszaYJbTD2UPCh4mEL0Agk9',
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
