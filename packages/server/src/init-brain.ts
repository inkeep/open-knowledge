import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot, recordBrainStateFolder } from '@inkeep/openknowledge-core/brain-discovery';
import { tracedMkdirSync } from './fs-traced.ts';
import { assertSafeBrainRoot } from './home-brain-root.ts';

export interface InitContentResult {
  created: string[];
  updated: string[];
  skipped: string[];
}

export function initContent(brainDir: string): InitContentResult {
  assertSafeBrainRoot(brainDir);
  const stateRoot = brainStateRoot(brainDir);
  const configDir = resolve(stateRoot, OPENKNOWLEDGE_DIR);
  const existed = existsSync(configDir);
  tracedMkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (stateRoot !== brainDir) recordBrainStateFolder(brainDir);
  return { created: existed ? [] : [`${OPENKNOWLEDGE_DIR}/`], updated: [], skipped: [] };
}
