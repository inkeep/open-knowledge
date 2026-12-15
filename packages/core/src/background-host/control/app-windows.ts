import { z } from 'zod';
import { AbsolutePathSchema, BrainIdSchema } from './brain-server.ts';

export const APP_WINDOWS_REQUEST = 'app-windows';

const OriginSchema = z
  .string()
  .refine((value) => URL.parse(value)?.origin === value, 'must be an origin');

const AppWindowEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cloud'), origin: OriginSchema, brainId: BrainIdSchema }),
  z.strictObject({ kind: z.literal('local'), path: AbsolutePathSchema }),
]);
export type AppWindowEntry = z.infer<typeof AppWindowEntrySchema>;

export type CloudAppWindowEntry = Extract<AppWindowEntry, { readonly kind: 'cloud' }>;

export const AppWindowsRequestSchema = z.strictObject({
  projects: z.array(AppWindowEntrySchema),
});

export function appWindowKey(entry: AppWindowEntry): string {
  return JSON.stringify(
    entry.kind === 'cloud' ? [entry.kind, entry.origin, entry.brainId] : [entry.kind, entry.path],
  );
}
