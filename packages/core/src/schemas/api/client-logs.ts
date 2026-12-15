import { z } from 'zod';
import {
  RENDERER_LOG_MAX_ENTRIES,
  RENDERER_LOG_MAX_MESSAGE_BYTES,
} from '../../logging/renderer-log.ts';
import { timestampSchema } from '../../public-api/timestamps.ts';

export const ClientLogEntrySchema = z
  .object({
    level: z.enum(['info', 'warn', 'error']),
    message: z.string().max(RENDERER_LOG_MAX_MESSAGE_BYTES),
    event: z.string().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
    loggedAt: timestampSchema('When the tab logged the entry.').optional(),
    sourceId: z.string().optional(),
    lineNumber: z.number().optional(),
  })
  .loose();
export type ClientLogEntry = z.infer<typeof ClientLogEntrySchema>;

export const ClientLogsRequestSchema = z
  .object({
    entries: z.array(ClientLogEntrySchema).max(RENDERER_LOG_MAX_ENTRIES),
    droppedSinceLastFlush: z.number().int().min(0).optional(),
  })
  .loose();
export type ClientLogsRequest = z.infer<typeof ClientLogsRequestSchema>;

export const ClientLogsSuccessSchema = z
  .object({
    accepted: z.number().int().min(0),
  })
  .loose();
export type ClientLogsSuccess = z.infer<typeof ClientLogsSuccessSchema>;
