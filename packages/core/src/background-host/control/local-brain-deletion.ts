import { z } from 'zod';
import { TRASH_ITEM_REFUSAL_REASONS } from '../../desktop-bridge.ts';
import { DeviceBrainIdSchema } from '../../names/schemas.ts';
import { BRAIN_DELETE_FOLDER_CHOICES } from '../../shell-bridge/local-brains.ts';
import { AbsolutePathSchema } from './brain-server.ts';

export const DELETE_LOCAL_BRAIN_REQUEST = 'delete-local-brain';

export const TRASH_BRAIN_FOLDER_ASK = 'trash-brain-folder';

const RequestIdSchema = z.string().min(1);

export const DeleteLocalBrainRequestSchema = z.strictObject({
  brainId: DeviceBrainIdSchema,
  folder: z.enum(BRAIN_DELETE_FOLDER_CHOICES),
  requestId: RequestIdSchema.meta({
    description:
      'Chosen by the app for this request. The background process names it when it asks the app to move the folder to the Trash, and the app moves a folder only for a request it sent.',
  }),
});
export type DeleteLocalBrainRequest = z.output<typeof DeleteLocalBrainRequestSchema>;

export const TrashBrainFolderAskSchema = z.strictObject({
  requestId: RequestIdSchema,
  folder: AbsolutePathSchema,
});
export type TrashBrainFolderAsk = z.output<typeof TrashBrainFolderAskSchema>;

export const TrashBrainFolderAnswerSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(TRASH_ITEM_REFUSAL_REASONS),
    detail: z.string().optional(),
  }),
]);
export type TrashBrainFolderAnswer = z.output<typeof TrashBrainFolderAnswerSchema>;
