import { isReservedBrainStatePath, RESERVED_DIRECTORIES_MESSAGE } from '@inkeep/openknowledge-core';
import {
  OPERATION_REFUSAL_PROBLEM_TYPES,
  type OperationRefusalReason,
  STILL_MOVING_ITEMS_LISTED,
  type StillMovingRefusal,
} from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import {
  type ContentTrashKind,
  type ContentTrashStillMovingError,
  type ContentTrashUnsettledReason,
  isContentTrashStillMovingError,
  isContentTrashUnsettledError,
} from './content-trash.ts';

const PATH_ESCAPE_CAUSE = 'outside the content directory';

function pathEscape(title: string, cause: unknown): BrainOperationError {
  return new BrainOperationError(
    { status: 400, type: 'urn:openknowledge:error:path-escape', title },
    { cause },
  );
}

export function restoreTargetEscapes(cause: unknown): BrainOperationError {
  return pathEscape(`The place this item would be restored to is ${PATH_ESCAPE_CAUSE}.`, cause);
}

export function deleteSourceEscapes(cause: unknown): BrainOperationError {
  return pathEscape(`This path reaches ${PATH_ESCAPE_CAUSE}, so nothing was deleted.`, cause);
}

export function reservedStateRefusal(): BrainOperationError {
  return operationProblem(400, 'reserved-document-name', RESERVED_DIRECTORIES_MESSAGE);
}

export function refuseReservedDeleteTarget(path: string): void {
  if (isReservedBrainStatePath(path)) throw reservedStateRefusal();
}

const PUT_FAILURE_TITLE = 'The trash could not keep this item, so nothing was deleted.';

const OS_ERROR_CODE = /^E[A-Z0-9]+$/;

function fileErrorOf(cause: unknown): string | undefined {
  for (let error: unknown = cause; error instanceof Error; error = error.cause) {
    if (!('code' in error) || typeof error.code !== 'string' || !OS_ERROR_CODE.test(error.code))
      continue;
    const { code, message } = error;
    const place = message.indexOf(', ');
    return message.startsWith(`${code}: `) && place !== -1 ? message.slice(0, place) : code;
  }
  return undefined;
}

function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function stillMovingDetail(path: string, { items }: ContentTrashStillMovingError): string {
  const one = items.length === 1;
  const shown = items.map((item) => escapeNameForDisplay(item.path));
  const named =
    shown.length > STILL_MOVING_ITEMS_LISTED
      ? `${shown.slice(0, STILL_MOVING_ITEMS_LISTED).join(', ')} and ${shown.length - STILL_MOVING_ITEMS_LISTED} more`
      : listed(shown);
  const movingTo = [...new Set(items.map((item) => item.movingTo))].sort();
  const places = listed(
    movingTo.map((place) => (place === '' ? 'the top of the brain' : escapeNameForDisplay(place))),
  );
  return `OpenKnowledge did not move the folder ${path} to the trash, since ${named} in it ${one ? 'is' : 'are'} still moving to ${places}. Delete ${path} again once ${one ? 'it has' : 'they have'}.`;
}

const UNSETTLED_CAUSES: Record<ContentTrashUnsettledReason, { since: string; once: string }> = {
  'git-operation': { since: 'a Git operation is in progress in the brain', once: 'it ends' },
  'file-conflict': {
    since: 'a file conflict in the brain is waiting to be resolved',
    once: 'it is',
  },
  'items-moving': {
    since: 'items in the brain are still moving into or out of place',
    once: 'they have',
  },
};

function stillMovingFacts(
  path: string,
  { items }: ContentTrashStillMovingError,
): StillMovingRefusal {
  return { folder: path, items: items.slice(0, STILL_MOVING_ITEMS_LISTED), total: items.length };
}

function unsettledDetail(path: string, reason: ContentTrashUnsettledReason): string {
  const { since, once } = UNSETTLED_CAUSES[reason];
  return `OpenKnowledge did not move the folder ${path} to the trash, since ${since}. Delete ${path} again once ${once}.`;
}

function causeOf<E extends Error>(
  cause: unknown,
  is: (error: unknown) => error is E,
): E | undefined {
  for (let error: unknown = cause; error instanceof Error; error = error.cause)
    if (is(error)) return error;
  return undefined;
}

const UNSETTLED_REFUSAL_REASONS = {
  'git-operation': 'git_operation',
  'file-conflict': 'in_conflict',
  'items-moving': 'busy',
} as const satisfies Record<ContentTrashUnsettledReason, OperationRefusalReason>;

type UnsettledSlug =
  (typeof OPERATION_REFUSAL_PROBLEM_TYPES)[(typeof UNSETTLED_REFUSAL_REASONS)[ContentTrashUnsettledReason]];

function unsettledSlug(reason: ContentTrashUnsettledReason): UnsettledSlug {
  return OPERATION_REFUSAL_PROBLEM_TYPES[UNSETTLED_REFUSAL_REASONS[reason]];
}

const UNSETTLED_STATUSES = {
  'git-operation': 409,
  'file-conflict': 503,
  'items-moving': 503,
} as const satisfies Record<ContentTrashUnsettledReason, 409 | 503>;

function putFailureAnswer(cause: unknown): {
  readonly status: 409 | 503;
  readonly slug: 'trash-failed' | UnsettledSlug;
} {
  if (causeOf(cause, isContentTrashStillMovingError) !== undefined)
    return { status: 503, slug: OPERATION_REFUSAL_PROBLEM_TYPES.busy };
  const unsettled = causeOf(cause, isContentTrashUnsettledError);
  return unsettled === undefined
    ? { status: 503, slug: 'trash-failed' }
    : { status: UNSETTLED_STATUSES[unsettled.reason], slug: unsettledSlug(unsettled.reason) };
}

function putFailureDetail(
  target: { readonly kind: ContentTrashKind; readonly path: string },
  cause: unknown,
): string | undefined {
  const moving = causeOf(cause, isContentTrashStillMovingError);
  if (moving !== undefined) return stillMovingDetail(target.path, moving);
  const unsettled = causeOf(cause, isContentTrashUnsettledError);
  if (unsettled !== undefined) return unsettledDetail(target.path, unsettled.reason);
  const error = fileErrorOf(cause);
  if (error === undefined) return undefined;
  return `OpenKnowledge could not move the ${target.kind === 'folder' ? 'folder' : 'file'} ${target.path} to the trash (${error}). Delete it again once that error clears.`;
}

export function restoreUnsettledProblem(cause: unknown): BrainOperationError | undefined {
  const unsettled = causeOf(cause, isContentTrashUnsettledError);
  if (unsettled === undefined) return undefined;
  const { since, once } = UNSETTLED_CAUSES[unsettled.reason];
  return new BrainOperationError(
    {
      status: UNSETTLED_STATUSES[unsettled.reason],
      type: `urn:openknowledge:error:${unsettledSlug(unsettled.reason)}`,
      title: 'The trash could not restore this item, so nothing was restored.',
      options: {
        detail: `OpenKnowledge did not restore this entry from the trash, since ${since}. Restore it again once ${once}.`,
        extensions: { committed: false },
      },
    },
    { cause },
  );
}

export function trashPutFailureProblem(
  target: { readonly kind: ContentTrashKind; readonly path: string },
  cause: unknown,
): BrainOperationError {
  const detail = putFailureDetail(target, cause);
  const moving = causeOf(cause, isContentTrashStillMovingError);
  const { status, slug } = putFailureAnswer(cause);
  return new BrainOperationError(
    {
      status,
      type: `urn:openknowledge:error:${slug}`,
      title: PUT_FAILURE_TITLE,
      options: {
        ...(detail === undefined ? {} : { detail }),
        extensions: {
          committed: false,
          ...(moving === undefined ? {} : { stillMoving: stillMovingFacts(target.path, moving) }),
        },
      },
    },
    { cause },
  );
}
