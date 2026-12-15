import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { DocumentAuthorizationDecisionSchema } from './document-permissions.ts';

const allowed = {
  scope: 'documents',
  projectId: 'project',
  documentId: randomUUID(),
  allowed: true,
  authorizationRevision: '7',
  capabilities: { canView: true, canEdit: false, canComment: false, canShare: false },
} as const;

test('an allowed document decision can say what limits it, and a refusal cannot', () => {
  expect(DocumentAuthorizationDecisionSchema.parse(allowed)).toEqual(allowed);
  const limited = { ...allowed, accessLimit: 'workspace_read_only' };
  expect(DocumentAuthorizationDecisionSchema.parse(limited)).toEqual(limited);
  expect(
    DocumentAuthorizationDecisionSchema.safeParse({ ...allowed, accessLimit: '' }).success,
  ).toBe(false);
  expect(
    DocumentAuthorizationDecisionSchema.safeParse({
      scope: 'documents',
      projectId: allowed.projectId,
      documentId: allowed.documentId,
      allowed: false,
      accessLimit: 'workspace_read_only',
    }).success,
  ).toBe(false);
});

test('a file decision reads a missing permission as not granted, ignores one it does not know, and still requires view', () => {
  const { canShare: _left, ...sent } = allowed.capabilities;
  expect(
    DocumentAuthorizationDecisionSchema.parse({
      ...allowed,
      capabilities: { ...sent, canEdit: true, canPublishPages: true },
    }),
  ).toEqual({ ...allowed, capabilities: { ...allowed.capabilities, canEdit: true } });
  expect(
    DocumentAuthorizationDecisionSchema.parse({ ...allowed, capabilities: { canView: true } }),
  ).toEqual(allowed);
  for (const capabilities of [
    { ...allowed.capabilities, canView: false },
    { ...allowed.capabilities, canView: undefined },
    { ...allowed.capabilities, canEdit: 'true' },
    { ...allowed.capabilities, canComment: null },
    ['canView'],
  ])
    expect(
      DocumentAuthorizationDecisionSchema.safeParse({ ...allowed, capabilities }).success,
      JSON.stringify(capabilities),
    ).toBe(false);
  expect(
    DocumentAuthorizationDecisionSchema.safeParse({ ...allowed, principal: { id: 'mallory' } })
      .success,
  ).toBe(false);
});
