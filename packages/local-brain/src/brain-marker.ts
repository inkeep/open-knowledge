import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { OPENKNOWLEDGE_BRAIN_MARKER, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import {
  brainStateRoot,
  hasBrainSettingsCopy,
  hasExternalBrainState,
} from '@inkeep/openknowledge-core/brain-discovery';
import { MissingOpenKnowledgeConfigError } from '@inkeep/openknowledge-server';

export function assertOpenKnowledgeBrain(brainDir: string): void {
  if (hasExternalBrainState(brainDir) || hasBrainSettingsCopy(brainDir)) return;
  if (existsSync(join(brainStateRoot(brainDir), OPENKNOWLEDGE_BRAIN_MARKER))) return;
  throw new MissingOpenKnowledgeConfigError(
    existsSync(join(brainStateRoot(brainDir), OPENKNOWLEDGE_DIR)) ? 'config' : 'openknowledge-dir',
    brainDir,
  );
}
