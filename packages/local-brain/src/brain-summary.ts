import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const BrainSummarySchema = z.object({
  version: z.literal(1),
  brainId: z.string(),
  name: z.string(),
  rootPath: z.string(),
  rootIdentity: z.object({
    device: z.string(),
    inode: z.string(),
    volumeUuid: z.string().nullable(),
    birthNs: z.string().nullable(),
  }),
  state: z.enum(['preparing', 'active', 'paused']),
  lastOpenedAtIso: z.iso.datetime().nullable(),
});

export type BrainSummary = z.infer<typeof BrainSummarySchema>;

export function brainSummaryPath(brainDirectory: string): string {
  return join(brainDirectory, 'summary.json');
}

export function readBrainSummary(brainDirectory: string): BrainSummary | null {
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(brainSummaryPath(brainDirectory), 'utf8'));
  } catch {
    return null;
  }
  const parsed = BrainSummarySchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}
