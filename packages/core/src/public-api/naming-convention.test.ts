import { describe, expect, it } from 'vitest';
import {
  localOperationTag,
  type NamedOperation,
  type NamingRule,
  namingViolations,
  OPERATION_ID_MAX_LENGTH,
  OPERATION_VERBS,
  type OperationEffect,
  operationTagGroup,
  RETIRED_VERBS,
} from './naming-convention.ts';

function rulesOf(
  operation: NamedOperation,
  contract: readonly NamedOperation[] = [],
): NamingRule[] {
  return namingViolations(operation, contract).map((violation) => violation.rule);
}

function named(
  routerKey: readonly string[],
  effect: OperationEffect,
  method: string,
  path: string,
): NamedOperation {
  return { routerKey, operationId: routerKey.join('_'), effect, method, path };
}

const restoreVersion = named(
  ['brains', 'documents', 'versions', 'restore'],
  'action',
  'POST',
  '/v1/brains/{brainId}/documents/versions/{versionId}/restore',
);

describe('operation naming rules', () => {
  it('take their verbs from distinct camelCase words, with retired verbs outside the vocabulary', () => {
    const verbs: readonly string[] = [
      ...OPERATION_VERBS.standard,
      ...OPERATION_VERBS.association,
      ...OPERATION_VERBS.custom,
    ];
    const retired = Object.keys(RETIRED_VERBS);
    expect(new Set(verbs).size).toBe(verbs.length);
    for (const verb of [...verbs, ...retired]) expect(verb).toMatch(/^[a-z]+([A-Z][a-z]+)*$/);
    expect(retired.filter((verb) => verbs.includes(verb))).toEqual([]);
  });

  it('accept an action whose path ends in its custom verb', () => {
    expect(namingViolations(restoreVersion)).toEqual([]);
  });

  it('accept standard verbs that add no path segment', () => {
    const bindings = '/v1/brains/{brainId}/folder-sync/bindings';
    expect(
      rulesOf(named(['brains', 'folderSync', 'bindings', 'list'], 'read', 'GET', bindings)),
    ).toEqual([]);
    expect(
      rulesOf(named(['brains', 'folderSync', 'bindings', 'create'], 'create', 'POST', bindings)),
    ).toEqual([]);
    expect(
      rulesOf(
        named(
          ['brains', 'folderSync', 'bindings', 'update'],
          'update',
          'PATCH',
          `${bindings}/{bindingId}`,
        ),
      ),
    ).toEqual([]);
  });

  it('accept an association action at its container or at its own verb', () => {
    const members = '/v1/brains/{brainId}/members';
    expect(rulesOf(named(['members', 'add'], 'action', 'POST', members))).toEqual([]);
    expect(rulesOf(named(['members', 'add'], 'action', 'POST', `${members}/add`))).toEqual([]);
    expect(rulesOf(named(['members', 'add'], 'action', 'POST', `${members}/join`))).toEqual([
      'action-segment-mismatch',
    ]);
  });

  it('match a camelCase verb on a word boundary only', () => {
    expect(
      rulesOf(
        named(
          ['brains', 'trash', 'cleanUp'],
          'action',
          'POST',
          '/v1/brains/{brainId}/trash/clean-up',
        ),
      ),
    ).toEqual([]);
    expect(
      rulesOf(named(['local', 'agents', 'installed'], 'read', 'GET', '/v1/local/agents/installed')),
    ).toEqual(['noun-leaf']);
  });

  it('report a standard verb that carries a noun', () => {
    const deleteMessage = named(
      ['brains', 'comments', 'deleteMessage'],
      'delete',
      'DELETE',
      '/v1/brains/{brainId}/comments/{threadId}/messages/{messageId}',
    );
    expect(namingViolations(deleteMessage)).toEqual([
      {
        rule: 'standard-verb-with-noun',
        expected:
          '"delete" alone, with "message" moved up a level as a resource, found "deleteMessage"',
      },
    ]);
  });

  it('report a standard verb whose declared effect is not the one it names', () => {
    expect(
      rulesOf(
        named(
          ['workspaces', 'billing', 'createCheckoutSession'],
          'action',
          'POST',
          '/v1/workspaces/{workspaceId}/billing/create-checkout-session',
        ),
      ),
    ).toEqual(['standard-verb-with-noun', 'standard-verb-effect']);
    expect(
      namingViolations(
        named(
          ['workspaces', 'billing', 'createCheckoutSession'],
          'action',
          'POST',
          '/v1/workspaces/{workspaceId}/billing/create-checkout-session',
        ),
      )[0]?.expected,
    ).toBe(
      'a leaf that also names the declared action effect, with "checkoutSession" moved up a level as a resource under a standard verb: correct the declared action effect in its own change, since a rename must not change x-openknowledge, or use a custom command verb, found "createCheckoutSession"',
    );
    expect(
      namingViolations(
        named(
          ['workspaces', 'billing', 'createCheckoutSession'],
          'action',
          'POST',
          '/v1/workspaces/{workspaceId}/billing/create-checkout-session',
        ),
      )[1]?.expected,
    ).toBe(
      'a verb for the declared action effect, not "create", which names the create effect: correct the declared action effect in its own change, since a rename must not change x-openknowledge, or use a custom command verb, found "createCheckoutSession"',
    );
    expect(
      namingViolations(
        named(['brains', 'trash', 'get'], 'update', 'PATCH', '/v1/brains/{brainId}/trash'),
      ),
    ).toEqual([
      {
        rule: 'standard-verb-effect',
        expected:
          'a verb for the declared update effect, not "get", which names the read effect: use "update", or, if the declared update effect is wrong, correct it in its own change, since a rename must not change x-openknowledge, found "get"',
      },
    ]);
    expect(
      namingViolations(
        named(
          ['brains', 'trash', 'updateItems'],
          'read',
          'GET',
          '/v1/brains/{brainId}/trash/items',
        ),
      ),
    ).toEqual([
      {
        rule: 'standard-verb-with-noun',
        expected:
          'a leaf that also names the declared read effect, with "items" moved up a level as a resource under a standard verb: use "get" or "list", or, if the declared read effect is wrong, correct it in its own change, since a rename must not change x-openknowledge, found "updateItems"',
      },
      {
        rule: 'standard-verb-effect',
        expected:
          'a verb for the declared read effect, not "update", which names the update effect: use "get" or "list", or, if the declared read effect is wrong, correct it in its own change, since a rename must not change x-openknowledge, found "updateItems"',
      },
    ]);
  });

  it('report the bare sibling of a non-standard verb two siblings share', () => {
    const resolve = named(['pages', 'resolve'], 'read', 'GET', '/v1/pages/{pageId}');
    const resolveName = named(['pages', 'resolveName'], 'read', 'GET', '/v1/pages/resolve-name');
    const list = named(
      ['account', 'notifications', 'list'],
      'read',
      'GET',
      '/v1/account/notifications',
    );
    const listUnread = named(
      ['account', 'notifications', 'listUnread'],
      'read',
      'GET',
      '/v1/account/notifications/unread',
    );
    expect(namingViolations(resolve, [resolve, resolveName])).toEqual([
      {
        rule: 'shared-verb-needs-noun',
        expected:
          'a noun on the bare leaf, or pages.resolveName moved under a sub-resource with a standard verb, because both start with "resolve", found "resolve"',
      },
    ]);
    expect(rulesOf(resolveName, [resolve, resolveName])).toEqual([]);
    expect(rulesOf(list, [list, listUnread])).toEqual([]);
  });

  it('point a retired or noun action leaf at its replacement rather than its own segment', () => {
    expect(
      namingViolations(
        named(
          ['brains', 'validation', 'editFrontmatterSchema'],
          'action',
          'POST',
          '/v1/brains/{brainId}/validation/frontmatter-schema-edits',
        ),
      ).map((violation) => violation.expected),
    ).toEqual([
      'the replacement for the retired verb "edit" (update, or on an action the command verb, such as patch for a document or configuration file and open for local.skills.openExternal), found "editFrontmatterSchema"',
      'an action path ending in the kebab-cased leaf that replaces "editFrontmatterSchema", found /v1/brains/{brainId}/validation/frontmatter-schema-edits',
    ]);
    expect(
      namingViolations(
        named(
          ['brains', 'folderSync', 'batches', 'page'],
          'action',
          'POST',
          '/v1/brains/{brainId}/folder-sync/batches/{batchId}/pages',
        ),
      ).map((violation) => violation.expected),
    ).toEqual([
      'a router leaf that starts with a verb from OPERATION_VERBS, found "page"',
      'an action path ending in the kebab-cased leaf that replaces "page", found /v1/brains/{brainId}/folder-sync/batches/{batchId}/pages',
    ]);
  });

  it('allow a create path at its own leaf only for a custom verb', () => {
    const reply = named(
      ['brains', 'comments', 'reply'],
      'create',
      'POST',
      '/v1/brains/{brainId}/comments/reply',
    );
    const importFile = named(
      ['brains', 'files', 'import'],
      'create',
      'POST',
      '/v1/brains/{brainId}/files/import',
    );
    expect(rulesOf(reply)).toEqual(['retired-verb', 'path-effect-shape']);
    expect(rulesOf(importFile)).toEqual([]);
  });

  it('report a router leaf that does not start with a vocabulary verb', () => {
    expect(
      rulesOf(
        named(
          ['brains', 'links', 'backlinks'],
          'read',
          'GET',
          '/v1/brains/{brainId}/links/backlinks',
        ),
      ),
    ).toEqual(['noun-leaf']);
  });

  it('keep update for PATCH and give a PUT its own verb', () => {
    const skill = '/v1/brains/{brainId}/skills/{name}';
    expect(rulesOf(named(['brains', 'skills', 'update'], 'update', 'PATCH', skill))).toEqual([]);
    expect(rulesOf(named(['brains', 'skills', 'replace'], 'update', 'PUT', skill))).toEqual([]);
    expect(
      rulesOf(
        named(
          ['workspaces', 'companyDomains', 'approve'],
          'update',
          'PUT',
          '/v1/workspaces/{workspaceId}/company-domains/{domain}',
        ),
      ),
    ).toEqual([]);
    expect(namingViolations(named(['brains', 'skills', 'update'], 'update', 'PUT', skill))).toEqual(
      [
        {
          rule: 'update-verb-method',
          expected:
            'replace, or the command verb of an action, on a PUT, since update names a PATCH, found "update"',
        },
      ],
    );
    expect(
      namingViolations(named(['brains', 'skills', 'patch'], 'update', 'PATCH', skill)),
    ).toEqual([
      {
        rule: 'update-verb-method',
        expected: 'update on a PATCH, found "patch"',
      },
    ]);
    expect(
      rulesOf(
        named(['brains', 'members', 'add'], 'update', 'PATCH', '/v1/brains/{brainId}/members'),
      ),
    ).toContain('update-verb-method');
  });

  it('report a retired verb with its replacement', () => {
    expect(
      namingViolations(
        named(['brains', 'assets', 'read'], 'read', 'GET', '/v1/brains/{brainId}/assets'),
      ),
    ).toEqual([
      {
        rule: 'retired-verb',
        expected: 'the replacement for the retired verb "read" (get), found "read"',
      },
    ]);
    expect(
      rulesOf(
        named(
          ['brains', 'comments', 'reply'],
          'create',
          'POST',
          '/v1/brains/{brainId}/comments/{threadId}/messages',
        ),
      ),
    ).toEqual(['retired-verb', 'path-effect-shape']);
  });

  it('report an operationId that is not the router key joined with underscores', () => {
    expect(namingViolations({ ...restoreVersion, operationId: 'restoreDocumentVersion' })).toEqual([
      {
        rule: 'operation-id-not-derived',
        expected: 'operationId "brains_documents_versions_restore", found "restoreDocumentVersion"',
      },
    ]);
  });

  it('report an operationId that a tool name cannot carry', () => {
    expect(
      rulesOf({ ...restoreVersion, operationId: 'brains.documents.versions.restore' }),
    ).toEqual(['operation-id-not-derived', 'operation-id-invalid-characters']);
  });

  it(`report a derived operationId longer than ${OPERATION_ID_MAX_LENGTH} characters`, () => {
    const routerKey = ['brains', 'documentEditSessions', 'frontmatterFields', 'restore'];
    expect(routerKey.join('_').length).toBeGreaterThan(OPERATION_ID_MAX_LENGTH);
    expect(
      rulesOf(
        named(
          routerKey,
          'action',
          'POST',
          '/v1/brains/{brainId}/document-edit-sessions/frontmatter-fields/restore',
        ),
      ),
    ).toEqual(['operation-id-too-long']);
  });

  it('report an underscore inside a router key segment', () => {
    expect(
      rulesOf(
        named(
          ['brains', 'documents', 'versions', 'restoreAll_v2'],
          'action',
          'POST',
          '/v1/brains/{brainId}/documents/versions/restore-all-v2',
        ),
      ),
    ).toEqual(['router-key-underscore', 'action-segment-mismatch']);
  });

  it('report a router key segment the oRPC client proxy answers itself', () => {
    const apply = named(['local', 'agents', 'apply'], 'action', 'POST', '/v1/local/agents/apply');
    expect(namingViolations(apply)).toEqual([
      {
        rule: 'router-key-reserved-segment',
        expected:
          'router key segments the typed client can reach, found apply, which the oRPC client proxy answers itself (then, bind, call, apply, valueOf, toString, toJSON)',
      },
    ]);
    for (const segment of ['then', 'bind', 'call', 'valueOf', 'toString', 'toJSON'])
      expect(
        rulesOf(
          named(['brains', segment, 'list'], 'read', 'GET', `/v1/brains/${segment.toLowerCase()}`),
        ),
        segment,
      ).toContain('router-key-reserved-segment');
    expect(rulesOf(named(['brains', 'name', 'get'], 'read', 'GET', '/v1/brains/name'))).toEqual([]);
  });

  it('report a static path segment that is not kebab-case', () => {
    expect(
      rulesOf(
        named(
          ['brains', 'folderSync', 'bindings', 'list'],
          'read',
          'GET',
          '/v1/brains/{brainId}/folderSync/bindings',
        ),
      ),
    ).toEqual(['path-segment-not-kebab', 'namespace-not-in-path']);
  });

  it('report a router namespace the path leaves out or reorders', () => {
    const missing = named(['account', 'settings', 'get'], 'read', 'GET', '/v1/me/settings');
    const reordered = {
      ...restoreVersion,
      path: '/v1/brains/{brainId}/versions/documents/restore',
    };
    expect(rulesOf(missing)).toEqual(['namespace-not-in-path']);
    expect(rulesOf(reordered)).toEqual(['namespace-not-in-path']);
  });

  it('report a read, update or delete path that ends in another verb', () => {
    expect(
      rulesOf(
        named(
          ['account', 'notifications', 'markRead'],
          'update',
          'PUT',
          '/v1/account/notifications/read',
        ),
      ),
    ).toEqual(['path-effect-shape']);
    expect(
      rulesOf(
        named(
          ['account', 'notifications', 'markRead'],
          'update',
          'PUT',
          '/v1/account/notifications/mark-read',
        ),
      ),
    ).toEqual([]);
    expect(
      rulesOf(named(['brains', 'search'], 'read', 'GET', '/v1/brains/{brainId}/search')),
    ).toEqual([]);
  });

  it('read a kebab-case last segment as the camelCase verb it spells', () => {
    expect(
      rulesOf(
        named(['brains', 'trash', 'get'], 'read', 'GET', '/v1/brains/{brainId}/trash/clean-up'),
      ),
    ).toEqual(['path-effect-shape']);
    expect(
      rulesOf(
        named(['brains', 'trash', 'list'], 'read', 'GET', '/v1/brains/{brainId}/trash/cleanup'),
      ),
    ).toEqual([]);
  });

  it('report a create path that ends neither at the parent nor at its own custom verb', () => {
    const create = named(
      ['brains', 'folders', 'create'],
      'create',
      'POST',
      '/v1/brains/{brainId}/folders/new',
    );
    const staged = named(
      ['brains', 'folderSync', 'batches', 'stage'],
      'create',
      'POST',
      '/v1/brains/{brainId}/folder-sync/batches/staged',
    );
    expect(namingViolations(create)).toEqual([
      {
        rule: 'path-effect-shape',
        expected: 'a create path ending in /folders, found /v1/brains/{brainId}/folders/new',
      },
    ]);
    expect(rulesOf({ ...create, path: '/v1/brains/{brainId}/folders' })).toEqual([]);
    expect(rulesOf(staged)).toEqual(['path-effect-shape']);
    expect(rulesOf({ ...staged, path: '/v1/brains/{brainId}/folder-sync/batches/stage' })).toEqual(
      [],
    );
  });

  it('report an action path that does not end in its kebab-cased leaf', () => {
    const plural = named(
      ['brains', 'documents', 'move'],
      'action',
      'POST',
      '/v1/brains/{brainId}/documents/moves',
    );
    const trailingParameter = named(
      ['brains', 'folderSync', 'batches', 'execute'],
      'action',
      'POST',
      '/v1/brains/{brainId}/folder-sync/batches/{batchId}/operations/{operationId}',
    );
    expect(namingViolations(plural)).toEqual([
      {
        rule: 'action-segment-mismatch',
        expected: 'an action path ending in /move, found /v1/brains/{brainId}/documents/moves',
      },
    ]);
    expect(rulesOf(trailingParameter)).toEqual(['action-segment-mismatch']);
  });

  it('report a write that sits directly under a custom-verb read', () => {
    const search = named(
      ['brains', 'documents', 'search'],
      'read',
      'GET',
      '/v1/brains/{brainId}/documents/search',
    );
    const list = named(
      ['brains', 'documents', 'list'],
      'read',
      'GET',
      '/v1/brains/{brainId}/documents',
    );
    const save = named(
      ['brains', 'documents', 'save'],
      'action',
      'POST',
      '/v1/brains/{brainId}/documents/search/save',
    );
    const sync = named(
      ['brains', 'documents', 'sync'],
      'action',
      'POST',
      '/v1/brains/{brainId}/documents/sync',
    );
    expect(namingViolations(save, [search, list, save, sync])).toEqual([
      {
        rule: 'action-under-custom-read',
        expected:
          'a path outside /v1/brains/{brainId}/documents/search, the path of the custom-verb read brains.documents.search, found /v1/brains/{brainId}/documents/search/save',
      },
    ]);
    expect(rulesOf(sync, [search, list, save, sync])).toEqual([]);
  });
});

describe('operation tags', () => {
  it('name a local operation by the second level of its router key in sentence case', () => {
    expect(localOperationTag(['local', 'clientLogs', 'submit'])).toBe('Client logs');
    expect(localOperationTag(['local', 'metrics', 'reconciliation', 'get'])).toBe('Metrics');
  });

  it('name the scope for a method directly under it', () => {
    expect(localOperationTag(['local', 'get'])).toBe('Local');
  });

  it('group tags by the first level of the router key', () => {
    expect(operationTagGroup(['brains', 'validation', 'fix'])).toBe('Brains');
    expect(operationTagGroup(['me', 'settings', 'get'])).toBe('Me');
    expect(operationTagGroup(['skillRegistry'])).toBe('Skill registry');
    expect(operationTagGroup(['local', 'metrics', 'reconciliation', 'get'])).toBe('Local');
  });
});
