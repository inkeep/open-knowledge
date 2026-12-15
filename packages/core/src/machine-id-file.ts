import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_DIR, RETIRED_HYPHENATED_CONFIG_DIR } from './constants/openknowledge-dir.ts';
import { MACHINE_ID_FILENAME } from './constants/shared-home-entries.ts';

const MACHINE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export function machineIdFilePath(homedirOverride?: string): string {
  return join(homedirOverride ?? homedir(), OPENKNOWLEDGE_DIR, MACHINE_ID_FILENAME);
}

export function retiredMachineIdFilePath(homedirOverride?: string): string {
  return join(homedirOverride ?? homedir(), RETIRED_HYPHENATED_CONFIG_DIR, MACHINE_ID_FILENAME);
}

export function readMachineId(homedirOverride?: string): string | null {
  return (
    readPublishedMachineId(machineIdFilePath(homedirOverride)) ??
    readPublishedMachineId(retiredMachineIdFilePath(homedirOverride))
  );
}

export function readPublishedMachineId(filePath: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  return MACHINE_ID_RE.test(raw) ? raw : null;
}
