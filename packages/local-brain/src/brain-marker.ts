import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { isProjectRoot, MissingOpenKnowledgeConfigError } from '@inkeep/openknowledge-server';

export function assertOpenKnowledgeBrain(brainDir: string): void {
  if (isProjectRoot(brainDir)) return;
  throw new MissingOpenKnowledgeConfigError(
    existsSync(join(brainDir, OPENKNOWLEDGE_DIR)) ? 'config' : 'openknowledge-dir',
    brainDir,
  );
}
