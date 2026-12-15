import { expect, test } from 'vitest';
import { publicApiContract } from './contract.ts';
import {
  DocumentAccessConflictSchema,
  DocumentAccessManagementRefusalSchema,
  DocumentAccessServiceChangeInputSchema,
} from './document-access.ts';
import { removeDocumentAccess } from './document-access-procedures.ts';

const target = { documentId: '22222222-2222-4222-8222-222222222222' };

const access = publicApiContract.brains.documents.access;

test('only versioned document access writes declare a failed precondition', () => {
  for (const operation of [access.list, access.get, access.add])
    expect(operation['~orpc'].errorMap).not.toHaveProperty('PRECONDITION_FAILED');
  for (const operation of [access.update, access.remove])
    expect(operation['~orpc'].errorMap).toHaveProperty('PRECONDITION_FAILED');
});

test.each([
  ['list', access.list],
  ['get', access.get],
  ['add', access.add],
  ['remove', access.remove],
] as const)(
  '%s accepts brain-boundary and sharing-management not-found answers',
  async (_operation, procedure) => {
    const schema = procedure['~orpc'].errorMap.NOT_FOUND.data;
    for (const value of [{ resource: 'brain' }, { resource: 'document' }, undefined]) {
      expect(await schema['~standard'].validate(value)).toEqual({ value });
    }
    for (const value of [
      null,
      {},
      { resource: 'workspace' },
      { reason: 'not_found' },
      { reason: 'not_found', retryable: false },
    ]) {
      expect((await schema['~standard'].validate(value)).issues).toBeDefined();
    }
  },
);

test('the public remove route refuses the trusted service missing-target signal', async () => {
  const remove = {
    ...target,
    kind: 'remove',
    grantVersion: 'grant',
    userId: 'recipient',
    targetMissing: true,
  };
  expect(DocumentAccessServiceChangeInputSchema.parse(remove)).toEqual(remove);
  const schema = removeDocumentAccess['~orpc'].inputSchemas[0];
  const request = {
    params: { brainId: target.documentId, documentId: target.documentId, userId: 'recipient' },
    query: { grantVersion: remove.grantVersion },
  };
  expect((await schema['~standard'].validate(request)).issues).toBeUndefined();
  for (const query of [{}, { revision: '1' }]) {
    expect((await schema['~standard'].validate({ ...request, query })).issues).toBeDefined();
  }
  expect(
    (await schema['~standard'].validate({ ...request, targetMissing: true })).issues,
  ).toBeDefined();
  expect(
    (
      await schema['~standard'].validate({
        ...request,
        query: { ...request.query, targetMissing: true },
      })
    ).issues,
  ).toBeDefined();
  const add = { ...target, kind: 'add', grants: [{ userId: 'recipient', role: 'viewer' }] };
  expect(DocumentAccessServiceChangeInputSchema.safeParse(add).success).toBe(true);
  expect(
    DocumentAccessServiceChangeInputSchema.safeParse({ ...add, targetMissing: true }).success,
  ).toBe(false);
});

test('sharing refusal vocabulary is closed and conflict variants are disjoint', () => {
  for (const reason of ['caller_unauthorized', 'authorization_stale', 'rate_limited', 'unknown']) {
    expect(
      DocumentAccessManagementRefusalSchema.safeParse({ reason, retryable: true }).success,
    ).toBe(false);
  }
  for (const reason of ['stale', 'sharing_conflict', 'cursor_stale']) {
    const value = { reason, retryable: reason === 'stale' };
    expect(
      DocumentAccessConflictSchema.options.filter((schema) => schema.safeParse(value).success),
    ).toHaveLength(1);
  }
});

test('file access refuses Editor grants while preserving Viewer sharing', () => {
  for (const role of ['viewer', 'editor']) {
    expect(
      DocumentAccessServiceChangeInputSchema.safeParse({
        ...target,
        kind: 'add',
        grants: [{ userId: 'recipient', role }],
      }).success,
    ).toBe(role === 'viewer');
  }
});
