import type * as z from 'zod';
import type { BrainSchema, CloudBrainSchema, LocalBrainSchema } from './schemas.ts';

export type Brain = z.output<typeof BrainSchema>;
export type CloudBrain = z.output<typeof CloudBrainSchema>;
export type CloudBrainHandlerOutput = z.input<typeof CloudBrainSchema>;
export type LocalBrain = z.output<typeof LocalBrainSchema>;

export function onlyCloudBrain(brain: Brain): CloudBrain {
  if (brain.kind === 'cloud') return brain;
  if (brain.kind === 'unknown') throw new Error('Unrecognized brain storage.');
  throw new Error(`Brain ${brain.id} is kept on a computer, not in Cloud.`);
}
