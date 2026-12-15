import assert from 'node:assert/strict';
import type { StoredHeadEntry } from '../../providers.ts';
import type { ConformanceContext } from '../types.ts';
import { pollUntil } from './poll-until.ts';

export async function settledRowContaining(
  ctx: ConformanceContext,
  name: string,
  marker: string,
): Promise<StoredHeadEntry> {
  let settled: StoredHeadEntry | undefined;
  await pollUntil(async () => {
    settled = (await ctx.readStoredHeads()).find((head) => head.name === name);
    if (settled === undefined) return false;
    return settled.content.includes(marker);
  });
  assert.ok(settled, `settling on ${name} returns the row it settled on`);
  return settled;
}
