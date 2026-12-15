import { statSync } from 'node:fs';
import { join } from 'node:path';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core';
import { okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import { expect } from 'vitest';

export async function expectBrainDiagnostics(folder: string, home: string): Promise<void> {
  const file = join(okBrainLogsDir(folder, home), BRAIN_DIAGNOSTIC_FILES.spansCurrent);
  await expect
    .poll(() => statSync(file, { throwIfNoEntry: false })?.size ?? 0, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
}
