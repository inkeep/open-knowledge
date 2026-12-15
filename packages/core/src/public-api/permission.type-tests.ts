import { expectTypeOf } from 'vitest';
import * as z from 'zod';
import type { DocumentCapabilityAction } from './capabilities.ts';
import {
  fileAction,
  type PublicApiPermissionRequirement,
  workspaceRequirementByInput,
} from './permission.ts';

type PendingCreator<I, S> = { readonly identity: I; readonly whileStatus: S };
type ReopeningOwner = {
  readonly identity: 'accountDeletion.userId';
  readonly whileStatus: 'reopening';
};

type List<W, P, C = PendingCreator<'brain.createdBy', 'pending'>> = {
  readonly kind: 'workspace-brain-list';
  readonly workspace: { readonly object: 'workspace'; readonly relation: W };
  readonly eachReturnedBrain: { readonly object: 'brain'; readonly relation: P };
  readonly pendingCreator: C;
  readonly reopeningOwner: ReopeningOwner;
};
expectTypeOf<List<'can_discover', 'can_view'>>().not.toExtend<PublicApiPermissionRequirement>();
expectTypeOf<List<'can_discover', 'member'>>().toExtend<PublicApiPermissionRequirement>();
expectTypeOf<List<'can_view_admin', 'member'>>().not.toExtend<PublicApiPermissionRequirement>();
expectTypeOf<List<'can_view_admin', 'can_view'>>().not.toExtend<PublicApiPermissionRequirement>();
expectTypeOf<
  List<'can_discover', 'member', PendingCreator<'brain.createdBy', 'ready'>>
>().not.toExtend<PublicApiPermissionRequirement>();
expectTypeOf<
  List<'can_discover', 'member', PendingCreator<'operation.ownerUserId', 'pending'>>
>().not.toExtend<PublicApiPermissionRequirement>();

type Reader<W, S, F = 'failed'> = {
  readonly kind: 'brain-reader';
  readonly member: {
    readonly kind: 'brain-membership';
    readonly workspace: { readonly object: 'workspace'; readonly relation: 'can_discover' };
    readonly brain: { readonly object: 'brain'; readonly relation: 'member' };
  };
  readonly pendingCreator: PendingCreator<'brain.createdBy', S> & {
    readonly workspace: { readonly object: 'workspace'; readonly relation: W };
  };
  readonly reopeningOwner: ReopeningOwner & {
    readonly workspace: { readonly object: 'workspace'; readonly relation: 'can_discover' };
  };
  readonly failedCreator: PendingCreator<'brain.createdBy', F> & {
    readonly workspace: { readonly object: 'workspace'; readonly relation: 'can_discover' };
  };
};
expectTypeOf<Reader<'can_discover', 'pending'>>().toExtend<PublicApiPermissionRequirement>();
expectTypeOf<Reader<'can_discover', 'ready'>>().not.toExtend<PublicApiPermissionRequirement>();
expectTypeOf<Reader<'can_view_admin', 'pending'>>().not.toExtend<PublicApiPermissionRequirement>();
expectTypeOf<
  Reader<'can_discover', 'pending', 'pending'>
>().not.toExtend<PublicApiPermissionRequirement>();

type FileActionOptionsOf<Action extends DocumentCapabilityAction> = NonNullable<
  Parameters<typeof fileAction<Action>>[2]
>;
expectTypeOf<{ authorOnly: 'thread' }>().toExtend<FileActionOptionsOf<'comment'>>();
expectTypeOf<{ authorOnly: 'message' }>().toExtend<FileActionOptionsOf<'comment'>>();
expectTypeOf<{ authorOnly: 'thread' }>().not.toExtend<FileActionOptionsOf<'share'>>();
expectTypeOf<{ authorOnly: 'thread' }>().not.toExtend<FileActionOptionsOf<'edit'>>();
expectTypeOf<{ shareOnlyAnswer: 'file-capabilities' }>().toExtend<FileActionOptionsOf<'edit'>>();
fileAction('comment', 'Text.', { authorOnly: 'thread' });
// @ts-expect-error -- authorOnly is accepted only for the comment action
fileAction('share', 'Text.', { authorOnly: 'thread' });
// @ts-expect-error -- authorOnly is accepted only for the comment action
fileAction('edit', 'Text.', { authorOnly: 'message' });

type BrainUpload<Check> = {
  readonly kind: 'action';
  readonly resource: 'brain';
  readonly workspace: { readonly object: 'workspace'; readonly relation: 'can_discover' };
  readonly permission: { readonly object: 'brain'; readonly relation: 'can_edit' };
} & Check;
const REPLAY = { replay: { admitted: true, because: 'A repeat adds nothing.' } } as const;
expectTypeOf<
  BrainUpload<{ storageLimit: 'write'; anyOf: readonly ['upload'] } & typeof REPLAY>
>().toExtend<PublicApiPermissionRequirement>();
expectTypeOf<
  BrainUpload<{ storageLimit: 'guard'; action: 'upload' }>
>().toExtend<PublicApiPermissionRequirement>();
expectTypeOf<
  BrainUpload<{ storageLimit: 'guard'; action: 'upload' } & typeof REPLAY>
>().not.toExtend<PublicApiPermissionRequirement>();

const listInput = z.object({
  status: z.enum(['active', 'removed', 'all']).default('active'),
  sender: z.enum(['me', 'anyone']).optional(),
  query: z.string().optional(),
  limit: z.number(),
});
const discover = {
  requires: {
    kind: 'workspace-relation',
    requirement: { object: 'workspace', relation: 'can_discover' },
  },
  text: 'Members.',
} as const;
const viewAdmin = {
  requires: {
    kind: 'workspace-relation',
    requirement: { object: 'workspace', relation: 'can_view_admin' },
  },
  text: 'Administrators.',
} as const;

workspaceRequirementByInput(
  listInput,
  'status',
  { byValue: { active: discover, removed: viewAdmin, all: viewAdmin } },
  'Text.',
);
workspaceRequirementByInput(
  listInput,
  'sender',
  { byValue: { me: discover, anyone: viewAdmin }, whenAbsent: viewAdmin },
  'Text.',
);
workspaceRequirementByInput(
  listInput,
  // @ts-expect-error -- a misspelled field is not an input of the route
  'stauts',
  { byValue: { active: discover, removed: viewAdmin, all: viewAdmin } },
  'Text.',
);
workspaceRequirementByInput(
  listInput,
  'status',
  // @ts-expect-error -- every value of the field needs a requirement
  { byValue: { active: discover, removed: viewAdmin } },
  'Text.',
);
workspaceRequirementByInput(
  listInput,
  'status',
  // @ts-expect-error -- a value the field cannot take has no requirement
  { byValue: { active: discover, removed: viewAdmin, all: viewAdmin, deleted: viewAdmin } },
  'Text.',
);
workspaceRequirementByInput(
  listInput,
  'sender',
  // @ts-expect-error -- an optional field needs a requirement for when it is left out
  { byValue: { me: discover, anyone: viewAdmin } },
  'Text.',
);
workspaceRequirementByInput(
  listInput,
  'status',
  // @ts-expect-error -- a defaulted field is never left out
  { byValue: { active: discover, removed: viewAdmin, all: viewAdmin }, whenAbsent: discover },
  'Text.',
);
// @ts-expect-error -- a free-text field has no finite set of values to choose by
workspaceRequirementByInput(listInput, 'query', { byValue: {} }, 'Text.');
// @ts-expect-error -- a number field has no string values to choose by
workspaceRequirementByInput(listInput, 'limit', { byValue: {} }, 'Text.');
