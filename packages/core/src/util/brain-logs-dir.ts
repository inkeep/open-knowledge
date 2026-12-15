import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SPAWN_ERROR_LOG } from '../constants/lifecycle.ts';
import { openKnowledgeUserHomeDir } from '../constants/openknowledge-user-home.ts';

export const BRAIN_LOGS_FOLDER = 'brains';

export const EARLIER_PROJECT_LOGS_FOLDER = 'projects';

export function brainLogsKeyForCanonicalPath(brainPath: string): string {
  return createHash('sha256').update(brainPath).digest('hex');
}

export function isBrainLogsKey(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

export function brainSpawnErrorLogPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), SPAWN_ERROR_LOG);
}

function brainLogsKey(brainDir: string): string {
  let brainPath = resolve(brainDir);
  try {
    brainPath = realpathSync.native(brainPath);
  } catch {}
  return brainLogsKeyForCanonicalPath(brainPath);
}

export function okBrainLogsDir(brainDir: string, home?: string): string {
  return join(openKnowledgeUserHomeDir(home), 'logs', BRAIN_LOGS_FOLDER, brainLogsKey(brainDir));
}

export function okEarlierProjectLogsDir(brainDir: string, home?: string): string {
  return join(
    openKnowledgeUserHomeDir(home),
    'logs',
    EARLIER_PROJECT_LOGS_FOLDER,
    brainLogsKey(brainDir),
  );
}

export function earlierProjectLogsPath(brainDir: string, fileName: string, home?: string): string {
  return join(okEarlierProjectLogsDir(brainDir, home), fileName);
}
