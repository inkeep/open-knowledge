import { randomUUID } from 'node:crypto';
import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { createORPCErrorConstructorMap, type ErrorMap } from '@orpc/contract';
import { ORPCError } from '@orpc/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { validateAgentId } from '../agent-id.ts';
import { AgentSessionCapacityError, DocumentClosingError } from '../agent-sessions.ts';
import { NestedBrainScopeError } from '../brain-content-scope.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
  payloadTooLarge,
} from '../brain-operation-error.ts';
import { StrandedAssetRenameRefusal } from '../brain-pages/index.ts';
import { agentAppendFailure, historyRefusalProblem } from '../brain-responses.ts';
import { BrainBusyError } from '../brain-work-budget.ts';
import { FolderSyncPausedError } from '../folder-sync-pause.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { ContentScopeAdmissionError } from '../server-content-policy.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import { AgentWriteRefusedError, QUARANTINED_PAGE_DETAIL } from '../storage/providers.ts';
import { changedNothing } from './document-edits.ts';
import {
  type BrainFileActionsPublicApiOptions,
  createBrainFileActionsPublicApi,
} from './file-actions.ts';
import { operationError, pageWrite } from './operations.ts';

function retryAfterOf(error: unknown): string | null | undefined {
  const guided = Object.getOwnPropertySymbols(error as object).find(
    (symbol) => symbol.description === 'retry-after',
  );
  return guided === undefined
    ? undefined
    : (Reflect.get(error as object, guided) as string | null | undefined);
}

const factory =
  (code: string) =>
  ({ message, data }: { message: string; data?: unknown }) =>
    Object.defineProperty(new ORPCError(code, { message, data }), 'defined', { value: true });

const errors = Object.fromEntries(
  [
    'BAD_REQUEST',
    'FORBIDDEN',
    'NOT_FOUND',
    'SERVICE_UNAVAILABLE',
    'PAYLOAD_TOO_LARGE',
    'RESERVED_DOC_NAME',
    'FRONTMATTER_MALFORMED',
    'RENAME_TOO_MANY_DOCUMENTS',
    'LINKS_NOT_READY',
    'URL_NOT_ALLOWED',
    'STORE_REFUSED',
    'DOC_ALREADY_EXISTS',
    'NAME_COLLISION',
    'DOC_HAS_NO_HISTORY',
    'CONCURRENT_OPERATION',
    'GIT_OPERATION_IN_PROGRESS',
    'CONCURRENT_OVERWRITE_REFUSED',
    'NOT_IMPLEMENTED',
    'STORAGE_ERROR',
    'STORAGE_FULL',
    'TOO_MANY_AGENT_SESSIONS',
    'BRAIN_BUSY',
  ].map((code) => [code, factory(code)]),
) as Record<string, ReturnType<typeof factory>> & { BAD_REQUEST: ReturnType<typeof factory> };

const { FORBIDDEN: _forbidden, ...withoutForbidden } = errors;

describe('operationError', () => {
  it.each([
    [400, 'invalid-request', 'BAD_REQUEST'],
    [400, 'reserved-doc-name', 'RESERVED_DOC_NAME'],
    [409, 'doc-already-exists', 'DOC_ALREADY_EXISTS'],
    [409, 'name-collision', 'NAME_COLLISION'],
    [413, 'payload-too-large', 'PAYLOAD_TOO_LARGE'],
    [400, 'frontmatter-malformed', 'FRONTMATTER_MALFORMED'],
    [400, 'invalid-frontmatter-patch', 'BAD_REQUEST'],
    [400, 'url-not-allowed', 'URL_NOT_ALLOWED'],
    [409, 'doc-has-no-history', 'DOC_HAS_NO_HISTORY'],
    [501, 'not-implemented', 'NOT_IMPLEMENTED'],
    [503, 'concurrent-operation', 'CONCURRENT_OPERATION'],
  ] as const)('maps a %s %s refusal to %s without reason or type', (status, type, code) => {
    const error = operationError(errors, operationProblem(status, type, 'Refused.'));
    expect(error).toBeInstanceOf(ORPCError);
    expect(error).toMatchObject({ code, message: 'Refused.', defined: true });
    const { data } = error as ORPCError<string, object | undefined>;
    expect(data ?? {}).not.toHaveProperty('reason');
    expect(data ?? {}).not.toHaveProperty('type');
  });

  it('falls back to the HTTP kind of a refusal whose cause the operation does not declare', () => {
    const undeclared = { BAD_REQUEST: factory('BAD_REQUEST'), NOT_FOUND: factory('NOT_FOUND') };
    expect(
      operationError(undeclared, operationProblem(400, 'reserved-doc-name', 'Refused.')),
    ).toMatchObject({ code: 'BAD_REQUEST', message: 'Refused.' });
    const conflict = operationProblem(409, 'doc-already-exists', 'Refused.');
    expect(operationError(undeclared, conflict)).toBe(conflict);
  });

  it('answers a folder paused on another branch as a lasting Git refusal, not a content conflict', () => {
    const paused = new FolderSyncPausedError('Deleting an attachment', {
      pause: { kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'other' },
      description: 'the folder is on other',
    });
    const error = operationError(errors, paused) as ORPCError<string, object>;
    expect(error).toMatchObject({ code: 'GIT_OPERATION_IN_PROGRESS' });
    expect(error.data).not.toHaveProperty('retryAfterSeconds');
    expect(retryAfterOf(error)).toBeNull();
  });

  it.each(['unindexed-pages', 'link-index-incomplete', 'mentioning-unindexed-pages'] as const)(
    'answers a %s rename refusal as links not ready, with nothing committed',
    (counted) => {
      const cause = new LinkCandidatesOverCapError(counted, 5_000);
      expect(operationError(errors, cause)).toMatchObject({
        code: 'LINKS_NOT_READY',
        message: cause.message,
        data: { committed: false },
      });
    },
  );

  it.each(['linking-pages', 'linking-bytes', 'mentioning-moved-files', 'whole-project'] as const)(
    'answers a %s rename refusal as too many linking documents',
    (counted) => {
      const cause = new LinkCandidatesOverCapError(counted, 5_000);
      const error = operationError(errors, cause);
      expect(error).toMatchObject({ code: 'RENAME_TOO_MANY_DOCUMENTS', message: cause.message });
      expect((error as ORPCError<string, object | undefined>).data ?? {}).not.toHaveProperty(
        'retryable',
      );
    },
  );

  it('names the resource of a missing document and sends no reason or type', () => {
    expect(
      (
        operationError(errors, operationProblem(404, 'doc-not-found', 'Gone.')) as ORPCError<
          string,
          unknown
        >
      ).data,
    ).toEqual({ resource: 'document' });
    const missing = operationError(errors, operationProblem(404, 'not-found', 'Gone.'));
    expect(missing).toMatchObject({ code: 'NOT_FOUND' });
    expect((missing as ORPCError<string, unknown>).data).toBeUndefined();
  });

  it('names each failing property of a rejected frontmatter patch', () => {
    const rejected = new BrainOperationError({
      status: 400,
      type: 'urn:openknowledge:error:invalid-frontmatter-patch',
      title: 'Frontmatter patch rejected: schema validation failed.',
      options: {
        extensions: {
          fieldErrors: { author: "'author' is not a recognized key", title: 'must be text' },
        },
      },
    });
    expect(operationError(errors, rejected)).toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(
        "author: 'author' is not a recognized key; title: must be text",
      ),
    });
  });

  it('tells the caller a write saved before its storage failure must not be repeated', () => {
    const committed = new BrainOperationError({
      status: 500,
      type: 'urn:openknowledge:error:durable-storage-error',
      title: 'The write was saved to durable storage. Do not repeat the write.',
      options: { extensions: { committed: true } },
    });
    const error = operationError(errors, committed) as ORPCError<string, unknown>;
    expect(error).toMatchObject({
      code: 'STORAGE_ERROR',
      message: 'The write was saved to durable storage. Do not repeat the write.',
      data: { committed: true },
    });
    expect(retryAfterOf(error)).toBeNull();
  });

  it('keeps the actionable title of a partly renamed skill and the folders that kept the old name', () => {
    const partial = new BrainOperationError({
      status: 503,
      type: 'urn:openknowledge:error:storage-error',
      title: 'Skill renamed to "b", but links were only partly updated.',
      options: {
        detail: 'cause text',
        extensions: {
          committed: true,
          renamed: [{ fromPath: '.claude/skills/a', toPath: '.claude/skills/b' }],
          stranded: ['.agents/skills/a'],
        },
      },
    });
    expect(operationError(errors, partial)).toMatchObject({
      code: 'STORAGE_ERROR',
      message: 'Skill renamed to "b", but links were only partly updated. cause text',
      data: {
        committed: true,
        renamedPaths: [{ fromPath: '.claude/skills/a', toPath: '.claude/skills/b' }],
        kept: ['.agents/skills/a'],
      },
    });
  });

  it('logs stranded pages when a refusal cause cannot carry them', () => {
    const error = vi.fn();
    const previous = setRuntimeLoggerFactory(() => ({ error, info() {}, warn() {}, debug() {} }));
    onTestFinished(() => setRuntimeLoggerFactory(previous));
    const cause = new Error('Unexpected storage fault');
    const refusal = new StrandedAssetRenameRefusal(
      cause,
      { assetPath: 'img/new.png', strandedDocs: ['notes/a.md', 'notes/b.md'] },
      'img/old.png',
    );

    expect(operationError(errors, refusal, 'request-stranded')).toBe(cause);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      {
        event: 'asset.rename.stranded-unreported',
        requestId: 'request-stranded',
        assetPath: 'img/new.png',
        vacatedPath: 'img/old.png',
        strandedDocs: ['notes/a.md', 'notes/b.md'],
      },
      'Asset rename refusal could not carry the stranded page report; these documents link to the vacated path',
    );
  });

  it('carries the stranded pages on a refusal that arrived after pages were rewritten', () => {
    const denied = new ORPCError('INSUFFICIENT_ROLE', {
      message: 'This action requires can_edit.',
      data: { permission: 'can_edit' },
    });
    const refusal = new StrandedAssetRenameRefusal(
      denied,
      { assetPath: 'img/new.png', strandedDocs: ['notes/a.md'] },
      'img/old.png',
    );
    expect(operationError(errors, refusal)).toMatchObject({
      code: 'INSUFFICIENT_ROLE',
      message: 'This action requires can_edit.',
      data: {
        permission: 'can_edit',
        assetPath: 'img/new.png',
        strandedDocs: ['notes/a.md'],
      },
    });
  });

  it.each([
    [500, 'The file was renamed but the pages linking to it were not updated.'],
    [503, 'The linking pages could not be updated.'],
  ] as const)(
    'reports the pages a failed %s asset move left linking to the old path',
    (status, title) => {
      const failed = new BrainOperationError({
        status,
        type: 'urn:openknowledge:error:storage-error',
        title,
        options: { extensions: { assetPath: 'img/new.png', strandedDocs: ['notes/a.md'] } },
      });
      const error = operationError(errors, failed) as ORPCError<string, unknown>;
      expect(error).toMatchObject({
        code: 'STORAGE_ERROR',
        message: title,
        data: { assetPath: 'img/new.png', strandedDocs: ['notes/a.md'] },
      });
      expect(retryAfterOf(error)).toBeNull();
    },
  );

  it('reports a change that committed before a later step failed', () => {
    const failure = new CommittedChangeError(
      operationProblem(503, 'storage-error', 'Copies could not be recorded.'),
      'copy-placement',
      { renamed: [{ fromPath: '.claude/skills/a', toPath: '.claude/skills/b' }], stranded: [] },
    );
    expect(operationError(errors, failure)).toMatchObject({
      code: 'STORAGE_ERROR',
      data: {
        committed: true,
        renamedPaths: [{ fromPath: '.claude/skills/a', toPath: '.claude/skills/b' }],
      },
    });
  });

  it.each([
    [500, 'storage-error'],
    [403, 'forbidden'],
    [413, 'payload-too-large'],
  ])(
    'reports a stopped skill import whose cause is a %s with its title, which names where each copy is',
    (status, type) => {
      const title =
        'The new .agents/skills/pdf is in place, but the previous copy could not be removed and is left at .agents/skills/ok-replaced-1.';
      const failure = new CommittedChangeError(
        new BrainOperationError({
          status,
          type: `urn:openknowledge:error:${type}`,
          title,
          options: { extensions: { committed: true } },
        }),
        'skill-companions',
        { previousPath: '.agents/skills/ok-replaced-1', path: '.agents/skills/pdf/SKILL.md' },
      );
      expect(operationError(errors, failure)).toMatchObject({
        code: 'STORAGE_ERROR',
        message: title,
        data: { committed: true },
      });
    },
  );

  it('composes a committed change message from its unclassified cause as from a classified one', () => {
    const failure = new CommittedChangeError(
      new BrainOperationError({
        status: 403,
        type: 'urn:openknowledge:error:forbidden',
        title: 'The import stopped.',
        options: { detail: 'The staged copy is left at .agents/skills/ok-import-1.' },
      }),
      'skill-companions',
      { stagingPath: '.agents/skills/ok-import-1' },
    );
    expect(operationError(errors, failure)).toMatchObject({
      code: 'STORAGE_ERROR',
      message: 'The import stopped. The staged copy is left at .agents/skills/ok-import-1.',
    });
  });

  it('answers a committed change on an operation without STORAGE_ERROR as plain unavailability', () => {
    const failure = new CommittedChangeError(
      new Error('copies table locked'),
      'copy-placement',
      {},
    );
    const { STORAGE_ERROR: _storage, ...withoutStorage } = errors;
    const error = operationError(withoutStorage, failure) as ORPCError<string, unknown>;
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(retryAfterOf(error)).toBeNull();
  });

  it('reports a committed change whose later step failed with an unclassified error', () => {
    const failure = new CommittedChangeError(new Error('copies table locked'), 'copy-placement', {
      renamed: [{ fromPath: '.claude/skills/a', toPath: '.claude/skills/b' }],
      stranded: ['.cursor/skills/a'],
    });
    expect(operationError(errors, failure)).toMatchObject({
      code: 'STORAGE_ERROR',
      message: 'A later step failed after the change committed.',
      data: {
        committed: true,
        renamedPaths: [{ fromPath: '.claude/skills/a', toPath: '.claude/skills/b' }],
        kept: ['.cursor/skills/a'],
      },
    });
  });

  it('reports the folders a committed skill delete kept, as the delete reports them', () => {
    const failure = new CommittedChangeError(new Error('copies table locked'), 'copy-placement', {
      deleted: ['.claude/skills/writer'],
      kept: ['.cursor/skills/writer'],
    });
    expect(operationError(errors, failure)).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: true, kept: ['.cursor/skills/writer'] },
    });
  });

  it('drops progress fields that do not match the published refusal shape', () => {
    const failed = new BrainOperationError({
      status: 503,
      type: 'urn:openknowledge:error:storage-error',
      title: 'Storage failed.',
      options: {
        extensions: {
          committed: true,
          renamed: [{}],
          strandedDocs: [1],
        },
      },
    });
    const mapped = operationError(errors, failed) as ORPCError<string, Record<string, unknown>>;
    expect(mapped.code).toBe('STORAGE_ERROR');
    expect(mapped.data).toEqual({ committed: true });
  });

  it('answers an invalid input with the failing paths', () => {
    const parsed = z.object({ name: z.string() }).safeParse({ name: 1 });
    const error = operationError(errors, parsed.error) as ORPCError<string, unknown>;
    expect(error).toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('name') });
    expect(error.data).toBeUndefined();
  });

  it.each([
    ['a nested project', new NestedBrainScopeError('/content/nested')],
    ['a path outside the content scope', new ContentScopeAdmissionError()],
  ])('answers %s with OUTSIDE_BRAIN, else 403, else the scope refusal', (_where, fault) => {
    const outside = { ...errors, OUTSIDE_BRAIN: factory('OUTSIDE_BRAIN') };
    expect(operationError(outside, fault)).toMatchObject({
      code: 'OUTSIDE_BRAIN',
      message: fault.message,
    });
    const mapped = operationError(errors, fault) as ORPCError<string, unknown>;
    expect(mapped).toBeInstanceOf(ORPCError);
    expect(mapped).toMatchObject({ code: 'FORBIDDEN', message: fault.message });
    expect(mapped.data).toBeUndefined();
    expect(operationError(withoutForbidden, fault)).toBe(fault);
  });

  it('leaves an unclassified failure to the handler as itself', () => {
    const unexpected = new Error('boom');
    expect(operationError(errors, unexpected)).toBe(unexpected);
  });
});

describe('operationError for a size refusal on an operation that does not declare PAYLOAD_TOO_LARGE', () => {
  it('answers the defined 400 refusal the operation declares, without reason or type', () => {
    const undeclared = createORPCErrorConstructorMap({ BAD_REQUEST: {}, NOT_FOUND: {} });
    const error = operationError(
      undeclared,
      payloadTooLarge('The page would grow past its size limit.', { bytes: 9, maxBytes: 8 }),
    );
    expect(error).toMatchObject({ code: 'BAD_REQUEST', defined: true });
    expect((error as ORPCError<string, unknown>).data).toBeUndefined();
  });
});

describe('operationError for a size refusal on skill writes and asset moves', () => {
  const declared = (procedure: { readonly '~orpc': { readonly errorMap: ErrorMap } }) =>
    createORPCErrorConstructorMap(procedure['~orpc'].errorMap);

  it.each([
    ['brains_skills_update', publicApiContract.brains.skills.update],
    ['brains_skills_patch', publicApiContract.brains.skills.patch],
  ])(
    '%s answers 413 with the measured bytes and frees its key for a smaller retry',
    (_, procedure) => {
      const error = operationError(
        declared(procedure),
        new AgentWriteRefusedError('document-too-large', 'Too large.', { bytes: 9, limit: 8 }),
      );
      expect(error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', defined: true });
      expect((error as ORPCError<string, object>).data).toEqual({
        committed: false,
        bytes: 9,
        maxBytes: 8,
      });
      expect(changedNothing(error)).toBe(true);
    },
  );

  it('brains_assets_move answers 413 with the asset path and rewritten pages and keeps its key', () => {
    const procedure = publicApiContract.brains.assets.move;
    const refused = new BrainOperationError({
      status: 413,
      type: 'urn:openknowledge:error:payload-too-large',
      title:
        'Document is over the maximum size; the write was refused and the document is unchanged.',
      options: {
        extensions: {
          bytes: 9,
          maxBytes: 8,
          assetPath: 'images/a.png',
          strandedDocs: ['notes/p1.md'],
        },
      },
    });
    const error = operationError(declared(procedure), refused);
    expect(error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', defined: true });
    const { data } = error as ORPCError<string, object>;
    expect(data).toEqual({
      bytes: 9,
      maxBytes: 8,
      assetPath: 'images/a.png',
      strandedDocs: ['notes/p1.md'],
    });
    expect(procedure['~orpc'].errorMap.PAYLOAD_TOO_LARGE?.data?.parse(data)).toEqual(data);
    expect(changedNothing(error)).toBe(false);
  });
});

describe('operationError for history refusals', () => {
  const historyErrors = {
    ...errors,
    VERSION_UNREADABLE: factory('VERSION_UNREADABLE'),
    HISTORY_UNAVAILABLE: factory('HISTORY_UNAVAILABLE'),
  };

  it.each([
    [
      { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
      'HISTORY_UNAVAILABLE',
      '2',
    ],
    [{ ok: false, reason: 'version-unreadable', cause: 'gap' }, 'VERSION_UNREADABLE', undefined],
  ] as const)(
    'answers a history read refused with %j as declared %s',
    (refusal, code, retryAfter) => {
      const refused = new BrainOperationError(historyRefusalProblem(refusal));
      const error = operationError(historyErrors, refused) as ORPCError<string, unknown>;
      expect(error).toMatchObject({ code });
      expect(error.data ?? {}).not.toHaveProperty('type');
      expect(retryAfterOf(error)).toBe(retryAfter);
    },
  );

  it('says why a history read of a quarantined page was refused', () => {
    const refused = new BrainOperationError(
      historyRefusalProblem({ ok: false, reason: 'version-unreadable', cause: 'quarantined' }),
    );
    const mapped = operationError(historyErrors, refused) as ORPCError<string, unknown>;
    expect(mapped.code).toBe('VERSION_UNREADABLE');
    expect(mapped.message).toContain(QUARANTINED_PAGE_DETAIL);
  });

  it('answers plain unavailability on an operation that declares no history refusal', () => {
    const refused = new BrainOperationError(
      historyRefusalProblem({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' }),
    );
    const error = operationError(errors, refused) as ORPCError<string, unknown>;
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(retryAfterOf(error)).toBe('2');
  });
});

describe('operationError for a document that is closing', () => {
  it('answers a document-closing refusal as a busy brain without its internal reason', () => {
    const error = operationError(errors, new DocumentClosingError('notes/a.md'));
    expect(error).toBeInstanceOf(ORPCError);
    expect(error).toMatchObject({ code: 'BRAIN_BUSY' });
    expect(retryAfterOf(error)).toBe('1');
    expect(JSON.stringify((error as ORPCError<string, unknown>).data ?? {})).not.toContain(
      'document-closing',
    );
  });

  it.each([
    ['staged', true],
    ['unstaged', false],
  ])(
    'answers a restore whose %s append met a closing document as the same busy brain',
    (_label, staged) => {
      const refused = new BrainOperationError(
        agentAppendFailure(new DocumentClosingError('notes/a.md'), staged),
      );
      const error = operationError(errors, refused);
      expect(error).toBeInstanceOf(ORPCError);
      expect(error).toMatchObject({ code: 'BRAIN_BUSY' });
      expect(retryAfterOf(error)).toBe('1');
    },
  );

  it('keeps a failed staged append a storage error that committed nothing and leaves an unstaged one to its handler', () => {
    const staged = new BrainOperationError(agentAppendFailure(new Error('storage failed'), true));
    expect(operationError(errors, staged)).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: false },
    });
    const unstaged = new BrainOperationError(agentAppendFailure(new Error('storage failed')));
    expect(operationError(errors, unstaged)).toBe(unstaged);
  });
});

describe('operation refusal pacing over HTTP', () => {
  const principal = async () => ({
    outcome: 'resolved' as const,
    context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'person' } },
    principal: { id: 'person', source: 'test' },
  });

  const NOTE_ID = parseDocId(randomUUID());

  function deletePath(options: Omit<BrainFileActionsPublicApiOptions, 'projectId' | 'authorize'>) {
    return createBrainFileActionsPublicApi({
      projectId: 'local',
      authorize: principal,
      documentItem: async (path) =>
        path === 'notes/a.md'
          ? ({ kind: 'document', id: NOTE_ID, path: 'notes/a.md' } as never)
          : undefined,
      ...options,
    })(
      new Request(`https://project.example/v1/brains/local/documents/${NOTE_ID}`, {
        method: 'DELETE',
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
  }

  const failingWith = (cause: unknown) => {
    const deleteDocuments = vi.fn(async () => {
      throw cause;
    });
    return {
      application: {
        deleteDocuments,
        docRegistry: {
          folderGraph: () => [],
          pathForId: (id: string) => (id === NOTE_ID ? 'notes/a.md' : undefined),
        },
        signal: () => {},
      } as never,
      deleteDocuments,
    };
  };

  it.each([
    ['a busy project', new BrainBusyError('queue-timeout', 5), 429, 'BRAIN_BUSY', '5'],
    [
      'a document that is being renamed',
      new DocumentClosingError('notes/a.md'),
      429,
      'BRAIN_BUSY',
      '1',
    ],
    [
      'a full agent session table',
      new AgentSessionCapacityError(4),
      503,
      'TOO_MANY_AGENT_SESSIONS',
      '10',
    ],
    [
      'a rename waiting on pages still being indexed',
      new LinkCandidatesOverCapError('unindexed-pages', 5_000),
      503,
      'LINKS_NOT_READY',
      '60',
    ],
    [
      'a storage failure that names no delay',
      operationProblem(503, 'storage-error', 'Storage failed.'),
      503,
      'STORAGE_ERROR',
      '2',
    ],
    [
      'an asset move that rewrote linking pages before storage failed',
      new StrandedAssetRenameRefusal(
        operationProblem(503, 'storage-error', 'Storage failed.'),
        { assetPath: 'img/new.png', strandedDocs: ['notes/a.md'] },
        'img/old.png',
      ),
      503,
      'STORAGE_ERROR',
      null,
    ],
  ])(
    'answers %s with its cause and the Retry-After its refusal computed',
    async (_name, cause, status, code, retryAfter) => {
      const fixture = failingWith(cause);
      const response = await deletePath({ application: fixture.application });
      expect(fixture.deleteDocuments).toHaveBeenCalledOnce();
      expect(response.status).toBe(status);
      expect(response.headers.get('retry-after')).toBe(retryAfter);
      const body = await response.json();
      expect(body).toMatchObject({ code });
      expect(body.data ?? {}).not.toHaveProperty('reason');
    },
  );

  it('answers a write a local server does not serve as NOT_IMPLEMENTED, without Retry-After', async () => {
    const response = await createBrainFileActionsPublicApi({
      projectId: 'local',
      authorize: principal,
    })(
      new Request('https://project.example/v1/brains/local/folders', {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'notes' }),
      }),
    );
    expect(response.status).toBe(501);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });
});

describe('pageWrite', () => {
  const application = {} as never;
  const actor = { actor: { kind: 'principal', id: 'user-1' } } as never;
  const request = (headers: Record<string, string> = {}) =>
    new Request('https://cloud.test/v1/brains/p/documents/doc-1/move', {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', ...headers },
    });

  it('credits the agent that sent the call, on behalf of the signed-in person', () => {
    const write = pageWrite(application, {
      request: request({
        'openknowledge-session-name': 'claude-code',
        'openknowledge-session-id': 'session-7',
      }),
      actor,
    });
    expect(write.attribution).toMatchObject({
      actor: 'agent-claude-code',
      onBehalfOf: 'user-1',
      session: 'api-session-7',
    });
  });

  it('credits the signed-in person when no agent is named', () => {
    const write = pageWrite(application, { request: request(), actor });
    expect(write.attribution.actor).toBe('user-1');
    expect(write.attribution.onBehalfOf).toBeUndefined();
    expect(write.writerKey).toBe('agent-user-1');
  });

  it('keeps same-named agents of two people on separate writers', () => {
    const named = request({ 'openknowledge-session-name': 'w'.repeat(64) });
    const first = pageWrite(application, { request: named, actor });
    const second = pageWrite(application, {
      request: named,
      actor: { actor: { kind: 'principal', id: 'user-2' } } as never,
    });
    expect(first.writerKey).not.toBe(second.writerKey);
    for (const { writerKey } of [first, second]) expect(validateAgentId(writerKey)).toBe(writerKey);
  });

  it('keeps a display label out of the machine writer key', () => {
    const write = pageWrite(application, {
      request: request(),
      actor,
      agent: {
        actor: 'agent-Release ✨ Bot',
        session: 'api-caller-safe-session',
        connectionId: 'api-caller-safe-session',
      },
    });
    expect(write.attribution.actor).toBe('agent-Release ✨ Bot');
    expect(write.writerKey).toMatch(/^agent-api-caller-safe-session-/);
    expect(write.writerKey).not.toContain('Release');
    expect(validateAgentId(write.writerKey)).toBe(write.writerKey);
  });

  it('uses normalized public identity facts when no Cloud run binding is available', () => {
    const write = pageWrite(application, {
      request: request({
        'openknowledge-session-name': 'Rélease Bot',
        'openknowledge-session-id': 'session-7',
      }),
      actor,
      agentIdentity: {
        kind: 'identified',
        connectionId: 'session-7',
        agentName: 'Rélease Bot',
      },
    });
    expect(write.attribution).toMatchObject({
      actor: 'agent-Rélease Bot',
      session: 'api-session-7',
      onBehalfOf: 'user-1',
    });
    expect(write.writerKey).toMatch(/^agent-api-session-7-/);
    expect(validateAgentId(write.writerKey)).toBe(write.writerKey);
  });
});
