import * as z from 'zod';
import { CREATE_NEW_BRAIN_FAILURE_REASONS } from '../constants/create-new-brain-reason.ts';
import { ALL_EDITOR_IDS } from '../constants/editors.ts';
import { TRASH_ITEM_REFUSAL_REASONS } from '../desktop-bridge.ts';
import {
  BrainIdentitySchema,
  CloudBrainIdentitySchema,
  DeviceBrainIdSchema,
} from '../names/schemas.ts';
import { NameSchema } from '../schemas/api/name.ts';
import {
  conversionNoticeFields,
  LocalImportProgressSchema,
} from '../schemas/local-import-progress.ts';

export const WaiterIdSchema = z.string().min(1);

export const LocalServerOriginSchema = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);

export const ImportProgressSchema = LocalImportProgressSchema;
export type ImportProgress = z.output<typeof ImportProgressSchema>;

const message = z.string().min(1);
const folder = z.string().min(1);

export const BrainOpenFailureSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('held-by-another-app'), message, canStopHolder: z.boolean() }),
  z.object({ kind: z.literal('cannot-open'), message: message.nullable() }),
  z.object({ kind: z.literal('folder-not-found'), folder }),
  z.object({ kind: z.literal('not-on-this-computer'), message }),
  z.object({ kind: z.literal('could-not-start'), message }),
  z.object({ kind: z.literal('moved-to-cloud'), conversion: z.object(conversionNoticeFields) }),
  z.object({ kind: z.literal('background-process-needs-you') }),
]);
export type BrainOpenFailure = z.output<typeof BrainOpenFailureSchema>;

const ready = { kind: z.literal('ready'), origin: LocalServerOriginSchema };
const failed = z.object({ kind: z.literal('failed'), failure: BrainOpenFailureSchema });
const stoppedWaiting = z.object({ kind: z.literal('stopped-waiting') });
const readyAsNewBrain = z.object({ ...ready, brainId: DeviceBrainIdSchema });

export const BrainOpenRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
  brainId: DeviceBrainIdSchema,
  stopHolder: z.literal(true).optional(),
});
export type BrainOpenRequest = z.output<typeof BrainOpenRequestSchema>;

export const BrainOpenAnswerSchema = z.discriminatedUnion('kind', [
  z.object(ready),
  failed,
  stoppedWaiting,
]);
export type BrainOpenAnswer = z.output<typeof BrainOpenAnswerSchema>;

export const OpenWaitRequestSchema = z.strictObject({ waiterId: WaiterIdSchema });
export type OpenWaitRequest = z.output<typeof OpenWaitRequestSchema>;

const folderBrowse = {
  waiterId: WaiterIdSchema,
  startAt: folder.optional(),
  selection: z.never().optional(),
};
const folderConfirm = {
  waiterId: WaiterIdSchema,
  startAt: z.never().optional(),
  selection: z.strictObject({ id: z.string().min(1), initialName: NameSchema.optional() }),
};

export const FolderOpenRequestSchema = z.union([
  z.strictObject(folderBrowse),
  z.strictObject(folderConfirm),
]);
export type FolderOpenRequest = z.output<typeof FolderOpenRequestSchema>;

export const FolderOpenAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('selected'), id: z.string().min(1), folder }),
  z.object({ kind: z.literal('dismissed') }),
  z.object({ kind: z.literal('brain'), brain: BrainIdentitySchema, enclosing: z.boolean() }),
  z.object({ kind: z.literal('needs-sign-in'), folder, brain: CloudBrainIdentitySchema }),
  readyAsNewBrain,
  failed,
  stoppedWaiting,
]);
export type FolderOpenAnswer = z.output<typeof FolderOpenAnswerSchema>;

export const CREATE_FROM_FOLDER_REFUSALS = [
  'folder-gone',
  'folder-in-use',
  'folder-not-supported',
  'git-branches',
  'sign-in',
  'no-permission',
  'try-again',
] as const;
export type CreateFromFolderRefusal = (typeof CREATE_FROM_FOLDER_REFUSALS)[number];

export const CreateFromFolderRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
  selection: z.strictObject({ id: z.string().min(1) }),
  name: NameSchema,
  workspaceId: z.string().min(1),
  uploadConsent: z.boolean(),
});
export type CreateFromFolderRequest = z.output<typeof CreateFromFolderRequestSchema>;

export const CreateFromFolderAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('consent-needed'),
    files: z.number().int().min(0),
    bytes: z.number().int().min(0),
    countComplete: z.boolean(),
  }),
  z.object({ kind: z.literal('created'), brain: CloudBrainIdentitySchema }),
  z.object({ kind: z.literal('refused'), reason: z.enum(CREATE_FROM_FOLDER_REFUSALS) }),
  z.object({ kind: z.literal('made-not-syncing'), reason: z.enum(CREATE_FROM_FOLDER_REFUSALS) }),
  failed,
  stoppedWaiting,
]);
export type CreateFromFolderAnswer = z.output<typeof CreateFromFolderAnswerSchema>;

export const BrainCreateRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
  parent: folder,
  name: z.string().min(1),
  initialName: NameSchema,
  editors: z.array(z.enum(ALL_EDITOR_IDS)),
});
export type BrainCreateRequest = z.output<typeof BrainCreateRequestSchema>;

export const BrainCreateAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('create-failed'),
    reason: z.enum(CREATE_NEW_BRAIN_FAILURE_REASONS),
    message,
  }),
  readyAsNewBrain,
  failed,
  stoppedWaiting,
]);
export type BrainCreateAnswer = z.output<typeof BrainCreateAnswerSchema>;

export const BrainCreateCheckRequestSchema = BrainCreateRequestSchema.pick({
  parent: true,
  name: true,
});
export type BrainCreateCheckRequest = z.output<typeof BrainCreateCheckRequestSchema>;

export const BrainCreateCheckAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('free') }),
  z.object({ kind: z.literal('invalid-args') }),
  z.object({ kind: z.literal('nested-project'), brain: BrainIdentitySchema, folder }),
  z.object({ kind: z.literal('discovery-failed') }),
  z.object({ kind: z.literal('target-not-empty') }),
]);
export type BrainCreateCheckAnswer = z.output<typeof BrainCreateCheckAnswerSchema>;

export const BrainFolderRevealRequestSchema = z.strictObject({ brainId: DeviceBrainIdSchema });
export type BrainFolderRevealRequest = z.output<typeof BrainFolderRevealRequestSchema>;

export const BrainFolderRevealAnswerSchema = z.enum(['revealed', 'not-found']);
export type BrainFolderRevealAnswer = z.output<typeof BrainFolderRevealAnswerSchema>;

export const BRAIN_DELETE_FOLDER_CHOICES = ['trash', 'leave'] as const;

export const BrainDeleteRequestSchema = z.strictObject({
  brainId: DeviceBrainIdSchema,
  folder: z.enum(BRAIN_DELETE_FOLDER_CHOICES).meta({
    description:
      '`trash` moves the brain’s folder to the system Trash before anything is deleted; `leave` makes no check of the folder and moves nothing.',
  }),
});
export type BrainDeleteRequest = z.output<typeof BrainDeleteRequestSchema>;

export const BRAIN_DELETE_FOLDER_OUTCOMES = ['left', 'moved', 'missing'] as const;

const folderOutcome = z.enum(BRAIN_DELETE_FOLDER_OUTCOMES).meta({
  description:
    'What was done with the folder: `left` means nothing was moved, which does not say a folder is there; `moved` means it went to the Trash; `missing` means nothing was at its place, so nothing was moved.',
});

export const BRAIN_DELETE_FOLDER_FINDINGS = [
  'changed',
  'cannot-tell',
  'unreadable',
  'no-folder',
  'unanswered',
] as const;

export const BRAIN_DELETE_STOP_CAUSES = ['git-operation'] as const;

export const BrainDeleteRefusalSchema = z.discriminatedUnion('reason', [
  z.object({
    reason: z.literal('not-deleted').meta({
      description:
        'The deletion failed before it took effect. The brain is still on this computer and a second delete finishes it.',
    }),
    folder: folderOutcome,
    message,
  }),
  z.object({
    reason: z.literal('busy').meta({
      description:
        'A delete of this brain is already running, or a move of it to the Cloud is under way. Nothing was stopped, moved or deleted.',
    }),
    message,
  }),
  z.object({
    reason: z.literal('folder-not-confirmed').meta({
      description:
        'The folder could not be confirmed as this brain’s, so nothing was moved or deleted. The brain’s server was stopped.',
    }),
    finding: z.enum(BRAIN_DELETE_FOLDER_FINDINGS).meta({
      description:
        '`changed` means something else is at the folder’s path. `cannot-tell` means a folder is there but its full identity could not be confirmed. `unreadable` means the path could not be read. `no-folder` means the record names no folder or cannot be read. `unanswered` means the check gave no answer in time.',
    }),
    message,
  }),
  z.object({
    reason: z.literal('not-stopped').meta({
      description:
        'The brain’s server did not stop the ordinary way, or something else kept the brain open, so nothing was moved or deleted.',
    }),
    cause: z.enum(BRAIN_DELETE_STOP_CAUSES).nullable().meta({
      description:
        '`git-operation`: a Git operation in the brain’s folder kept its server from stopping. Null when the stop reported no cause.',
    }),
    message,
  }),
  z.object({
    reason: z.literal('trash-refused').meta({
      description:
        'The folder was not moved to the Trash, so nothing was deleted: either OpenKnowledge did not offer it, because the folder is at a place it never moves to the Trash, such as a home folder or the top of a disk, or the system Trash did not take it.',
    }),
    trash: z.enum(TRASH_ITEM_REFUSAL_REASONS),
    detail: z.string().min(1).nullable().meta({
      description:
        'Why the folder was not moved, when known: for a place OpenKnowledge never moves to the Trash, its own sentence naming the place and what to do instead, with `trash` as `permission-denied`, which the system can also give; otherwise the words of the failure, usually the system’s.',
    }),
    message,
  }),
  z.object({
    reason: z.literal('not-on-this-computer').meta({
      description: 'No brain with this id is on this computer.',
    }),
    message,
  }),
]);
export type BrainDeleteRefusal = z.output<typeof BrainDeleteRefusalSchema>;

const brainDeleted = z.object({
  kind: z.literal('deleted').meta({
    description: 'The brain is deleted: no list holds it and no open finds it.',
  }),
  folder: folderOutcome,
});
const brainDeleteRefused = z.object({
  kind: z.literal('refused'),
  refusal: BrainDeleteRefusalSchema,
});

export const BrainDeletionSchema = z.discriminatedUnion('kind', [brainDeleted, brainDeleteRefused]);
export type BrainDeletion = z.output<typeof BrainDeletionSchema>;

export const BrainDeleteAnswerSchema = z.discriminatedUnion('kind', [
  brainDeleted,
  brainDeleteRefused,
  z.object({
    kind: z.literal('error').meta({
      description:
        'What happened is not known, a failed call or a reply that never came included. Read this computer’s list of brains again: a brain that is no longer listed was deleted.',
    }),
    message,
  }),
]);
export type BrainDeleteAnswer = z.output<typeof BrainDeleteAnswerSchema>;

export const BrainOpenEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('importing'), waiterId: WaiterIdSchema, folder }),
  z.object({
    kind: z.literal('progress'),
    waiterId: WaiterIdSchema,
    progress: ImportProgressSchema,
  }),
  z.object({
    kind: z.literal('identified'),
    waiterId: WaiterIdSchema,
    brainId: DeviceBrainIdSchema,
  }),
]);
export type BrainOpenEvent = z.output<typeof BrainOpenEventSchema>;

export const LocalBrainsRequestSchema = z.union([
  z.strictObject({ kind: z.literal('open'), ...BrainOpenRequestSchema.shape }),
  z.strictObject({ kind: z.literal('leave'), ...OpenWaitRequestSchema.shape }),
  z.strictObject({ kind: z.literal('cancel'), ...OpenWaitRequestSchema.shape }),
  z.strictObject({ kind: z.literal('open-folder'), ...folderBrowse }),
  z.strictObject({ kind: z.literal('open-folder'), ...folderConfirm }),
  z.strictObject({ kind: z.literal('create-from-folder'), ...CreateFromFolderRequestSchema.shape }),
  z.strictObject({ kind: z.literal('create'), ...BrainCreateRequestSchema.shape }),
  z.strictObject({ kind: z.literal('check-create'), ...BrainCreateCheckRequestSchema.shape }),
  z.strictObject({ kind: z.literal('reveal-folder'), ...BrainFolderRevealRequestSchema.shape }),
  z.strictObject({ kind: z.literal('delete'), ...BrainDeleteRequestSchema.shape }),
]);
export type LocalBrainsRequest = z.output<typeof LocalBrainsRequestSchema>;
export type LocalBrainsRequestInput = z.input<typeof LocalBrainsRequestSchema>;

export const LocalBrainsResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open'), result: BrainOpenAnswerSchema }),
  z.object({ kind: z.literal('leave'), result: z.null() }),
  z.object({ kind: z.literal('cancel'), result: z.null() }),
  z.object({ kind: z.literal('open-folder'), result: FolderOpenAnswerSchema }),
  z.object({ kind: z.literal('create-from-folder'), result: CreateFromFolderAnswerSchema }),
  z.object({ kind: z.literal('create'), result: BrainCreateAnswerSchema }),
  z.object({ kind: z.literal('check-create'), result: BrainCreateCheckAnswerSchema }),
  z.object({ kind: z.literal('reveal-folder'), result: BrainFolderRevealAnswerSchema }),
  z.object({ kind: z.literal('delete'), result: BrainDeleteAnswerSchema }),
]);
export type LocalBrainsResult = z.output<typeof LocalBrainsResultSchema>;
