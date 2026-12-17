import {
  listPublicApiProcedures,
  publicApiContract,
  publicApiErrorType,
} from '@inkeep/openknowledge-core/public-api';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import { createORPCErrorConstructorMap, type ErrorMap } from '@orpc/contract';
import { os as bareOs, implement, ORPCError } from '@orpc/server';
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
import { assetMissing } from '../brain-pages/problems.ts';
import { agentAppendFailure, historyRefusalProblem } from '../brain-responses.ts';
import { BrainBusyError } from '../brain-work-budget.ts';
import { SYMLINK_ESCAPE_REFUSAL } from '../content-scope-refusal.ts';
import { FolderSyncPausedError } from '../folder-sync-pause.ts';
import { SymlinkEscapeError, SymlinkLoopError } from '../fs-safety.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { ContentScopeAdmissionError } from '../server-content-policy.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import { AgentWriteRefusedError, QUARANTINED_PAGE_DETAIL } from '../storage/providers.ts';
import { brainOwnership } from './brain-ownership.ts';
import { changedNothing } from './document-edits.ts';
import { createBrainDocumentsPublicApi } from './documents.ts';
import {
  type BrainFileActionsPublicApiOptions,
  createBrainFileActionsPublicApi,
} from './file-actions.ts';
import { answeringCreatedOrExisting, createPublicApiPolicyHandler } from './handler.ts';
import { operationError, pageWrite } from './operations.ts';
import { acceptUndeclaredAnswers } from './undeclared-answers.test-helper.ts';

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
    'RESERVED_DOCUMENT_NAME',
    'FRONTMATTER_MALFORMED',
    'RENAME_TOO_MANY_DOCUMENTS',
    'LINKS_NOT_READY',
    'URL_NOT_ALLOWED',
    'DOCUMENT_ALREADY_EXISTS',
    'NAME_COLLISION',
    'DOCUMENT_HAS_NO_HISTORY',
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
    [400, 'reserved-document-name', 'RESERVED_DOCUMENT_NAME'],
    [409, 'document-already-exists', 'DOCUMENT_ALREADY_EXISTS'],
    [409, 'name-collision', 'NAME_COLLISION'],
    [413, 'payload-too-large', 'PAYLOAD_TOO_LARGE'],
    [400, 'frontmatter-malformed', 'FRONTMATTER_MALFORMED'],
    [400, 'url-not-allowed', 'URL_NOT_ALLOWED'],
    [409, 'document-has-no-history', 'DOCUMENT_HAS_NO_HISTORY'],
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

  it.each([
    [400, 'invalid-frontmatter-patch', 'BAD_REQUEST'],
    [400, 'symlink-loop', 'BAD_REQUEST'],
    [413, 'exec-budget-exceeded', 'PAYLOAD_TOO_LARGE'],
    [503, 'document-not-available', 'SERVICE_UNAVAILABLE'],
  ] as const)(
    'carries the name of a %s %s refusal answered as %s in data.type',
    (status, type, code) => {
      const error = operationError(errors, operationProblem(status, type, 'Refused.'));
      expect(error).toMatchObject({ code, data: { type: `urn:openknowledge:error:${type}` } });
    },
  );

  it('falls back to the HTTP kind of a refusal whose cause the operation does not declare', () => {
    const undeclared = { BAD_REQUEST: factory('BAD_REQUEST'), NOT_FOUND: factory('NOT_FOUND') };
    expect(
      operationError(undeclared, operationProblem(400, 'reserved-document-name', 'Refused.')),
    ).toMatchObject({ code: 'BAD_REQUEST', message: 'Refused.' });
    const conflict = operationProblem(409, 'document-already-exists', 'Refused.');
    expect(operationError(undeclared, conflict)).toBe(conflict);
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'RESERVED_DOCUMENT_NAME', answered: 'BAD_REQUEST' },
      { sent: 'DOCUMENT_ALREADY_EXISTS', answered: undefined },
    ]);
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
        operationError(errors, operationProblem(404, 'document-not-found', 'Gone.')) as ORPCError<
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
      data: { type: 'urn:openknowledge:error:invalid-frontmatter-patch' },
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
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'STORAGE_ERROR', answered: 'SERVICE_UNAVAILABLE' },
    ]);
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
    expect(mapped).toMatchObject({
      code: 'FORBIDDEN',
      message: fault.message,
      data: { type: 'urn:openknowledge:error:outside-brain' },
    });
    expect(operationError(withoutForbidden, fault)).toBe(fault);
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'OUTSIDE_BRAIN', answered: 'FORBIDDEN' },
      { sent: 'OUTSIDE_BRAIN', answered: undefined },
    ]);
  });

  it('leaves an unclassified failure to the handler as itself', () => {
    const unexpected = new Error('boom');
    expect(operationError(errors, unexpected)).toBe(unexpected);
  });
});

describe('operationError for a size refusal on an operation that does not declare PAYLOAD_TOO_LARGE', () => {
  it('answers the defined 400 refusal the operation declares while keeping payload-too-large as data.type', () => {
    const undeclared = createORPCErrorConstructorMap({ BAD_REQUEST: {}, NOT_FOUND: {} });
    const error = operationError(
      undeclared,
      payloadTooLarge('The page would grow past its size limit.', { bytes: 9, maxBytes: 8 }),
    );
    expect(error).toMatchObject({
      code: 'BAD_REQUEST',
      defined: true,
      data: { type: 'urn:openknowledge:error:payload-too-large' },
    });
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'PAYLOAD_TOO_LARGE', answered: 'BAD_REQUEST' },
    ]);
  });
});

describe('operationError for a size refusal on skill writes and asset moves', () => {
  const declared = (procedure: { readonly '~orpc': { readonly errorMap: ErrorMap } }) =>
    createORPCErrorConstructorMap(procedure['~orpc'].errorMap);

  it.each([
    ['brains_skills_replace', publicApiContract.brains.skills.replace],
    ['brains_skills_update', publicApiContract.brains.skills.update],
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

  it('answers unavailability on an operation that declares no history refusal while keeping history-unavailable as data.type', () => {
    const refused = new BrainOperationError(
      historyRefusalProblem({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' }),
    );
    const error = operationError(errors, refused) as ORPCError<string, unknown>;
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      data: { type: 'urn:openknowledge:error:history-unavailable' },
    });
    expect(retryAfterOf(error)).toBe('2');
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'HISTORY_UNAVAILABLE', answered: 'SERVICE_UNAVAILABLE' },
    ]);
  });
});

describe('operationError fallback problem types', () => {
  it.each([
    [400, 'invalid-frontmatter-patch', 'BAD_REQUEST', []],
    [400, 'ignored-path', 'BAD_REQUEST', []],
    [413, 'document-too-large', 'PAYLOAD_TOO_LARGE', []],
    [413, 'too-many-files', 'PAYLOAD_TOO_LARGE', []],
    [404, 'target-not-found', 'NOT_FOUND', [{ sent: 'TARGET_NOT_FOUND', answered: 'NOT_FOUND' }]],
    [503, 'read-failed', 'SERVICE_UNAVAILABLE', []],
    [503, 'document-not-available', 'SERVICE_UNAVAILABLE', []],
  ] as const)(
    'preserves %s %s on %s instead of dropping it to the generic HTTP-kind name',
    (status, name, code, swaps) => {
      const error = operationError(errors, operationProblem(status, name, 'Refused.')) as ORPCError<
        string,
        Record<string, unknown> | undefined
      >;
      expect(error).toBeInstanceOf(ORPCError);
      expect(error.code).toBe(code);
      const wireType = publicApiErrorType(error.code, error.data);
      expect(wireType).toBe(problemType(name));
      expect(wireType).not.toBe(publicApiErrorType(code, undefined));
      expect(error.data?.type).toBe(problemType(name));
      expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual(
        swaps,
      );
    },
  );

  it('preserves a specific problem type when a cause falls back to an HTTP kind an operation declares', () => {
    const minimal = {
      BAD_REQUEST: factory('BAD_REQUEST'),
      NOT_FOUND: factory('NOT_FOUND'),
      SERVICE_UNAVAILABLE: factory('SERVICE_UNAVAILABLE'),
    };
    const reserved = operationError(
      minimal,
      operationProblem(400, 'reserved-document-name', 'Reserved.'),
    ) as ORPCError<string, unknown>;
    expect(reserved).toMatchObject({
      code: 'BAD_REQUEST',
      data: { type: 'urn:openknowledge:error:reserved-document-name' },
    });
    const committed = operationError(
      minimal,
      new CommittedChangeError(
        operationProblem(503, 'storage-error', 'Copies could not be recorded.'),
        'copy-placement',
        {},
      ),
    ) as ORPCError<string, unknown>;
    expect(committed).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      data: { type: 'urn:openknowledge:error:storage-error' },
    });
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'RESERVED_DOCUMENT_NAME', answered: 'BAD_REQUEST' },
      { sent: 'STORAGE_ERROR', answered: 'SERVICE_UNAVAILABLE' },
    ]);
  });

  it('names missing document, version and asset resources without letting document-not-found overwrite asset-not-found', () => {
    const version = operationError(
      errors,
      operationProblem(404, 'version-not-found', 'Gone.'),
    ) as ORPCError<string, unknown>;
    expect(version.data).toEqual({ resource: 'version' });
    expect(publicApiErrorType(version.code, version.data)).toBe(problemType('version-not-found'));

    const asset = operationError(
      errors,
      operationProblem(404, 'asset-not-found', 'Gone.'),
    ) as ORPCError<string, unknown>;
    expect(asset.data).toEqual({ resource: 'asset' });
    expect(publicApiErrorType(asset.code, asset.data)).toBe(problemType('asset-not-found'));

    const missingAsset = operationError(errors, assetMissing()) as ORPCError<string, unknown>;
    expect(missingAsset.data).toEqual({ resource: 'asset' });
    expect(publicApiErrorType(missingAsset.code, missingAsset.data)).toBe(
      problemType('asset-not-found'),
    );
  });

  it.each([
    [
      'BAD_REQUEST',
      400,
      operationProblem(400, 'invalid-frontmatter-patch', 'Bad patch.'),
      'urn:openknowledge:error:invalid-frontmatter-patch',
      [],
    ],
    [
      'PAYLOAD_TOO_LARGE',
      413,
      operationProblem(413, 'document-too-large', 'Document too large.'),
      'urn:openknowledge:error:document-too-large',
      [],
    ],
    [
      'NOT_FOUND',
      404,
      operationProblem(404, 'target-not-found', 'Target missing.'),
      'urn:openknowledge:error:target-not-found',
      [{ sent: 'TARGET_NOT_FOUND', answered: 'NOT_FOUND' }],
    ],
    [
      'SERVICE_UNAVAILABLE',
      503,
      operationProblem(503, 'read-failed', 'File unreadable.'),
      'urn:openknowledge:error:read-failed',
      [],
    ],
  ] as const)(
    'emits %s over HTTP with its specific data.type through withProblemType',
    async (code, status, cause, expectedType, swaps) => {
      const brainId = 'brn_01jcx3r7m8e9fq2v5w6yz0brn1';
      const auth = bareOs.$context<{ request: Request }>().middleware(({ next }) => next());
      const router = implement({
        brains: { skills: { replace: publicApiContract.brains.skills.replace } },
      }).$context<{ request: Request }>();
      const handler = createPublicApiPolicyHandler(
        router.router({
          brains: {
            skills: {
              replace: router
                .use(auth)
                .use(brainOwnership({ projectId: brainId }, { resource: 'brain' }))
                .brains.skills.replace.handler(
                  answeringCreatedOrExisting(async ({ errors }) => {
                    throw operationError(errors, cause);
                  }),
                ),
            },
          },
        }),
        { authorization: auth },
      );
      const request = new Request(`http://127.0.0.1/v1/brains/${brainId}/skills/a`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'openknowledge-connection-type': 'cli',
        },
        body: JSON.stringify({
          frontmatter: { name: 'a', description: 'Skill a.' },
          body: '# A\n',
        }),
      });
      const response = await handler.handle(request, { request });
      expect(response?.status).toBe(status);
      const body = (await response?.json()) as { code: string; data?: { type?: string } };
      expect(body.code).toBe(code);
      expect(body.data?.type).toBe(expectedType);
      expect(body.data?.type).not.toBe(publicApiErrorType(code, undefined));
      expect(acceptUndeclaredAnswers()).toEqual(
        swaps.map((swap) => ({ ...swap, operationId: 'brains_skills_replace' })),
      );
    },
  );

  it('emits FORBIDDEN over HTTP with outside-brain when OUTSIDE_BRAIN is not declared', async () => {
    const auth = bareOs.$context<{ request: Request }>().middleware(({ next }) => next());
    const os = implement(publicApiContract.workspaces.companyDomains.approve);
    const handler = createPublicApiPolicyHandler(
      {
        approve: os.use(auth).handler(
          answeringCreatedOrExisting(async ({ errors }) => {
            throw operationError(errors, new NestedBrainScopeError('/content/nested'));
          }),
        ),
      },
      { authorization: auth },
    );
    const request = new Request('http://127.0.0.1/v1/workspaces/acme/company-domains/example.com', {
      method: 'PUT',
    });
    const response = await handler.handle(request, { request });
    expect(response?.status).toBe(403);
    const body = (await response?.json()) as { code: string; data?: { type?: string } };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.data?.type).toBe('urn:openknowledge:error:outside-brain');
    expect(acceptUndeclaredAnswers().map(({ sent, answered }) => ({ sent, answered }))).toEqual([
      { sent: 'OUTSIDE_BRAIN', answered: 'FORBIDDEN' },
    ]);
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
  it('answers path-escape and symlink escapes as PATH_ESCAPE, and a refused link or a link loop as BAD_REQUEST, on every write that declares PATH_ESCAPE', () => {
    const pathEscapeOps = [
      'brains_documents_create',
      'brains_files_import',
      'brains_documents_content_write',
      'brains_documents_content_findReplace',
      'brains_documents_content_frontmatter_patch',
      'brains_documents_move',
      'brains_folders_move',
      'brains_assets_move',
      'brains_documents_duplicate',
      'brains_folders_duplicate',
      'brains_documents_delete',
      'brains_folders_delete',
      'brains_assets_delete',
      'brains_folders_create',
      'brains_trash_restore',
    ];
    const byId = new Map(
      listPublicApiProcedures(publicApiContract).map((entry) => [entry.route.operationId, entry]),
    );
    for (const operationId of pathEscapeOps) {
      const entry = byId.get(operationId);
      if (entry === undefined) throw new Error(`missing operation ${operationId}`);
      const declared = createORPCErrorConstructorMap(entry.procedure['~orpc'].errorMap as ErrorMap);
      const escapes = operationError(declared, operationProblem(400, 'path-escape', 'Escapes.'));
      expect(escapes, `${operationId} path-escape`).toBeInstanceOf(ORPCError);
      expect(escapes, `${operationId} path-escape`).toMatchObject({
        code: 'PATH_ESCAPE',
        defined: true,
        message: 'Escapes.',
      });
      const link = operationError(declared, operationProblem(400, 'symlink-refused', 'A link.'));
      expect(link, `${operationId} symlink-refused`).toBeInstanceOf(ORPCError);
      expect(link, `${operationId} symlink-refused`).toMatchObject({
        code: 'BAD_REQUEST',
        defined: true,
        message: 'A link.',
        data: { type: 'urn:openknowledge:error:symlink-refused' },
      });
      const loop = operationError(declared, new SymlinkLoopError());
      expect(loop, `${operationId} SymlinkLoopError`).toBeInstanceOf(ORPCError);
      expect(loop, `${operationId} SymlinkLoopError`).toMatchObject({
        code: 'BAD_REQUEST',
        defined: true,
        message: SYMLINK_ESCAPE_REFUSAL,
        data: { type: 'urn:openknowledge:error:symlink-loop' },
      });
      const escaped = operationError(
        declared,
        new SymlinkEscapeError('/content/link -> /etc/passwd'),
      );
      expect(escaped, `${operationId} SymlinkEscapeError`).toBeInstanceOf(ORPCError);
      expect(escaped, `${operationId} SymlinkEscapeError`).toMatchObject({
        code: 'PATH_ESCAPE',
        defined: true,
        message: SYMLINK_ESCAPE_REFUSAL,
      });
    }
  });
});

describe('operation refusal pacing over HTTP', () => {
  const principal = async () => ({
    outcome: 'resolved' as const,
    context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'person' } },
    principal: { id: 'person', source: 'test' },
  });

  const ASSET_ID = 'ast_01m7p56r9wf3jtg6dpvx1etd73';

  function moveAsset(options: Omit<BrainFileActionsPublicApiOptions, 'projectId' | 'authorize'>) {
    return createBrainFileActionsPublicApi({
      projectId: 'local',
      authorize: principal,
      files: {
        namespace: {
          fileById: (kind: string, id: string) =>
            kind === 'asset' && id === ASSET_ID
              ? { kind: 'asset', id: ASSET_ID, path: 'img/old.png' }
              : undefined,
        } as never,
        items: {} as never,
      },
      ...options,
    })(
      new Request(`https://project.example/v1/brains/local/assets/${ASSET_ID}/move`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'img/new.png' }),
      }),
    );
  }

  const failingWith = (cause: unknown) => {
    const withSessions = vi.fn(async () => {
      throw cause;
    });
    return {
      application: {
        sessionManager: { withSessions },
        docRegistry: {
          folderGraph: () => [{ path: 'img', folders: [], files: [], assets: ['old.png'] }],
          idForPath: () => undefined,
          renameAssetRecord: vi.fn(),
        },
        signal: () => {},
      } as never,
      withSessions,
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
      const response = await moveAsset({ application: fixture.application });
      expect(fixture.withSessions).toHaveBeenCalledOnce();
      expect(response.status).toBe(status);
      expect(response.headers.get('retry-after')).toBe(retryAfter);
      const body = await response.json();
      expect(body).toMatchObject({ code });
      expect(body.data ?? {}).not.toHaveProperty('reason');
    },
  );

  it('answers a write a local server does not serve as NOT_IMPLEMENTED, without Retry-After', async () => {
    const response = await createBrainDocumentsPublicApi({
      projectId: 'local',
      authorize: principal,
      documents: {} as never,
      registry: {} as never,
    })(
      new Request('https://project.example/v1/brains/local/files/import', {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'notes.md', base64: Buffer.from('# hi').toString('base64') }),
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
