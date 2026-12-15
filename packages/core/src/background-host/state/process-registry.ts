import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { endpointErrorCode } from '../../cloud-token-endpoint.ts';
import { readStoredBrainRecord, writeStoredBrainKeys } from '../../stored-brain-keys.ts';
import type { BackgroundHostPaths } from '../paths.ts';
import {
  HOST_PROCESS_KINDS,
  type HostProcessKind,
  readTrusted,
  writePrivate,
} from './host-state.ts';

const ENTRY_PREFIX = 'process-';
const ENTRY_SUFFIX = '.json';

export const HOLD_WAITS = ['git', 'retire'] as const;
export type HoldWait = (typeof HOLD_WAITS)[number];

const REGISTERED_PROCESS_BRAIN_KEYS = { project: 'brain', projectRoot: 'brainRoot' } as const;

function readRegisteredProcessKeys(value: unknown): unknown {
  const read = readStoredBrainRecord(value, REGISTERED_PROCESS_BRAIN_KEYS);
  if (read === undefined) return value;
  return read.kind === 'brain-server' ? { ...read, kind: 'project-server' } : read;
}

const RegisteredProcessFields = z.object({
  pid: z.number().int().positive(),
  kind: z.enum(HOST_PROCESS_KINDS),
  project: z.string().optional(),
  projectRoot: z.string().nullable().optional(),
  lockDir: z.string().optional(),
  hostPid: z.number().int().positive(),
  osStartedAt: z.number().int().nonnegative().nullable(),
  startedAt: z.string(),
  held: z
    .object({
      by: z.number().int().positive(),
      reason: z.string(),
      endManually: z.boolean(),
      wait: z.enum(HOLD_WAITS).optional().catch(undefined),
    })
    .optional(),
});

const RegisteredProcessSchema = z.preprocess(readRegisteredProcessKeys, RegisteredProcessFields);

export interface RegisteredProcess {
  readonly pid: number;
  readonly kind: HostProcessKind;
  readonly project?: string;
  readonly projectRoot?: string | null;
  readonly lockDir?: string;
  readonly hostPid: number;
  readonly osStartedAt: number | null;
  readonly startedAt: string;
  readonly held?: {
    readonly by: number;
    readonly reason: string;
    readonly endManually: boolean;
    readonly wait?: HoldWait;
  };
}

type RegistryPaths = Pick<BackgroundHostPaths, 'home' | 'runDir'>;

export function registeredStartMs(
  start: { readonly startedAtMs: number; readonly clock: 'creation' | 'boot-derived' } | null,
): number | null {
  if (start === null) return null;
  if (start.clock === 'boot-derived') return Math.floor(start.startedAtMs / 1000) * 1000;
  return start.startedAtMs;
}

function entryName(pid: number): string {
  return `${ENTRY_PREFIX}${pid}${ENTRY_SUFFIX}`;
}

export function registerHostProcess(paths: RegistryPaths, entry: RegisteredProcess): void {
  writePrivate(
    paths,
    join(paths.runDir, entryName(entry.pid)),
    writeStoredBrainKeys(entry, REGISTERED_PROCESS_BRAIN_KEYS),
  );
}

export function unregisterHostProcess(paths: RegistryPaths, pid: number): void {
  rmSync(join(paths.runDir, entryName(pid)), { force: true });
}

export function readRegisteredProcesses(
  paths: RegistryPaths,
  warn?: (message: string) => void,
): RegisteredProcess[] {
  return scanRegisteredProcesses(paths, warn).entries;
}

export function scanRegisteredProcesses(paths: RegistryPaths, warn?: (message: string) => void) {
  const issues: string[] = [];
  const report = (issue: string) => {
    issues.push(issue);
    warn?.(issue);
  };
  let names: string[];
  try {
    names = readdirSync(paths.runDir);
  } catch (error) {
    const code = endpointErrorCode(error);
    if (code !== 'ENOENT')
      report(`Process registry ${paths.runDir} could not be read${code ? ` (${code})` : ''}.`);
    return { entries: [], issues };
  }
  const entries: RegisteredProcess[] = [];
  for (const name of names) {
    if (!name.startsWith(ENTRY_PREFIX) || !name.endsWith(ENTRY_SUFFIX)) continue;
    const path = join(paths.runDir, name);
    const entry = readTrusted(paths.home, path, RegisteredProcessSchema, report);
    if (entry === null) continue;
    if (name === entryName(entry.pid)) entries.push(entry);
    else report(`${path} was skipped because its pid does not match its filename`);
  }
  return { entries: entries.sort((a, b) => a.pid - b.pid), issues };
}
