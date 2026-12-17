import {
  CAUSES,
  type CauseCode,
  type ErrorName,
  nameOf,
  type publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { type ProblemType, problemType } from '@inkeep/openknowledge-core/schemas/api';
import type { Refusal, RefusalCode } from '../bash/refusals.ts';
import { NOTHING_APPLIED } from '../bash/refusals.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import type { BrainProblem } from '../brain-responses.ts';
import { PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from '../public-api/boundary.ts';
import type { SymlinkCreateRefusal } from '../storage/providers.ts';

type SkillRefusalCause = {
  [K in CauseCode]: (typeof CAUSES)[K]['status'] extends BrainProblem['status'] ? K : never;
}[CauseCode];

type FallbackRefusalCode = 'BAD_REQUEST' | 'PAYLOAD_TOO_LARGE' | 'SERVICE_UNAVAILABLE';

export type SkillStoreRefusalCode = FallbackRefusalCode | SkillRefusalCause;

type GenericFallbackName = 'invalid-request' | 'payload-too-large' | 'api-unavailable';

type SpecificFallbackName = Exclude<ErrorName, GenericFallbackName>;

const FALLBACK_STATUS = {
  BAD_REQUEST: 400,
  PAYLOAD_TOO_LARGE: 413,
  SERVICE_UNAVAILABLE: 503,
} as const satisfies Record<FallbackRefusalCode, BrainProblem['status']>;

export const SKILL_STORE_REFUSAL_CODES = {
  'outside-brain': 'PATH_ESCAPE',
  'reserved-path': 'RESERVED_DOCUMENT_NAME',
  'secret-path': 'RESERVED_DOCUMENT_NAME',
  'ignored-path': 'BAD_REQUEST',
  'invalid-name': 'BAD_REQUEST',
  'binary-unsupported': 'BAD_REQUEST',
  'invalid-markdown-content': 'BAD_REQUEST',
  'symlink-unsupported': 'BAD_REQUEST',
  'symlink-loop': 'BAD_REQUEST',
  'symlink-kind-mismatch': 'BAD_REQUEST',
  'document-too-large': 'PAYLOAD_TOO_LARGE',
  'staged-too-large': 'PAYLOAD_TOO_LARGE',
  'too-many-files': 'PAYLOAD_TOO_LARGE',
  'name-collision': 'DOCUMENT_ALREADY_EXISTS',
  'same-file': 'BAD_REQUEST',
  'read-failed': 'SERVICE_UNAVAILABLE',
  'base-unavailable': 'HISTORY_UNAVAILABLE',
  'base-unreadable': 'VERSION_UNREADABLE',
  'output-too-large': 'PAYLOAD_TOO_LARGE',
  'exec-budget-exceeded': 'PAYLOAD_TOO_LARGE',
  'asset-rename-too-many-references': 'RENAME_TOO_MANY_DOCUMENTS',
  'document-in-conflict': 'DOCUMENT_IN_CONFLICT',
  'links-not-ready': 'LINKS_NOT_READY',
  'asset-uploading': 'ASSET_UPLOADING',
  'case-clash': 'NAME_COLLISION',
  'page-extension': 'BAD_REQUEST',
  'brain-changed': 'CONCURRENT_OVERWRITE_REFUSED',
  'document-busy': 'CONCURRENT_OPERATION',
  'cwd-not-found': 'BAD_REQUEST',
  'overwrite-unread': 'CONCURRENT_OVERWRITE_REFUSED',
  'storage-quota-exceeded': 'STORAGE_QUOTA_EXCEEDED',
} as const satisfies Record<RefusalCode, SkillStoreRefusalCode>;

type SkillLinkRefusalSpec =
  | { readonly code: SkillRefusalCause }
  | { readonly code: FallbackRefusalCode; readonly name: SpecificFallbackName };

const SKILL_LINK_REFUSALS = {
  'invalid-path': { code: 'BAD_REQUEST', name: 'invalid-name' },
  'parent-not-found': { code: 'CONCURRENT_OPERATION' },
  'name-taken': { code: 'DOCUMENT_ALREADY_EXISTS' },
  'reserved-path': { code: 'RESERVED_DOCUMENT_NAME' },
  'absolute-target': { code: 'PATH_ESCAPE' },
  'outside-project': { code: 'PATH_ESCAPE' },
  loop: { code: 'BAD_REQUEST', name: 'symlink-loop' },
  'into-own-ancestor': { code: 'BAD_REQUEST', name: 'symlink-loop' },
  'kind-mismatch': { code: 'BAD_REQUEST', name: 'symlink-kind-mismatch' },
} as const satisfies Record<SymlinkCreateRefusal, SkillLinkRefusalSpec>;

type SkillOperations = typeof publicApiContract.brains.skills;

type SkillOperation = {
  [Op in keyof SkillOperations]: SkillOperations[Op] extends { readonly '~orpc': unknown }
    ? Op
    : never;
}[keyof SkillOperations];

type DeclaredBy<Op extends SkillOperation> = keyof SkillOperations[Op]['~orpc']['errorMap'];

type StoreRefusalDeclaredBy<Op extends SkillOperation> = {
  [R in RefusalCode]: (typeof SKILL_STORE_REFUSAL_CODES)[R] extends DeclaredBy<Op> ? R : never;
}[RefusalCode];

type LinkRefusalDeclaredBy<Op extends SkillOperation> = {
  [R in SymlinkCreateRefusal]: (typeof SKILL_LINK_REFUSALS)[R]['code'] extends DeclaredBy<Op>
    ? R
    : never;
}[SymlinkCreateRefusal];

const EVERY_COMMAND = [
  'exec-budget-exceeded',
  'read-failed',
  'outside-brain',
  'symlink-unsupported',
  'document-busy',
  'brain-changed',
] as const satisfies readonly RefusalCode[];

const FILE_WRITES = [
  'reserved-path',
  'secret-path',
  'ignored-path',
  'invalid-name',
  'binary-unsupported',
  'invalid-markdown-content',
  'page-extension',
  'document-too-large',
  'staged-too-large',
  'name-collision',
  'case-clash',
  'base-unavailable',
  'base-unreadable',
] as const satisfies readonly RefusalCode[];

const FILE_COPIES = [
  'asset-uploading',
  'reserved-path',
  'secret-path',
  'invalid-name',
  'staged-too-large',
  'name-collision',
  'case-clash',
] as const satisfies readonly RefusalCode[];

const REMOVALS = ['asset-uploading'] as const satisfies readonly RefusalCode[];

const MOVES = [
  'asset-uploading',
  'reserved-path',
  'secret-path',
  'invalid-name',
  'name-collision',
  'case-clash',
  'links-not-ready',
  'asset-rename-too-many-references',
  'document-too-large',
  'base-unavailable',
  'base-unreadable',
] as const satisfies readonly RefusalCode[];

const SYMLINKS = [
  'reserved-path',
  'secret-path',
  'invalid-name',
  'name-collision',
  'case-clash',
  'symlink-loop',
  'symlink-kind-mismatch',
] as const satisfies readonly RefusalCode[];

export const SKILL_OPERATION_STORE_REFUSALS = {
  replace: [...EVERY_COMMAND, ...FILE_WRITES],
  duplicate: [...EVERY_COMMAND, ...FILE_WRITES, ...FILE_COPIES],
  moveToAgents: [...EVERY_COMMAND, ...REMOVALS, ...MOVES, ...SYMLINKS],
  import: [...EVERY_COMMAND, ...FILE_WRITES, ...REMOVALS, ...MOVES],
  reimport: [...EVERY_COMMAND, ...FILE_WRITES, ...REMOVALS],
  revert: [...EVERY_COMMAND, ...FILE_WRITES, ...REMOVALS],
} as const satisfies {
  readonly [Op in SkillOperation]?: readonly StoreRefusalDeclaredBy<Op>[];
};

const EVERY_LINK_REFUSAL = [
  'invalid-path',
  'parent-not-found',
  'name-taken',
  'reserved-path',
  'absolute-target',
  'outside-project',
  'loop',
  'into-own-ancestor',
  'kind-mismatch',
] as const satisfies readonly SymlinkCreateRefusal[];

export const SKILL_OPERATION_LINK_REFUSALS = {
  moveToAgents: EVERY_LINK_REFUSAL,
  import: EVERY_LINK_REFUSAL,
} as const satisfies {
  readonly [Op in SkillOperation]?: readonly LinkRefusalDeclaredBy<Op>[];
};

function answerOf(
  code: SkillStoreRefusalCode,
  specificName: SpecificFallbackName,
): Pick<BrainProblem, 'status' | 'type'> {
  switch (code) {
    case 'BAD_REQUEST':
    case 'PAYLOAD_TOO_LARGE':
    case 'SERVICE_UNAVAILABLE':
      return { status: FALLBACK_STATUS[code], type: problemType(specificName) };
    default:
      return { status: CAUSES[code].status, type: problemType(nameOf(code)) };
  }
}

function linkAnswerOf(refusal: SkillLinkRefusalSpec): Pick<BrainProblem, 'status' | 'type'> {
  return 'name' in refusal
    ? { status: FALLBACK_STATUS[refusal.code], type: problemType(refusal.name) }
    : { status: CAUSES[refusal.code].status, type: problemType(nameOf(refusal.code)) };
}

const SKILL_REFUSAL_TYPES: ReadonlySet<ProblemType> = new Set([
  ...(Object.keys(SKILL_STORE_REFUSAL_CODES) as RefusalCode[]).map(
    (refusal) => answerOf(SKILL_STORE_REFUSAL_CODES[refusal], refusal).type,
  ),
  ...Object.values(SKILL_LINK_REFUSALS).map((refusal) => linkAnswerOf(refusal).type),
]);

export function isSkillRefusalType(type: ProblemType): boolean {
  return SKILL_REFUSAL_TYPES.has(type);
}

const RETRY_AFTER = { 'Retry-After': PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } as const;

function refusalFacts(refusal: Refusal): Readonly<Record<string, unknown>> {
  if (refusal.code === 'case-clash' && refusal.detail !== undefined)
    return { clashesWith: refusal.detail };
  if (refusal.code === 'storage-quota-exceeded' && refusal.storage !== undefined)
    return { ...refusal.storage };
  return {};
}

export function skillStoreRefusal(refusal: Refusal): BrainOperationError {
  const where = refusal.path === '' ? '' : ` at ${refusal.path}`;
  return new BrainOperationError({
    ...answerOf(SKILL_STORE_REFUSAL_CODES[refusal.code], refusal.code),
    title: `The skill change was refused (${refusal.code}${where}). ${NOTHING_APPLIED}`,
    options: {
      extensions: refusalFacts(refusal),
      ...(refusal.retryable ? { extraHeaders: RETRY_AFTER } : {}),
    },
  });
}

export function skillLinkRefusal(
  folder: string,
  reason: SymlinkCreateRefusal,
): BrainOperationError {
  const refusal = SKILL_LINK_REFUSALS[reason];
  return new BrainOperationError({
    ...linkAnswerOf(refusal),
    title: `${folder} could not become a link (${reason}).`,
    ...(refusal.code === 'CONCURRENT_OPERATION' ? { options: { extraHeaders: RETRY_AFTER } } : {}),
  });
}
