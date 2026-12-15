import { BrainActionDeniedError, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { expect, test, vi } from 'vitest';
import type { BrainPermissionAccess } from './brain-action-authority.ts';
import {
  requireEffectiveDocumentAuthority,
  UndeclaredDocumentPermissionError,
} from './document-action-authority.ts';
import { everyDocumentGranted } from './document-grants.test-helper.ts';
import { declaredActionAccess, routeDeclaration } from './entry-actions.ts';

const authority = { assertCurrent() {} };
const denied = () => {
  throw new BrainActionDeniedError('permission');
};

const DECLARING_ROUTES = {
  can_view: publicApiContract.brains.documents.get,
  can_edit: publicApiContract.brains.documents.content.write,
} as const;

function leased(
  permissions: BrainPermissionAccess,
  permission: keyof typeof DECLARING_ROUTES = 'can_edit',
) {
  return declaredActionAccess(permissions, routeDeclaration(DECLARING_ROUTES[permission]));
}

test('a file check for a permission the route does not declare is refused before any access read', async () => {
  const project = vi.fn(async () => authority);
  const requireDocument = vi.fn(async (documentId: string) => ({ ...authority, documentId }));
  await expect(
    requireEffectiveDocumentAuthority(
      { scope: 'project', documentAccess: { assertRequestCurrent() {}, requireDocument } },
      leased({ require: project }, 'can_view'),
      () => ({ documentId: 'file', exists: true }),
      'can_edit',
    ),
  ).rejects.toBeInstanceOf(UndeclaredDocumentPermissionError);
  expect(project).not.toHaveBeenCalled();
  expect(requireDocument).not.toHaveBeenCalled();
});

test('an edit lease asks for the declared permission, and only for view to shape its refusal', async () => {
  const asked: string[] = [];
  await expect(
    requireEffectiveDocumentAuthority(
      {
        scope: 'project',
        documentAccess: { assertRequestCurrent() {}, requireDocument: async () => denied() },
      },
      leased({
        require: async (permission) => {
          asked.push(permission);
          return permission === 'can_view' ? authority : denied();
        },
      }),
      () => ({ documentId: 'file', exists: true }),
      'can_edit',
    ),
  ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
  expect(asked).toEqual(['can_edit', 'can_view']);
});

test('inherited brain read and edit do not require a file grant', async () => {
  const requireDocument = vi.fn(denied);
  const access = {
    scope: 'project' as const,
    documentAccess: { assertRequestCurrent() {}, requireDocument },
  };
  for (const permission of ['can_view', 'can_edit'] as const)
    expect(
      await requireEffectiveDocumentAuthority(
        access,
        leased({ require: async () => authority }, permission),
        () => ({ documentId: 'file', exists: true }),
        permission,
      ),
    ).toHaveProperty('assertCurrent');
  expect(requireDocument).not.toHaveBeenCalled();
});

test('a named file grant upgrades a brain Viewer only for that target', async () => {
  const access = {
    scope: 'project' as const,
    documentAccess: {
      assertRequestCurrent() {},
      requireDocument: async (documentId: string) => {
        if (documentId !== 'shared') denied();
        return { ...authority, documentId };
      },
    },
  };
  const project = leased({
    require: async (permission: string) => (permission === 'can_view' ? authority : denied()),
  });
  await expect(
    requireEffectiveDocumentAuthority(
      access,
      project,
      () => ({ documentId: 'shared', exists: true }),
      'can_edit',
    ),
  ).resolves.toHaveProperty('assertCurrent');
  await expect(
    requireEffectiveDocumentAuthority(
      access,
      project,
      () => ({ documentId: 'sibling', exists: true }),
      'can_edit',
    ),
  ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
});

test.each(['credential', 'stale', 'superseded'] as const)(
  'never falls back on %s',
  async (reason) => {
    const requireDocument = vi.fn(async (documentId: string) => ({ ...authority, documentId }));
    await expect(
      requireEffectiveDocumentAuthority(
        { scope: 'project', documentAccess: { assertRequestCurrent() {}, requireDocument } },
        leased({
          require: async () => {
            throw new BrainActionDeniedError(reason);
          },
        }),
        () => ({ documentId: 'file', exists: true }),
        'can_edit',
      ),
    ).rejects.toMatchObject({
      code:
        reason === 'credential'
          ? 'UNAUTHORIZED'
          : reason === 'stale'
            ? 'BRAIN_ACTION_STALE'
            : 'BRAIN_ACTION_SUPERSEDED',
    });
    expect(requireDocument).not.toHaveBeenCalled();
  },
);

test('file-only unshared edit is concealed but shared Viewer edit is forbidden', async () => {
  const access = {
    scope: 'documents' as const,
    grantedDocumentIds: everyDocumentGranted,
    documentAccess: {
      assertRequestCurrent() {},
      requireDocument: async (documentId: string, permission: string) => {
        if (documentId !== 'shared' || permission !== 'can_view') denied();
        return { ...authority, documentId };
      },
    },
  };
  await expect(
    requireEffectiveDocumentAuthority(
      access,
      undefined,
      () => ({ documentId: 'sibling', exists: true }),
      'can_edit',
    ),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    requireEffectiveDocumentAuthority(
      access,
      undefined,
      () => ({ documentId: 'shared', exists: true }),
      'can_edit',
    ),
  ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
});

const BRAIN_NOT_FOUND = {
  defined: false,
  code: 'NOT_FOUND',
  message: 'Project not found',
  data: { resource: 'brain' },
};
const DOCUMENT_NOT_FOUND = {
  defined: false,
  code: 'NOT_FOUND',
  message: 'Document not found',
  data: { resource: 'document' },
};

async function refusalOf(attempt: Promise<unknown>): Promise<unknown> {
  const error = await attempt.then(
    () => undefined,
    (error: unknown) => error,
  );
  return error instanceof ORPCError ? error.toJSON() : error;
}

const sharedOnly = {
  assertRequestCurrent() {},
  requireDocument: async (documentId: string) => {
    if (documentId !== 'shared') denied();
    return { ...authority, documentId };
  },
};

const brainViewDenied = leased({ require: async () => denied() }, 'can_view');

test.each([
  { target: 'a sibling it was not shared', documentId: 'sibling', exists: true },
  { target: 'a path that names nothing', documentId: undefined, exists: false },
  { target: 'a deleted document', documentId: 'deleted', exists: false },
  { target: 'its shared file once deleted', documentId: 'shared', exists: false },
])(
  'a caller without brain access asking for $target hears the brain is not found',
  async ({ documentId, exists }) => {
    const target = () => ({ documentId, exists });
    for (const permission of ['can_view', 'can_edit', 'can_comment'] as const) {
      expect(
        await refusalOf(
          requireEffectiveDocumentAuthority(
            {
              scope: 'documents',
              grantedDocumentIds: new Set(['shared']),
              documentAccess: sharedOnly,
            },
            undefined,
            target,
            permission,
          ),
        ),
      ).toEqual(BRAIN_NOT_FOUND);
    }
    for (const permission of ['can_view', 'can_edit'] as const)
      expect(
        await refusalOf(
          requireEffectiveDocumentAuthority(
            { scope: 'project', documentAccess: sharedOnly },
            permission === 'can_view'
              ? brainViewDenied
              : leased({ require: async () => denied() }, 'can_edit'),
            target,
            permission,
          ),
        ),
      ).toEqual(BRAIN_NOT_FOUND);
  },
);

test('a file guest whose shared file is replaced mid-request hears the brain is not found', async () => {
  let documentId = 'shared';
  const handle = await requireEffectiveDocumentAuthority(
    { scope: 'documents', grantedDocumentIds: everyDocumentGranted, documentAccess: sharedOnly },
    undefined,
    () => ({ documentId, exists: true }),
    'can_view',
  );
  documentId = 'replacement';
  expect(
    await refusalOf(
      Promise.resolve().then(() => {
        handle.assertCurrent();
      }),
    ),
  ).toEqual(BRAIN_NOT_FOUND);
});

test('a file guest whose shared file is replaced while its grant is checked hears the brain is not found', async () => {
  let documentId = 'shared';
  expect(
    await refusalOf(
      requireEffectiveDocumentAuthority(
        {
          scope: 'documents',
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            ...sharedOnly,
            requireDocument: async (id: string) => {
              const granted = await sharedOnly.requireDocument(id);
              documentId = 'replacement';
              return granted;
            },
          },
        },
        undefined,
        () => ({ documentId, exists: true }),
        'can_view',
      ),
    ),
  ).toEqual(BRAIN_NOT_FOUND);
});

test('a brain member whose document is replaced mid-request hears the document is not found', async () => {
  let documentId = 'file';
  const handle = await requireEffectiveDocumentAuthority(
    { scope: 'project', documentAccess: sharedOnly },
    leased({ require: async () => authority }, 'can_view'),
    () => ({ documentId, exists: true }),
    'can_view',
  );
  documentId = 'replacement';
  expect(
    await refusalOf(
      Promise.resolve().then(() => {
        handle.assertCurrent();
      }),
    ),
  ).toEqual(DOCUMENT_NOT_FOUND);
});

test('mapped superseded access cannot fall back to a granting file adapter', async () => {
  const requireDocument = vi.fn(async (documentId: string) => ({ ...authority, documentId }));
  const error = new ORPCError('BRAIN_ACTION_SUPERSEDED', { data: { permission: 'can_edit' } });
  await expect(
    requireEffectiveDocumentAuthority(
      { scope: 'project', documentAccess: { assertRequestCurrent() {}, requireDocument } },
      leased({
        require: async () => {
          throw error;
        },
      }),
      () => ({ documentId: 'file', exists: true }),
      'can_edit',
    ),
  ).rejects.toBe(error);
  expect(requireDocument).not.toHaveBeenCalled();
});

test.each(['project', 'document'] as const)(
  '%s authority maps post-acquisition currency refusal',
  async (source) => {
    let valid = true;
    const checked = {
      assertCurrent() {
        if (!valid) throw new BrainActionDeniedError('superseded', { permission: 'can_edit' });
      },
    };
    const handle = await requireEffectiveDocumentAuthority(
      {
        scope: source === 'project' ? 'project' : 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {},
          requireDocument: async (documentId) => ({ ...checked, documentId }),
        },
      },
      source === 'project' ? leased({ require: async () => checked }) : undefined,
      () => ({ documentId: 'file', exists: true }),
      'can_edit',
    );
    valid = false;
    expect(() => handle.assertCurrent()).toThrow(
      expect.objectContaining({
        code: 'BRAIN_ACTION_SUPERSEDED',
        data: { permission: 'can_edit' },
        message: expect.stringContaining('Document access changed'),
      }),
    );
  },
);

test('inherited Editor accesses an existing unregistered file without checking file currency', async () => {
  const check = vi.fn(() => {
    throw new BrainActionDeniedError('stale');
  });
  const requireDocument = vi.fn(denied);
  const access = {
    scope: 'project' as const,
    documentAccess: { assertRequestCurrent: check, requireDocument },
  };
  for (const permission of ['can_view', 'can_edit'] as const) {
    const handle = await requireEffectiveDocumentAuthority(
      access,
      leased({ require: async () => authority }, permission),
      () => ({ documentId: undefined, exists: true }),
      permission,
    );
    expect(() => handle.assertCurrent()).not.toThrow();
  }
  expect(check).not.toHaveBeenCalled();
  expect(requireDocument).not.toHaveBeenCalled();
});

test('a brain Viewer retains the brain edit refusal for a missing name', async () => {
  await expect(
    requireEffectiveDocumentAuthority(
      {
        scope: 'project',
        documentAccess: { assertRequestCurrent() {}, requireDocument: async () => denied() },
      },
      leased({ require: async (permission) => (permission === 'can_view' ? authority : denied()) }),
      () => ({ documentId: undefined, exists: false }),
      'can_edit',
    ),
  ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
});

test.each([
  { target: 'an existing file', documentId: 'file', exists: true },
  { target: 'a missing name', documentId: undefined, exists: false },
])(
  "a brain Viewer refused an edit on $target hears the brain's reasons for it and is asked for a brain role, not a file share",
  async ({ documentId, exists }) => {
    const reasons = ['insufficient_role', 'workspace_read_only'] as const;
    await expect(
      requireEffectiveDocumentAuthority(
        {
          scope: 'project',
          documentAccess: { assertRequestCurrent() {}, requireDocument: async () => denied() },
        },
        leased({
          require: async (permission) => {
            if (permission === 'can_view') return authority;
            throw new BrainActionDeniedError('permission', { permission, reasons });
          },
        }),
        () => ({ documentId, exists }),
        'can_edit',
      ),
    ).rejects.toMatchObject({
      code: 'INSUFFICIENT_ROLE',
      message: 'This action needs edit access. Ask a brain Owner or Editor to grant it.',
      data: { permission: 'can_edit', reasons: [...reasons] },
    });
  },
);

test.each([
  { workspace: 'writable', reasons: ['document_share_only'] },
  { workspace: 'read-only', reasons: ['document_share_only', 'workspace_read_only'] },
] as const)(
  'a file-only caller refused an edit hears the file share its access names, and that a share allows viewing only: $workspace workspace',
  async ({ reasons }) => {
    await expect(
      requireEffectiveDocumentAuthority(
        {
          scope: 'documents',
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            assertRequestCurrent() {},
            requireDocument: async (documentId: string, permission: string) => {
              if (permission === 'can_view') return { ...authority, documentId };
              throw new BrainActionDeniedError('permission', {
                permission: 'can_edit',
                reasons,
              });
            },
          },
        },
        undefined,
        () => ({ documentId: 'file', exists: true }),
        'can_edit',
      ),
    ).rejects.toMatchObject({
      code: 'DOCUMENT_SHARE_ONLY',
      message:
        'This action needs edit access. A document share gives you view access only. A brain Owner can give a workspace member a role that allows editing, commenting and sharing.',
      data: { permission: 'can_edit', reasons: [...reasons] },
    });
  },
);

test('a file-only caller refused an edit hears no brain reasons', async () => {
  const refusal = await requireEffectiveDocumentAuthority(
    {
      scope: 'documents',
      grantedDocumentIds: everyDocumentGranted,
      documentAccess: {
        assertRequestCurrent() {},
        requireDocument: async (documentId: string, permission: string) => {
          if (permission === 'can_view') return { ...authority, documentId };
          return denied();
        },
      },
    },
    undefined,
    () => ({ documentId: 'file', exists: true }),
    'can_edit',
  ).catch((error: unknown) => error);
  expect(refusal).toMatchObject({ code: 'INSUFFICIENT_ROLE' });
  expect((refusal as ORPCError<string, Record<string, unknown>>).data ?? {}).not.toHaveProperty(
    'reasons',
  );
});

test.each(['credential', 'stale', 'superseded'] as const)(
  'preserves request-wide %s loss detected during a document lookup',
  async (reason) => {
    let lost = false;
    const refusal = new BrainActionDeniedError(reason, { permission: 'can_comment' });
    await expect(
      requireEffectiveDocumentAuthority(
        {
          scope: 'documents',
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            assertRequestCurrent() {
              if (lost) throw refusal;
            },
            async requireDocument() {
              lost = true;
              throw refusal;
            },
          },
        },
        undefined,
        () => ({ documentId: 'file', exists: true }),
        'can_comment',
      ),
    ).rejects.toMatchObject(
      reason === 'credential'
        ? { code: 'UNAUTHORIZED' }
        : {
            code: reason === 'stale' ? 'BRAIN_ACTION_STALE' : 'BRAIN_ACTION_SUPERSEDED',
            data: { permission: 'can_comment' },
          },
    );
  },
);
