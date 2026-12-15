import { z } from 'zod';

export const SAVES_REFUSED_STORAGE_FULL_REASON = 'saves-refused-storage-full';

const DocumentSavesRefusedReasonSchema = z.enum(['storage-full']);

export type DocumentSavesRefusedReason = z.infer<typeof DocumentSavesRefusedReasonSchema>;

const DocumentSaveNoticeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('document-saves-refused'),
    reason: DocumentSavesRefusedReasonSchema,
  }),
  z.strictObject({ type: z.literal('document-saves-refusal-cleared') }),
]);

export type DocumentSaveNotice = z.infer<typeof DocumentSaveNoticeSchema>;

export function documentSavesRefusedNotice(reason: DocumentSavesRefusedReason): string {
  return JSON.stringify({ type: 'document-saves-refused', reason } satisfies DocumentSaveNotice);
}

export function documentSavesRefusalClearedNotice(): string {
  return JSON.stringify({ type: 'document-saves-refusal-cleared' } satisfies DocumentSaveNotice);
}

export function parseDocumentSaveNotice(payload: string): DocumentSaveNotice | undefined {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return undefined;
  }
  const parsed = DocumentSaveNoticeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
