import type { OutOfScopeReason } from '../route-admit.ts';
import { internalNameReason } from '../schemas/api/upload-state.ts';

export const UPLOAD_REFUSAL_CAUSES = [
  'too-large',
  'quota',
  'rate',
  'name',
  'path',
  'case-clash',
] as const;
export type UploadRefusalCause = (typeof UPLOAD_REFUSAL_CAUSES)[number];

export const UPLOAD_NAME_REFUSAL_REASONS = [
  'reserved-name',
  'trailing-space',
  'invalid-name',
  'collision-exhausted',
  'other',
] as const;
export type UploadNameRefusalReason = (typeof UPLOAD_NAME_REFUSAL_REASONS)[number];

export const UPLOAD_PATH_REFUSAL_REASONS = [
  'secret-path',
  'reserved-path',
  'ignored-path',
  'folder-ignored',
] as const;
export type UploadPathRefusalReason = (typeof UPLOAD_PATH_REFUSAL_REASONS)[number];

export const OUT_OF_SCOPE_NAME_REFUSALS = {
  secret: 'secret-path',
  'reserved-path': 'reserved-path',
  ignored: 'ignored-path',
  name: 'invalid-name',
} as const satisfies Record<
  Exclude<OutOfScopeReason, 'size'>,
  UploadPathRefusalReason | UploadNameRefusalReason
>;

const PATH_NEXT_STEPS = {
  'secret-path': 'keep-on-computer',
  'reserved-path': 'choose-other-folder',
  'ignored-path': 'add-original-file',
  'folder-ignored': 'change-ignore-rules',
} as const satisfies Record<UploadPathRefusalReason, string>;

export const UPLOAD_REFUSAL_NEXT_STEPS = [
  'use-smaller-file',
  'free-storage',
  'try-again-later',
  'rename-file',
  ...Object.values(PATH_NEXT_STEPS),
] as const;
export type UploadRefusalNextStep = (typeof UPLOAD_REFUSAL_NEXT_STEPS)[number];

export type UploadRefusal =
  | {
      readonly cause: 'too-large';
      readonly fileName: string;
      readonly limitBytes?: number;
      readonly nextStep: 'use-smaller-file';
    }
  | {
      readonly cause: 'quota';
      readonly fileName: string;
      readonly limitBytes?: number;
      readonly nextStep: 'free-storage';
    }
  | { readonly cause: 'rate'; readonly fileName: string; readonly nextStep: 'try-again-later' }
  | {
      readonly cause: 'name';
      readonly fileName: string;
      readonly nameReason: UploadNameRefusalReason;
      readonly nextStep: 'rename-file';
    }
  | {
      readonly cause: 'path';
      readonly fileName: string;
      readonly pathReason: UploadPathRefusalReason;
      readonly nextStep: (typeof PATH_NEXT_STEPS)[UploadPathRefusalReason];
    }
  | {
      readonly cause: 'case-clash';
      readonly fileName: string;
      readonly clashesWith: string;
      readonly nextStep: 'rename-file';
    };

type WithoutNextStep<T> = T extends unknown ? Omit<T, 'nextStep'> : never;
export type UploadRefusalFacts = WithoutNextStep<UploadRefusal>;

export interface UploadRefusalProblem {
  readonly type: string;
  readonly nameReason?: unknown;
  readonly reason?: unknown;
  readonly clashesWith?: unknown;
  readonly limitBytes?: unknown;
}

export function uploadRefusal(facts: UploadRefusalFacts): UploadRefusal {
  switch (facts.cause) {
    case 'too-large':
      return {
        ...limitOf(facts.limitBytes),
        cause: facts.cause,
        fileName: facts.fileName,
        nextStep: 'use-smaller-file',
      };
    case 'quota':
      return {
        ...limitOf(facts.limitBytes),
        cause: facts.cause,
        fileName: facts.fileName,
        nextStep: 'free-storage',
      };
    case 'rate':
      return { cause: facts.cause, fileName: facts.fileName, nextStep: 'try-again-later' };
    case 'name':
      return { ...facts, nextStep: 'rename-file' };
    case 'path':
      return { ...facts, nextStep: PATH_NEXT_STEPS[facts.pathReason] };
    case 'case-clash':
      return { ...facts, nextStep: 'rename-file' };
    default: {
      const exhaustive: never = facts;
      return exhaustive;
    }
  }
}

export function uploadRefusalOfProblem(
  fileName: string,
  problem: UploadRefusalProblem,
  advertisedMaxSize?: number,
): UploadRefusal | undefined {
  const { type } = problem;
  if (type === 'urn:openknowledge:error:file-too-large')
    return uploadRefusal({
      cause: 'too-large',
      fileName,
      ...limitOf(byteCount(problem.limitBytes) ?? byteCount(advertisedMaxSize)),
    });
  if (type === 'urn:openknowledge:error:storage-quota-exceeded')
    return uploadRefusal({ cause: 'quota', fileName, ...limitOf(byteCount(problem.limitBytes)) });
  if (type === 'urn:openknowledge:error:rate-limited')
    return uploadRefusal({ cause: 'rate', fileName });
  if (type === 'urn:openknowledge:error:asset-name-refused')
    return uploadRefusalOfNameReason(
      fileName,
      internalNameReason(problem.nameReason ?? problem.reason),
      problem.clashesWith,
    );
  return undefined;
}

export function uploadRefusalOfNameReason(
  fileName: string,
  reason: unknown,
  clashesWith?: unknown,
): UploadRefusal {
  if (reason === 'case-clash' && typeof clashesWith === 'string' && clashesWith !== '')
    return uploadRefusal({ cause: 'case-clash', fileName, clashesWith });
  if (isOneOf(UPLOAD_PATH_REFUSAL_REASONS, reason))
    return uploadRefusal({ cause: 'path', fileName, pathReason: reason });
  return uploadRefusal({
    cause: 'name',
    fileName,
    nameReason: isOneOf(UPLOAD_NAME_REFUSAL_REASONS, reason) ? reason : 'other',
  });
}

function isOneOf<const T extends string>(values: readonly T[], value: unknown): value is T {
  const known: readonly unknown[] = values;
  return known.includes(value);
}

function byteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function limitOf(limitBytes: number | undefined): { readonly limitBytes?: number } {
  return limitBytes === undefined ? {} : { limitBytes };
}
