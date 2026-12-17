import {
  FOLDER_SYNC_LIMITS,
  type FolderSyncOperationKind,
} from '@inkeep/openknowledge-core/public-api';
import type { FolderSyncRegisteredOperation } from '../storage/folder-sync-store.ts';
import type { FolderSyncManifestProblem } from './manifest.ts';

export type FolderSyncFinalizeRefusal =
  | { readonly kind: 'invalid'; readonly problems: readonly FolderSyncManifestProblem[] }
  | { readonly kind: 'mismatch' };

export type FolderSyncFinalizeVerdict =
  | FolderSyncFinalizeRefusal
  | {
      readonly kind: 'prepared';
      readonly pages: number;
      readonly operations: readonly FolderSyncRegisteredOperation[];
    }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'unsupported'; readonly operations: readonly FolderSyncOperationKind[] }
  | { readonly kind: 'changed' };

export interface FolderSyncFinalizeSnapshot {
  readonly brainId: string;
  readonly principalId: string;
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly batchId: string;
  readonly manifestHash: string;
  readonly pagesReceived: number;
}

export type FolderSyncFinalizeCheck =
  | { readonly kind: 'remembered'; readonly verdict: FolderSyncFinalizeRefusal }
  | { readonly kind: 'joined'; readonly verdict: Promise<FolderSyncFinalizeVerdict> }
  | { readonly kind: 'busy' }
  | {
      readonly kind: 'leading';
      readonly verdict: Promise<FolderSyncFinalizeVerdict>;
      readonly release: () => void;
    };

export interface FolderSyncFinalizeVerification {
  check(
    snapshot: FolderSyncFinalizeSnapshot,
    verify: () => Promise<FolderSyncFinalizeVerdict>,
  ): FolderSyncFinalizeCheck;
}

const WORST_PROBLEM_UNITS =
  2 * FOLDER_SYNC_LIMITS.pathLength + 4 * FOLDER_SYNC_LIMITS.clientIdLength + 512;

const WORST_REFUSAL_BYTES = 2 * FOLDER_SYNC_LIMITS.manifestProblems * WORST_PROBLEM_UNITS;

const REMEMBERED_WORST_REFUSALS = 4;

const MEMORY_BYTES = REMEMBERED_WORST_REFUSALS * WORST_REFUSAL_BYTES;

const ENTRY_OVERHEAD_BYTES = 64;

export const FOLDER_SYNC_CHECK_LEASE_MS = 30_000;

function snapshotKey(snapshot: FolderSyncFinalizeSnapshot): string {
  return JSON.stringify([
    snapshot.brainId,
    snapshot.principalId,
    snapshot.bindingId,
    snapshot.incarnationId,
    snapshot.batchId,
    snapshot.manifestHash,
    snapshot.pagesReceived,
  ]);
}

function refusalBytes(key: string, refusal: FolderSyncFinalizeRefusal): number {
  const units =
    refusal.kind === 'mismatch'
      ? 0
      : refusal.problems.reduce(
          (total, problem) =>
            total +
            problem.rule.length +
            (problem.operationId?.length ?? 0) +
            problem.detail.length,
          0,
        );
  return ENTRY_OVERHEAD_BYTES + 2 * (key.length + units);
}

function isRefusal(verdict: FolderSyncFinalizeVerdict): verdict is FolderSyncFinalizeRefusal {
  return verdict.kind === 'invalid' || verdict.kind === 'mismatch';
}

interface CheckFlight {
  readonly verdict: Promise<FolderSyncFinalizeVerdict>;
  readonly startedAt: number;
}

function leaseRunning(flight: CheckFlight, now: number): boolean {
  return now - flight.startedAt < FOLDER_SYNC_CHECK_LEASE_MS;
}

export interface FolderSyncFinalizeVerificationOptions {
  readonly monotonicNow?: () => number;
}

export function createFolderSyncFinalizeVerification(
  options: FolderSyncFinalizeVerificationOptions = {},
): FolderSyncFinalizeVerification {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const flights = new Map<string, CheckFlight>();
  const remembered = new Map<
    string,
    { readonly refusal: FolderSyncFinalizeRefusal; readonly bytes: number }
  >();
  let rememberedBytes = 0;
  let checking: CheckFlight | undefined;

  const remember = (key: string, refusal: FolderSyncFinalizeRefusal) => {
    const bytes = refusalBytes(key, refusal);
    const previous = remembered.get(key);
    if (previous !== undefined) {
      remembered.delete(key);
      rememberedBytes -= previous.bytes;
    }
    remembered.set(key, { refusal, bytes });
    rememberedBytes += bytes;
    for (const [oldest, entry] of remembered) {
      if (rememberedBytes <= MEMORY_BYTES || oldest === key) break;
      remembered.delete(oldest);
      rememberedBytes -= entry.bytes;
    }
  };

  return {
    check(snapshot, verify) {
      const now = monotonicNow();
      for (const [held, flight] of flights) {
        if (!leaseRunning(flight, now)) flights.delete(held);
      }
      if (checking !== undefined && !leaseRunning(checking, now)) checking = undefined;
      const key = snapshotKey(snapshot);
      const hit = remembered.get(key);
      if (hit !== undefined) {
        remembered.delete(key);
        remembered.set(key, hit);
        return { kind: 'remembered', verdict: hit.refusal };
      }
      const flight = flights.get(key);
      if (flight !== undefined) return { kind: 'joined', verdict: flight.verdict };
      if (checking !== undefined) return { kind: 'busy' };
      const started: CheckFlight = { verdict: verify(), startedAt: now };
      flights.set(key, started);
      checking = started;
      const settle = () => {
        if (checking === started) checking = undefined;
      };
      started.verdict.then((settled) => {
        settle();
        if (isRefusal(settled)) remember(key, settled);
      }, settle);
      return {
        kind: 'leading',
        verdict: started.verdict,
        release: () => {
          if (flights.get(key) === started) flights.delete(key);
        },
      };
    },
  };
}
