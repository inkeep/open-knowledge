import { BrainOperationError } from './brain-operation-error.ts';

export function caseClashTitle(path: string, clashesWith: string): string {
  return `'${path}' differs from '${clashesWith}' only in letter case or Unicode form, so the two can't share a folder. Choose another name, or rename '${clashesWith}'.`;
}

function caseClashExtensions(clashesWith: string) {
  return { reason: 'case-clash', clashesWith } as const;
}

export function caseClashProblem(path: string, clashesWith: string): BrainOperationError {
  return new BrainOperationError({
    status: 409,
    type: 'urn:openknowledge:error:name-collision',
    title: caseClashTitle(path, clashesWith),
    options: { extensions: caseClashExtensions(clashesWith) },
  });
}
