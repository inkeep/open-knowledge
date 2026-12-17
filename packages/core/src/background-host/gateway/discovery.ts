import { lstatSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  CloudTokenEndpointError,
  endpointErrorCode,
  privateParent,
} from '../../cloud-token-endpoint.ts';
import { recordOf } from '../../cloud-token-protocol.ts';
import { readMachineId } from '../../machine-id-file.ts';
import { isProcessAlive } from '../../process-alive.ts';
import {
  assessProcessIdentity,
  type ClassifyLockHolderOptions,
  type LockOwnerFields,
  verdictHoldsLock,
} from '../../process-identity.ts';
import type { BackgroundHostPaths } from '../paths.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const GATEWAY_DISCOVERY_VERSION = 1;

const GatewayDiscoverySchema = z.object({
  discoveryVersion: z.literal(GATEWAY_DISCOVERY_VERSION),
  pid: z.number().int().min(2),
  port: z.number().int().min(1).max(65535),
  url: z.string(),
  startedAt: z.string(),
  processStart: z.unknown().optional(),
  machineId: z.string().optional(),
  hostname: z.string().optional(),
  host: z.enum(['app', 'cli']),
  tokenPath: z.string(),
  controlSocket: z.string(),
  runtimeVersion: z.string().optional(),
  channel: z.string().optional(),
  draining: z.boolean().optional(),
});

export type GatewayDiscovery = z.infer<typeof GatewayDiscoverySchema>;

const GatewayStartupRecordSchema = GatewayDiscoverySchema.extend({
  port: z.literal(0),
  url: z.never().optional(),
});

export interface GatewayLockJudgement<Verdict> {
  readonly assess: (
    holder: GatewayDiscovery,
    options?: Pick<ClassifyLockHolderOptions, 'useRecentProcessStart'>,
  ) => { readonly verdict: Verdict };
  readonly holds: (verdict: Verdict) => boolean;
}

export function heldByItsProcess<Verdict>(
  discovery: GatewayDiscovery,
  lock: GatewayLockJudgement<Verdict>,
): boolean {
  return lock.holds(lock.assess(discovery, { useRecentProcessStart: true }).verdict);
}

type GatewayDiscoveryState =
  | { readonly kind: 'host'; readonly discovery: GatewayDiscovery }
  | { readonly kind: 'none' }
  | { readonly kind: 'too-new'; readonly version: number; readonly pid: number };

const NO_HOST: GatewayDiscoveryState = { kind: 'none' };

function loopbackUrl(raw: string, port: number): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && Number(url.port) === port
    );
  } catch {
    return false;
  }
}

type RunFileProblem =
  | { kind: 'missing' }
  | { kind: 'untrusted' }
  | { kind: 'unreadable'; reason: string };

function fileReadProblem(error: unknown): RunFileProblem {
  const code = endpointErrorCode(error);
  if (code === 'ENOENT') return { kind: 'missing' };
  return {
    kind: 'unreadable',
    reason: code || 'unknown filesystem error',
  };
}

function inspectRunFile(home: string, path: string): { kind: 'private' } | RunFileProblem {
  try {
    if (process.platform !== 'win32') privateParent(home, `${dirname(path)}/.`, false);
    const stat = lstatSync(path);
    return stat.isFile() &&
      (process.platform === 'win32' ||
        (stat.uid === process.geteuid?.() && (stat.mode & 0o077) === 0))
      ? { kind: 'private' }
      : { kind: 'untrusted' };
  } catch (error) {
    if (error instanceof CloudTokenEndpointError || !endpointErrorCode(error))
      return { kind: 'untrusted' };
    return fileReadProblem(error);
  }
}

export function trustedRunFile(home: string, path: string): boolean {
  return inspectRunFile(home, path).kind === 'private';
}

export function readRunFileJson(
  home: string,
  path: string,
): { kind: 'read'; value: unknown } | RunFileProblem {
  const inspected = inspectRunFile(home, path);
  if (inspected.kind !== 'private') return inspected;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return fileReadProblem(error);
  }
  try {
    return { kind: 'read', value: JSON.parse(text) };
  } catch {
    return { kind: 'unreadable', reason: 'malformed JSON' };
  }
}

export type DiscoveryReadFailure = { readonly kind: 'read-failure'; readonly message: string };

export function inspectGatewayRecord(
  paths: Pick<BackgroundHostPaths, 'home' | 'discoveryPath' | 'tokenPath'>,
  strict = false,
): GatewayDiscoveryState | DiscoveryReadFailure {
  const read = readRunFileJson(paths.home, paths.discoveryPath);
  const failure = (reason: string): DiscoveryReadFailure => ({
    kind: 'read-failure',
    message: `Could not read discovery record ${paths.discoveryPath}: ${reason}.`,
  });
  if (read.kind === 'untrusted' && strict) return failure('untrusted record');
  if (read.kind === 'missing' || read.kind === 'untrusted') return NO_HOST;
  if (read.kind === 'unreadable') return failure(read.reason);
  const parsed = read.value;
  if (
    recordOf(parsed) &&
    typeof parsed.discoveryVersion === 'number' &&
    parsed.discoveryVersion > GATEWAY_DISCOVERY_VERSION &&
    typeof parsed.pid === 'number' &&
    Number.isInteger(parsed.pid) &&
    parsed.pid > 1
  )
    return isProcessAlive(parsed.pid)
      ? { kind: 'too-new', version: parsed.discoveryVersion, pid: parsed.pid }
      : NO_HOST;
  const result = GatewayDiscoverySchema.safeParse(parsed);
  if (!result.success)
    return GatewayStartupRecordSchema.safeParse(parsed).success
      ? NO_HOST
      : failure('invalid discovery fields');
  const discovery = result.data;
  if (!loopbackUrl(discovery.url, discovery.port))
    return strict ? failure('invalid address') : NO_HOST;
  if (discovery.tokenPath !== paths.tokenPath)
    return strict ? failure('token path mismatch') : NO_HOST;
  return { kind: 'host', discovery };
}

function localOwner(lock: LockOwnerFields): boolean {
  if (typeof lock.machineId !== 'string') return lock.hostname === hostname();
  try {
    return lock.machineId === readMachineId();
  } catch {
    return false;
  }
}

export function inspectGatewayDiscovery(
  paths: Pick<BackgroundHostPaths, 'home' | 'discoveryPath' | 'tokenPath'>,
): GatewayDiscoveryState {
  const record = inspectGatewayRecord(paths);
  if (record.kind === 'read-failure') return NO_HOST;
  if (record.kind !== 'host') return record;
  return verdictHoldsLock(
    assessProcessIdentity(record.discovery, { useRecentProcessStart: true }, localOwner).verdict,
  )
    ? record
    : NO_HOST;
}

export function readGatewayDiscovery(
  paths: Pick<BackgroundHostPaths, 'home' | 'discoveryPath' | 'tokenPath'>,
): GatewayDiscovery | null {
  const state = inspectGatewayDiscovery(paths);
  return state.kind === 'host' ? state.discovery : null;
}
