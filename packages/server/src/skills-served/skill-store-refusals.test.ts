import {
  CAUSES,
  isCauseCode,
  publicApiContract,
  publicApiErrorType,
} from '@inkeep/openknowledge-core/public-api';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import { createORPCErrorConstructorMap } from '@orpc/contract';
import { os as bareOs, implement, ORPCError } from '@orpc/server';
import { describe, expect, it } from 'vitest';
import { refusalOf } from '../bash/refusals.ts';
import { EXEC_REFUSAL_CODES } from '../mcp/brain/definitions/exec-refusals.ts';
import { brainOwnership } from '../public-api/brain-ownership.ts';
import { answeringCreatedOrExisting, createPublicApiPolicyHandler } from '../public-api/handler.ts';
import { operationError } from '../public-api/operations.ts';
import {
  SKILL_OPERATION_LINK_REFUSALS,
  SKILL_OPERATION_STORE_REFUSALS,
  skillLinkRefusal,
  skillStoreRefusal,
} from './skill-store-refusals.ts';

const EXPECTED_ANSWERS = {
  'outside-brain': ['PATH_ESCAPE', 400],
  'reserved-path': ['RESERVED_DOCUMENT_NAME', 400],
  'secret-path': ['RESERVED_DOCUMENT_NAME', 400],
  'ignored-path': ['BAD_REQUEST', 400],
  'invalid-name': ['BAD_REQUEST', 400],
  'binary-unsupported': ['BAD_REQUEST', 400],
  'invalid-markdown-content': ['BAD_REQUEST', 400],
  'symlink-unsupported': ['BAD_REQUEST', 400],
  'symlink-loop': ['BAD_REQUEST', 400],
  'symlink-kind-mismatch': ['BAD_REQUEST', 400],
  'document-too-large': ['PAYLOAD_TOO_LARGE', 413],
  'staged-too-large': ['PAYLOAD_TOO_LARGE', 413],
  'too-many-files': ['PAYLOAD_TOO_LARGE', 413],
  'name-collision': ['DOCUMENT_ALREADY_EXISTS', 409],
  'same-file': ['BAD_REQUEST', 400],
  'read-failed': ['SERVICE_UNAVAILABLE', 503],
  'base-unavailable': ['HISTORY_UNAVAILABLE', 503],
  'base-unreadable': ['VERSION_UNREADABLE', 410],
  'output-too-large': ['PAYLOAD_TOO_LARGE', 413],
  'exec-budget-exceeded': ['PAYLOAD_TOO_LARGE', 413],
  'asset-rename-too-many-references': ['RENAME_TOO_MANY_DOCUMENTS', 409],
  'document-in-conflict': ['DOCUMENT_IN_CONFLICT', 409],
  'links-not-ready': ['LINKS_NOT_READY', 503],
  'asset-uploading': ['ASSET_UPLOADING', 409],
  'case-clash': ['NAME_COLLISION', 409],
  'page-extension': ['BAD_REQUEST', 400],
  'brain-changed': ['CONCURRENT_OVERWRITE_REFUSED', 409],
  'document-busy': ['CONCURRENT_OPERATION', 409],
  'cwd-not-found': ['BAD_REQUEST', 400],
  'overwrite-unread': ['CONCURRENT_OVERWRITE_REFUSED', 409],
  'storage-quota-exceeded': ['STORAGE_QUOTA_EXCEEDED', 507],
} as const;

function skillErrors(operation: keyof typeof publicApiContract.brains.skills) {
  const procedure = publicApiContract.brains.skills[operation];
  if (!('~orpc' in procedure)) throw new Error(`${operation} is not a procedure`);
  return createORPCErrorConstructorMap(procedure['~orpc'].errorMap);
}

function answered(error: unknown): ORPCError<string, unknown> {
  if (!(error instanceof ORPCError)) throw new Error(`not answered as a declared error: ${error}`);
  return error;
}

describe('skill store refusals', () => {
  it('names every exec refusal reason with the error for its cause and keeps the specific data.type on HTTP-kind fallbacks', () => {
    expect(new Set(Object.keys(EXPECTED_ANSWERS))).toEqual(
      new Set(EXEC_REFUSAL_CODES.map(({ code }) => code)),
    );
    const everyError = createORPCErrorConstructorMap({
      BAD_REQUEST: {},
      PAYLOAD_TOO_LARGE: {},
      SERVICE_UNAVAILABLE: {},
      ...CAUSES,
    });
    for (const { code: reason } of EXEC_REFUSAL_CODES) {
      const [code, status] = EXPECTED_ANSWERS[reason];
      const refusal = skillStoreRefusal(refusalOf(reason, 'write', '.agents/skills/a/SKILL.md'));
      expect(refusal.problem.status, reason).toBe(status);
      const error = answered(operationError(everyError, refusal));
      expect(error.code, reason).toBe(code);
      if (isCauseCode(code)) {
        expect(error.data ?? {}, reason).not.toHaveProperty('type');
      } else {
        const wireType = publicApiErrorType(error.code, error.data);
        expect(wireType, reason).toBe(problemType(reason));
        expect(wireType, reason).not.toBe(publicApiErrorType(code, undefined));
      }
    }
  });

  it.each(Object.entries(SKILL_OPERATION_STORE_REFUSALS))(
    '%s answers every refusal its skill commands can hit with the error for its cause',
    (operation, reasons) => {
      const errors = skillErrors(operation as keyof typeof SKILL_OPERATION_STORE_REFUSALS);
      for (const reason of reasons) {
        const refusal = skillStoreRefusal(refusalOf(reason, 'write', '.agents/skills/a/SKILL.md'));
        expect(answered(operationError(errors, refusal)).code, reason).toBe(
          EXPECTED_ANSWERS[reason][0],
        );
      }
    },
  );

  it('carries the clashing name and the quota figures a refusal reports', () => {
    const errors = skillErrors('replace');
    const clash = skillStoreRefusal({
      ...refusalOf('case-clash', 'write', '.agents/skills/a/notes.md'),
      detail: '.agents/skills/a/Notes.md',
    });
    expect(answered(operationError(errors, clash)).data).toEqual({
      clashesWith: '.agents/skills/a/Notes.md',
    });
    const storage = { limitBytes: 100, usedBytes: 90, requestedBytes: 20 };
    const quota = skillStoreRefusal({
      ...refusalOf('storage-quota-exceeded', 'write', '.agents/skills/a/logo.png'),
      storage,
    });
    const quotaErrors = createORPCErrorConstructorMap({
      BAD_REQUEST: {},
      STORAGE_QUOTA_EXCEEDED: CAUSES.STORAGE_QUOTA_EXCEEDED,
    });
    expect(answered(operationError(quotaErrors, quota)).data).toEqual(storage);
  });

  it.each([
    ['outside-project', 'PATH_ESCAPE', undefined],
    ['absolute-target', 'PATH_ESCAPE', undefined],
    ['reserved-path', 'RESERVED_DOCUMENT_NAME', undefined],
    ['name-taken', 'DOCUMENT_ALREADY_EXISTS', undefined],
    ['parent-not-found', 'CONCURRENT_OPERATION', undefined],
    ['loop', 'BAD_REQUEST', 'symlink-loop'],
    ['into-own-ancestor', 'BAD_REQUEST', 'symlink-loop'],
    ['kind-mismatch', 'BAD_REQUEST', 'symlink-kind-mismatch'],
    ['invalid-path', 'BAD_REQUEST', 'invalid-name'],
  ] as const)(
    'answers a %s link refusal on every operation that creates links as %s with its specific problem type on fallbacks',
    (reason, code, fallbackName) => {
      for (const [operation, reasons] of Object.entries(SKILL_OPERATION_LINK_REFUSALS)) {
        expect(reasons, operation).toContain(reason);
        const error = answered(
          operationError(
            skillErrors(operation as keyof typeof SKILL_OPERATION_LINK_REFUSALS),
            skillLinkRefusal('.claude/skills/a', reason),
          ),
        );
        expect(error.code, operation).toBe(code);
        if (fallbackName === undefined) {
          expect(error.data ?? {}, operation).not.toHaveProperty('type');
        } else {
          const wireType = publicApiErrorType(error.code, error.data);
          expect(wireType, operation).toBe(problemType(fallbackName));
          expect(wireType, operation).not.toBe(publicApiErrorType(code, undefined));
        }
      }
    },
  );

  it.each([
    ['ignored-path', 400, 'BAD_REQUEST', { type: 'urn:openknowledge:error:ignored-path' }],
    [
      'document-too-large',
      413,
      'PAYLOAD_TOO_LARGE',
      { committed: false, type: 'urn:openknowledge:error:document-too-large' },
    ],
    ['read-failed', 503, 'SERVICE_UNAVAILABLE', { type: 'urn:openknowledge:error:read-failed' }],
    ['name-collision', 409, 'DOCUMENT_ALREADY_EXISTS', undefined],
  ] as const)(
    'emits %s over HTTP as %s %s with the specific data.type on fallbacks and none on causes',
    async (reason, status, code, data) => {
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
                    throw operationError(
                      errors,
                      skillStoreRefusal(refusalOf(reason, 'write', '.agents/skills/a/SKILL.md')),
                    );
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
      const body = (await response?.json()) as {
        code: string;
        data?: Record<string, unknown>;
      };
      expect(body.code).toBe(code);
      expect(body.data).toEqual(data);
    },
  );
});
