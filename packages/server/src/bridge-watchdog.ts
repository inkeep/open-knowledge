/**
 * Lives in its own module because precedent #bridge-invariants-enforced(settlement-based-propagation) bans wall-clock SCHEDULING (`setTimeout`,
 * `setInterval`) in `server-observers.ts` — see `noWallClockInBridgeObservers` in `oxlint.config.ts`
 * for the enforced ban.
 */

import {
  type BridgeInvariantSite,
  type BridgeInvariantViolation,
  BridgeInvariantViolationError,
  type BridgeToleranceSignal,
  detectAppliedToleranceClasses,
  emitToleranceFire,
  isParseEquivalentBridge,
  locateBridgeDivergence,
  normalizeBridge,
  PARSE_EQUIVALENCE_TOLERANCE,
  type RespelledMarkupReader,
  toBridgeInvariantLog,
} from '@inkeep/openknowledge-core';
import {
  incrementBridgeInvariantViolations,
  incrementBridgeInvariantViolationsSuppressed,
  incrementBridgeSplitBrainRederivesSuppressed,
  incrementBridgeToleranceApplied,
  incrementObserverAPathBFiresSuppressed,
} from './metrics.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('bridge-watchdog');

const DEFAULT_DEBOUNCE_S = 60;

const lastEmitMs = new Map<string, number>();

const MAX_VIOLATION_RATE_TUPLES = 1024;

const lastToleranceEmitMs = new Map<string, number>();

const lastPathBEmitMs = new Map<string, number>();

export type BridgeSplitBrainSite =
  | 'identity-gate'
  | 'post-merge'
  | 'error-recovery'
  | 'duplication-guard';

const lastSplitBrainEmitMs = new Map<string, number>();

function toleranceRateKey(site: BridgeInvariantSite, cls: BridgeToleranceSignal): string {
  return `${site}::${cls}`;
}

function readDebounceMs(): number {
  const raw = process.env.OK_BRIDGE_VIOLATION_DEBOUNCE_S;
  if (raw === undefined) return DEFAULT_DEBOUNCE_S * 1000;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DEBOUNCE_S * 1000;
  return parsed * 1000;
}

function rateKey(site: BridgeInvariantSite, documentPath: string | undefined): string {
  return `${site}::${documentPath ?? '__nodoc__'}`;
}

export function shouldEmitBridgeInvariantViolation(
  site: BridgeInvariantSite,
  documentPath: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  const key = rateKey(site, documentPath);
  const last = lastEmitMs.get(key);
  const debounceMs = readDebounceMs();
  if (last !== undefined && nowMs - last < debounceMs) return false;
  if (lastEmitMs.size >= MAX_VIOLATION_RATE_TUPLES) {
    for (const [k, lastMs] of lastEmitMs) {
      if (nowMs - lastMs >= debounceMs) lastEmitMs.delete(k);
    }
  }
  lastEmitMs.set(key, nowMs);
  return true;
}

export function shouldEmitBridgeToleranceApplied(
  site: BridgeInvariantSite,
  toleranceClass: BridgeToleranceSignal,
  nowMs: number = Date.now(),
): boolean {
  const key = toleranceRateKey(site, toleranceClass);
  const last = lastToleranceEmitMs.get(key);
  const debounceMs = readDebounceMs();
  if (last !== undefined && nowMs - last < debounceMs) return false;
  lastToleranceEmitMs.set(key, nowMs);
  return true;
}

export function shouldEmitObserverAPathBFired(
  documentPath: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  const key = documentPath ?? '__nodoc__';
  const last = lastPathBEmitMs.get(key);
  const debounceMs = readDebounceMs();
  if (last !== undefined && nowMs - last < debounceMs) return false;
  if (lastPathBEmitMs.size >= MAX_VIOLATION_RATE_TUPLES) {
    for (const [k, lastMs] of lastPathBEmitMs) {
      if (nowMs - lastMs >= debounceMs) lastPathBEmitMs.delete(k);
    }
  }
  lastPathBEmitMs.set(key, nowMs);
  return true;
}

export function emitObserverAPathBFired(documentPath: string | undefined, nowMs?: number): boolean {
  const shouldEmit = shouldEmitObserverAPathBFired(documentPath, nowMs);
  if (!shouldEmit) {
    incrementObserverAPathBFiresSuppressed();
  } else {
    log.debug(
      { documentPath },
      '[bridge-watchdog] Observer A Path B fired (slow-path Y.Text divergence merge)',
    );
  }
  return shouldEmit;
}

export function shouldEmitBridgeSplitBrainRederive(
  site: BridgeSplitBrainSite,
  documentPath: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  const key = `${site}::${documentPath ?? '__nodoc__'}`;
  const last = lastSplitBrainEmitMs.get(key);
  const debounceMs = readDebounceMs();
  if (last !== undefined && nowMs - last < debounceMs) return false;
  if (lastSplitBrainEmitMs.size >= MAX_VIOLATION_RATE_TUPLES) {
    for (const [k, lastMs] of lastSplitBrainEmitMs) {
      if (nowMs - lastMs >= debounceMs) lastSplitBrainEmitMs.delete(k);
    }
  }
  lastSplitBrainEmitMs.set(key, nowMs);
  return true;
}

export function emitBridgeSplitBrainRederive(
  site: BridgeSplitBrainSite,
  documentPath: string | undefined,
  nowMs?: number,
): boolean {
  const shouldEmit = shouldEmitBridgeSplitBrainRederive(site, documentPath, nowMs);
  if (!shouldEmit) {
    incrementBridgeSplitBrainRederivesSuppressed();
  } else {
    log.debug({ site, documentPath }, '[bridge-watchdog] split-brain re-derive detected');
  }
  return shouldEmit;
}

export function __resetBridgeWatchdogForTests(): void {
  lastEmitMs.clear();
  lastToleranceEmitMs.clear();
  lastPathBEmitMs.clear();
  lastSplitBrainEmitMs.clear();
}

export function __getViolationRateTupleCountForTests(): number {
  return lastEmitMs.size;
}

export function __getSplitBrainRateTupleCountForTests(): number {
  return lastSplitBrainEmitMs.size;
}

export function shouldThrowOnBridgeInvariantViolation(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.NODE_ENV === 'test' || env.OK_BRIDGE_THROW_ON_VIOLATION === '1';
}

type ParseEquivalenceFallback =
  | { canonicalizeBody?: undefined; readRespelledMarkup?: undefined }
  | {
      canonicalizeBody: (body: string) => string;
      readRespelledMarkup: RespelledMarkupReader;
    };

type AssertBridgeInvariantOpts = {
  telemetry?: boolean;
  site: BridgeInvariantSite;
  documentPath?: string;
  origin?: unknown;
  nowMs?: number;
  suppressDevThrow?: boolean;
} & ParseEquivalenceFallback;

export function assertBridgeInvariant(
  ytextSnapshot: string,
  fragmentMdSnapshot: string,
  opts: AssertBridgeInvariantOpts,
): boolean {
  const reportTolerated = (classes: readonly BridgeToleranceSignal[]): void => {
    if (opts.telemetry === false) return;
    const emittedClasses = classes.filter((cls) =>
      shouldEmitBridgeToleranceApplied(opts.site, cls, opts.nowMs),
    );
    if (classes.length > 0) {
      emitToleranceFire(classes, ytextSnapshot, fragmentMdSnapshot, opts.documentPath);
    }
    if (emittedClasses.length > 0) {
      log.debug(
        { site: opts.site, documentPath: opts.documentPath, classes: emittedClasses },
        '[bridge-watchdog] tolerance classes applied',
      );
    }
    for (const cls of emittedClasses) {
      incrementBridgeToleranceApplied(cls);
      console.warn(
        JSON.stringify({
          event: 'bridge-tolerance-applied',
          site: opts.site,
          class: cls,
        }),
      );
    }
  };

  const ytextNorm = normalizeBridge(ytextSnapshot);
  const fragNorm = normalizeBridge(fragmentMdSnapshot);
  if (ytextNorm === fragNorm) {
    if (ytextSnapshot !== fragmentMdSnapshot) {
      reportTolerated(detectAppliedToleranceClasses(ytextSnapshot, fragmentMdSnapshot));
    }
    return true;
  }

  if (
    opts.canonicalizeBody &&
    isParseEquivalentBridge(
      ytextSnapshot,
      fragmentMdSnapshot,
      opts.canonicalizeBody,
      opts.readRespelledMarkup,
    )
  ) {
    reportTolerated([
      ...detectAppliedToleranceClasses(ytextSnapshot, fragmentMdSnapshot),
      PARSE_EQUIVALENCE_TOLERANCE,
    ]);
    return true;
  }

  const violation: BridgeInvariantViolation = {
    site: opts.site,
    origin: opts.origin,
    documentPath: opts.documentPath,
    ytextSnapshot,
    fragmentMdSnapshot,
    unifiedDiff: `  ytext: ${ytextNorm.slice(0, 300)}\n  frag:  ${fragNorm.slice(0, 300)}`,
    stack: new Error().stack,
  };

  if (shouldThrowOnBridgeInvariantViolation() && !opts.suppressDevThrow) {
    throw new BridgeInvariantViolationError(violation);
  }

  if (opts.telemetry === false) return false;
  const shouldEmit = shouldEmitBridgeInvariantViolation(opts.site, opts.documentPath, opts.nowMs);
  if (!shouldEmit) {
    incrementBridgeInvariantViolationsSuppressed();
    return false;
  }
  incrementBridgeInvariantViolations();
  const divergence = locateBridgeDivergence(ytextNorm, fragNorm);
  log.warn(
    {
      site: opts.site,
      documentPath: opts.documentPath,
      ytextBytes: ytextSnapshot.length,
      fragmentBytes: fragmentMdSnapshot.length,
      normalizedYtextBytes: ytextNorm.length,
      normalizedFragmentBytes: fragNorm.length,
      firstDivergenceIndex: divergence.index,
      normalizedLine: divergence.normalizedLine,
      normalizedColumn: divergence.normalizedColumn,
      ytextLineKind: divergence.ytextLineKind,
      fragmentLineKind: divergence.fragmentLineKind,
      precedingLineKind: divergence.precedingLineKind,
    },
    `[bridge-watchdog] bridge invariant violation at ${opts.site}${
      opts.documentPath ? ` for '${opts.documentPath}'` : ''
    }`,
  );
  const verbose = process.env.OK_TELEMETRY_VERBOSE === '1';
  console.warn(JSON.stringify(toBridgeInvariantLog(violation, { verbose })));
  return false;
}
