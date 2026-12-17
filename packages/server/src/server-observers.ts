/**
 * Client observer cross-CRDT write paths are deleted (not gated) — see precedent #single-writer-cross-crdt-sync. Dispatch
 * model (precedent #bridge-invariants-enforced(settlement-based-propagation)): the observers use `doc.on('afterAllTransactions', ...)` — per-drain,
 * not per-transaction, and not a wall-clock `setTimeout` debounce.
 */

import type { LocalTransactionOrigin } from '@hocuspocus/server';
import type {
  BridgeComposition,
  MarkdownManager,
  PmStructuralNode,
  StructuralDivergenceReason,
} from '@inkeep/openknowledge-core';
import {
  addsBlankLines,
  applyFastDiff,
  applyIncrementalDiff,
  BridgeInvariantViolationError,
  BridgeMergeContentLossError,
  bodyEdgeEmpties,
  comparePmStructural,
  composeWithDerivedBody,
  createMergeBoundarySpace,
  createSerializeBlockMemo,
  DUPLICATION_GATE_MIN_LINE_LENGTH,
  docEdgeRunsDiffer,
  documentBodyLineEnding,
  documentSourceBytes,
  findDroppedSourceContentInRange,
  fnv1aDigest,
  fragmentHoldsPendingContent,
  growsPastPageLine,
  isParseEquivalentBridge,
  LEADING_LINE_BREAKS_RE,
  MIN_CARRIED_LEADING_EMPTIES,
  mergeThreeWay,
  normalizeBridge,
  opensWithLineBreak,
  overMultipliedBodyLines,
  parsedBodyOf,
  pendingContentLines,
  prependFrontmatter,
  replaceKeepingCommonEdges,
  spellLineEndings,
  splitDocumentHeadBom,
  splitFmBoundarySlot,
  splitUncarriedDocHead,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { applySourceEdits } from '@inkeep/openknowledge-core/bridge/apply-diff';
import { composesAmbiguously } from '@inkeep/openknowledge-core/bridge/compose';
import type { JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { withPreservedFragmentOnlyState } from './bridge-fragment-only-state.ts';
import { detectApplyArmDrop } from './bridge-loss-detector.ts';
import { attachQuiescenceTracker } from './bridge-quiescence.ts';
import {
  assertBridgeInvariant,
  type BridgeSplitBrainSite,
  emitBridgeSplitBrainRederive,
  emitObserverAPathBFired,
} from './bridge-watchdog.ts';
import { isSystemDoc } from './cc1-broadcast.ts';
import { connectionTraceLinks } from './connection-trace-registry.ts';
import { createDocCanonicalizer } from './doc-canonicalizer.ts';
import { recordFrontmatterEditSurface } from './frontmatter-telemetry.ts';
import {
  LOSS_EVENT_BACKSTOP_TRIP,
  LOSS_EVENT_CHECKPOINT_WRITE,
  LOSS_EVENT_DETECTOR_TRIP,
  LOSS_EVENT_GUARD_DEFER,
  type LossCaptureEventInput,
  type LossCaptureSink,
} from './loss-capture-model.ts';
import {
  computeCapturedSourceSplice,
  computeMapDrivenBodySplice,
  computePublicationLeafSplices,
  createEditorMdastMemo,
  type EditorMdastMemo,
  type SerializedEditorBody,
  serializeEditorBody,
} from './map-driven-splice.ts';
import {
  incrementBridgeMergeContentGrowth,
  incrementBridgeMergeContentLoss,
  incrementBridgeSplitBrainRederives,
  incrementDeriveTimingDeferForceResolved,
  incrementMapDrivenSpliceApplied,
  incrementMapDrivenSpliceFallback,
  incrementMapDrivenSpliceMemoHit,
  incrementMapDrivenSpliceMemoSkip,
  incrementObserverAApplyLoss,
  incrementObserverADuplicationRederives,
  incrementObserverAPathBFires,
  incrementObserverAResidualMergeRuns,
  incrementObserverAResidualMergeSpliceBlockedLossy,
  incrementObserverAResidualMergeSpliceLanded,
  incrementObserverAResidualMergeSpliceUnavailable,
  incrementProducerGuardFires,
  incrementProducerGuardFiresSuppressed,
  incrementReDeriveBackstopTripped,
  incrementServerObserverError,
  incrementServerObserverFire,
  type MapDrivenSpliceFallbackReason,
  type ResidualMergeSpliceUnavailableReason,
  recordSerializeBlockMemoReport,
} from './metrics.ts';
import { createObserverTelemetry, type ObserverTelemetryMode } from './observer-telemetry.ts';
import { type ParseEquivalenceMemo, watchEmbedLookups } from './parse-equivalence-memo.ts';
import {
  type PreDrainController,
  type PreDrainOpInput,
  type PreDrainVerdict,
  planPreDrain,
} from './pre-drain-discriminator.ts';
import { getLogger, LOG_PATH } from './runtime-logger.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

const log = getLogger('server-observers');

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

const totalLength = (parts: readonly string[]): number =>
  parts.reduce((n, part) => n + part.length, 0);

/**
 * Transaction origin for server observer cross-CRDT writes: an object reference per precedent #typed-transaction-origins,
 * because identity matching in `Set.has`, `trackedOrigins` and the bridge watcher's enforcing sets
 * needs the exact ref. `skipStoreHooks` breaks the observer-persistence-watcher feedback loop.
 */
export const OBSERVER_SYNC_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'observer-sync' },
} as const satisfies LocalTransactionOrigin;

/** Compile-time extension of precedent #typed-transaction-origins. */
export type PairedWriteOrigin = LocalTransactionOrigin & {
  readonly context: {
    readonly origin: string;
    readonly paired: true;
  };
};

/** Semantic match (precedent #typed-transaction-origins extension). */
export const isPairedWriteOrigin = (origin: unknown): origin is PairedWriteOrigin => {
  if (origin == null || typeof origin !== 'object') return false;
  const ctx = (origin as { context?: { paired?: boolean } }).context;
  return ctx?.paired === true;
};

const isConnectionOrigin = (origin: unknown): boolean =>
  origin != null &&
  typeof origin === 'object' &&
  (origin as { source?: unknown }).source === 'connection';

export function shouldRethrowBridgeMergeLoss(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'test' || env.OK_RETHROW_BRIDGE_LOSS === '1';
}

export interface ProducerGuardViolationInfo {
  documentPath?: string;
  reason: StructuralDivergenceReason;
  detail: string;
}

export class ProducerGuardViolationError extends Error {
  readonly info: ProducerGuardViolationInfo;
  constructor(info: ProducerGuardViolationInfo) {
    super(
      `Observer-A producer guard: serialize output failed structural legality (${info.reason}: ${info.detail})`,
    );
    this.name = 'ProducerGuardViolationError';
    this.info = info;
  }
}

const PRODUCER_GUARD_DANGER_TYPES = new Set(['jsxComponent', 'table', 'tableCell', 'tableHeader']);

/**
 * Drain-count based, so it stays honest under the no-wall-clock rule (precedent #bridge-invariants-enforced(settlement-based-propagation)): the bound
 * is "how many re-derive drains have been withheld," never elapsed time.
 */
const MAX_DERIVE_TIMING_DEFERS = 8;

/** Drain-count based (never wall-clock, precedent #bridge-invariants-enforced(settlement-based-propagation)). */
const MAX_REDERIVE_ROUNDS = 8;

const MERGE_BOUNDARY_SITE = 'merge-boundary';

function fragmentContainsDangerSpace(node: PmStructuralNode): boolean {
  if (node.type && PRODUCER_GUARD_DANGER_TYPES.has(node.type)) return true;
  if (node.content) {
    for (const child of node.content) {
      if (fragmentContainsDangerSpace(child)) return true;
    }
  }
  return false;
}

function dangerSpaceLocator(node: PmStructuralNode): string {
  const present = new Set<string>();
  const walk = (n: PmStructuralNode): void => {
    if (n.type && PRODUCER_GUARD_DANGER_TYPES.has(n.type)) present.add(n.type);
    if (n.content) for (const child of n.content) walk(child);
  };
  walk(node);
  return [...present].sort().join(',');
}

interface YTextMapDrivenSplice {
  readonly spliceStart: number;
  readonly spliceEnd: number;
  readonly newSlice: string;
  readonly keepsOtherBlockSpelling?: true;
}

interface TryComputeMapDrivenSpliceArgs {
  readonly editorHolds?: (body: string) => boolean;
  readonly currentText: string;
  readonly lastSyncedXmlMd: string;
  readonly mdManager: MarkdownManager;
  readonly documentPath: string | undefined;
  readonly mdastMemo: EditorMdastMemo;
  readonly serializedNewPm: SerializedEditorBody;
  readonly normalizedTarget: string;
  readonly onResidualFallback?: (reason: MapDrivenSpliceFallbackReason) => void;
  readonly telemetry: boolean;
}

let mapDrivenParseErrorWarned = false;

export function __resetMapDrivenParseErrorWarnForTests(): void {
  mapDrivenParseErrorWarned = false;
}

function warnOnceMapDrivenParseError(documentPath: string | undefined, err: unknown): void {
  if (mapDrivenParseErrorWarned) return;
  mapDrivenParseErrorWarned = true;
  log.warn(
    { documentPath: documentPath ?? 'unknown', err: toError(err) },
    `[Server Observer A] Map-driven splice parse/serialize threw (doc: ${documentPath ?? 'unknown'}); drains fall back to the incremental diff (warned once; further failures count in mapDrivenSpliceFallback only)`,
  );
}

let memoComposeFailureWarned = false;

export function __resetMemoComposeFailureWarnForTests(): void {
  memoComposeFailureWarned = false;
}

function warnOnceMemoComposeFailure(documentPath: string | undefined, err: unknown): void {
  if (memoComposeFailureWarned) return;
  memoComposeFailureWarned = true;
  log.warn(
    { documentPath: documentPath ?? 'unknown', err: toError(err) },
    `[Server Observer A] Spliced-body memo composition threw (doc: ${documentPath ?? 'unknown'}); the splice is unaffected and the next drain re-parses (warned once; further failures count in mapDrivenSpliceMemoSkips only)`,
  );
}

function tryComputeMapDrivenSplice(
  args: TryComputeMapDrivenSpliceArgs,
): YTextMapDrivenSplice | null {
  const {
    currentText,
    lastSyncedXmlMd,
    mdManager,
    documentPath,
    mdastMemo,
    serializedNewPm,
    normalizedTarget,
    onResidualFallback,
    telemetry,
  } = args;
  const countsSpliceMetrics = telemetry && onResidualFallback === undefined;
  const countFallback = (reason: MapDrivenSpliceFallbackReason): void => {
    if (onResidualFallback) onResidualFallback(reason);
    else if (telemetry) incrementMapDrivenSpliceFallback(reason);
  };
  const newPmJson = serializedNewPm.json;
  if (currentText !== lastSyncedXmlMd) {
    countFallback('text-mismatch');
    return null;
  }
  if (documentPath !== undefined && isSystemDoc(documentPath)) {
    countFallback('synthetic-doc');
    return null;
  }

  const oldBody = parsedBodyOf(currentText);
  const bodyOffset = currentText.length - oldBody.length;
  const splice = computeMapDrivenBodySplice(oldBody, newPmJson, mdManager, {
    editorHolds: args.editorHolds,
    onFallback: (reason, err) => {
      countFallback(reason);
      if (telemetry && reason === 'parse-error') warnOnceMapDrivenParseError(documentPath, err);
    },
    onMemoHit: () => {
      if (countsSpliceMetrics) incrementMapDrivenSpliceMemoHit();
    },
    onMemoSkip: (reason, err) => {
      if (countsSpliceMetrics) incrementMapDrivenSpliceMemoSkip(reason);
      if (telemetry && reason === 'compose-failed') warnOnceMemoComposeFailure(documentPath, err);
    },
    memo: mdastMemo,
    serializedNewPm,
    reparse: {
      accept: (candidate) =>
        normalizeBridge(
          currentText.slice(0, bodyOffset + candidate.spliceStart) +
            candidate.newSlice +
            currentText.slice(bodyOffset + candidate.spliceEnd),
        ) === normalizedTarget,
      onOutcome: (outcome) => {
        if (telemetry) setActiveSpanAttributes({ 'observer.a.splice.reparse': outcome });
      },
    },
    lineEnding: documentBodyLineEnding(currentText),
  });
  if (!splice) return null;

  return {
    ...splice,
    spliceStart: bodyOffset + splice.spliceStart,
    spliceEnd: bodyOffset + splice.spliceEnd,
  };
}

function paragraphTextEdit(event: Y.YTextEvent) {
  const [block, child] = event.path;
  if (event.path.length !== 2 || typeof block !== 'number' || typeof child !== 'number') return;
  const delta = event.delta;
  let start = 0;
  let removed = 0;
  let inserted = '';
  for (const [index, op] of delta.entries()) {
    if (op.attributes) return;
    if (index === 0 && op.retain !== undefined) start = op.retain;
    else if (op.delete !== undefined && removed === 0) removed = op.delete;
    else if (typeof op.insert === 'string' && inserted === '') inserted = op.insert;
    else return;
  }
  if ((removed === 0 && inserted === '') || /[\r\n]/.test(inserted)) return;
  return { block, child, start, removed, inserted };
}

function editedOnlyByPeers(transactions: readonly Y.Transaction[]): boolean {
  return transactions.every(
    (transaction) =>
      transaction.origin !== OBSERVER_SYNC_ORIGIN && !isPairedWriteOrigin(transaction.origin),
  );
}

function leadingParagraphs(fragment: Y.XmlFragment): Y.XmlElement[] {
  const paragraphs: Y.XmlElement[] = [];
  let child = fragment.firstChild;
  while (child instanceof Y.XmlElement && child.nodeName === 'paragraph' && child.length === 0) {
    paragraphs.push(child);
    child = child.nextSibling;
  }
  return child === null ? [] : paragraphs;
}

interface HeadWitness {
  readonly count: number;
  readonly run: string;
  readonly usual: string;
  readonly exceptions: ReadonlyMap<Y.XmlElement, string> | undefined;
}

export function leadingBreakRun(source: string): string | undefined {
  return LEADING_LINE_BREAKS_RE.exec(splitDocumentHeadBom(parsedBodyOf(source)).source)?.[0];
}

function readHeadWitness(source: string, fragment: Y.XmlFragment): HeadWitness | undefined {
  const run = leadingBreakRun(source);
  if (run === undefined) return;
  const paragraphs = leadingParagraphs(fragment);
  const endings = run.match(/\r?\n/g) ?? [];
  if (endings.length < MIN_CARRIED_LEADING_EMPTIES && paragraphs.length !== endings.length) return;
  const count = paragraphs.length === endings.length ? paragraphs.length : 0;
  const usual = count > 0 && source.includes('\r\n') ? documentBodyLineEnding(source) : '\n';
  const exceptions = endings.flatMap((ending, i): [Y.XmlElement, string][] =>
    count > 0 && ending !== usual ? [[paragraphs[i], ending]] : [],
  );
  return {
    count,
    run,
    usual,
    exceptions: exceptions.length ? new Map(exceptions) : undefined,
  };
}

function applyMapDrivenSplice(
  ytext: Y.Text,
  currentText: string,
  splice: YTextMapDrivenSplice,
): void {
  const removed = currentText.slice(splice.spliceStart, splice.spliceEnd);
  if (
    splice.spliceEnd === currentText.length &&
    removed.endsWith('\n') &&
    splice.newSlice.length > removed.length &&
    splice.newSlice.startsWith(removed) &&
    /\S/.test(removed)
  ) {
    ytext.insert(splice.spliceEnd, splice.newSlice.slice(removed.length));
    return;
  }
  replaceKeepingCommonEdges(ytext, splice.spliceStart, removed, splice.newSlice);
}

const preDrainControllers = new WeakMap<Y.Doc, PreDrainController>();

export function getPreDrainController(doc: Y.Doc): PreDrainController | undefined {
  return preDrainControllers.get(doc);
}

const convergedFragmentWitnesses = new WeakMap<Y.Doc, () => string>();

export function getConvergedFragmentWitness(doc: Y.Doc): string | undefined {
  return convergedFragmentWitnesses.get(doc)?.();
}

const externalEditorRecencies = new WeakMap<Y.Doc, () => number | undefined>();

export function getLastExternalEditorChangeMs(doc: Y.Doc): number | undefined {
  return externalEditorRecencies.get(doc)?.();
}

export type ObservedBridgeState = 'clean' | 'dirty' | 'deferred' | 'failed';

interface BridgeSettlementProbe {
  readonly state: () => ObservedBridgeState;
  readonly clearFailure: (converged: () => boolean) => boolean;
  readonly settlePendingFragment: () => boolean;
  readonly publicationReady: () => boolean;
}

const bridgeSettlementProbes = new WeakMap<Y.Doc, BridgeSettlementProbe>();

export function readObservedBridgeState(doc: Y.Doc): ObservedBridgeState | undefined {
  return bridgeSettlementProbes.get(doc)?.state();
}

export function settlePendingFragmentForPublication(doc: Y.Doc): boolean {
  return bridgeSettlementProbes.get(doc)?.settlePendingFragment() === true;
}

export function isFragmentSettledForPublication(doc: Y.Doc): boolean {
  return bridgeSettlementProbes.get(doc)?.publicationReady() === true;
}

export function clearObservedBridgeFailure(doc: Y.Doc, converged: () => boolean): boolean {
  return bridgeSettlementProbes.get(doc)?.clearFailure(converged) ?? true;
}

type ObserverLoss = Omit<LossCaptureEventInput, 'documentPath' | 'writerId'>;

export type ObserverDispatchKind = 'none' | 'a' | 'b';

type ObserverDispatchHook = (kind: ObserverDispatchKind) => void;

export interface AttachedFragment {
  readonly fragmentBody: string;
  readonly canonicalSource?: { readonly body: string; readonly canonical: string };
}

export interface SetupServerObserversOpts {
  maxMergedSourceBytes?: number;
  doc: Y.Doc;
  xmlFragment: Y.XmlFragment;
  ytext: Y.Text;
  mdManager: MarkdownManager;
  schema: Schema;
  documentPath?: string;
  telemetry?: ObserverTelemetryMode;
  resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  onDispatch?: ObserverDispatchHook;
  mergeThreeWay?: typeof mergeThreeWay;
  deferGuardEnabled?: boolean;
  lossDetectorEnabled?: boolean;
  fixedPointBackstopEnabled?: boolean;
  preDrainEnabled?: boolean;
  lossRing?: LossCaptureSink;
  onDeriveTimingDefer?: (snapshot: { canonicalWitness: string; rawWitness: string }) => void;
  onReDeriveBackstop?: (rounds: number) => void;
  attachedFragment?: AttachedFragment;
  parseEquivalenceMemo?: ParseEquivalenceMemo;
  __testApplyLossInjector?: (ytext: Y.Text) => void;
}

/**
 * Split-brain settlement predicate (the precedent #ytext-is-truth comparison): true when a drain is about to
 * settle with Y.Text and the canonical fragment serialization (`md`) diverged beyond
 * `normalizeBridge` tolerance.
 */
function settlesSplitBrain(
  settledText: string,
  md: string,
  normMdPre?: string,
  normSettledPre?: string,
): boolean {
  return (
    settledText !== md &&
    (normSettledPre ?? normalizeBridge(settledText)) !== (normMdPre ?? normalizeBridge(md))
  );
}

function carrierKind(child: Y.XmlElement | Y.XmlText | Y.XmlHook): string {
  if (child instanceof Y.XmlElement) return child.nodeName;
  if (child instanceof Y.XmlText) return '#text';
  return '#hook';
}

function mintingClientId(child: Y.XmlElement | Y.XmlText | Y.XmlHook): number | undefined {
  return child._item?.id.client;
}

const collapseSpaces = (s: string): string => s.replace(/\s+/g, ' ').trim();

const stripInlineMarkerChars = (s: string): string => s.replace(/[*_~`]+/g, '');

function xmlBareText(s: string): string {
  return collapseSpaces(
    stripInlineMarkerChars(
      s
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&'),
    ),
  );
}

function markdownBareText(line: string): string {
  return collapseSpaces(
    stripInlineMarkerChars(
      line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\\([\\`*_{}[\]()#+\-.!><])/g, '$1'),
    ),
  );
}

export function findRaceDuplicatedSpans(
  xmlFragment: Y.XmlFragment,
  serverClientId: number,
  overMultipliedLines: readonly string[],
): boolean {
  if (overMultipliedLines.length === 0) return false;
  const children = xmlFragment
    .toArray()
    .map((child) => ({ child, bareText: xmlBareText(child.toString()) }));
  for (const line of overMultipliedLines) {
    const bareLine = markdownBareText(line);
    if (bareLine.length < DUPLICATION_GATE_MIN_LINE_LENGTH) continue;
    const serverKinds = new Set<string>();
    const foreignKinds = new Set<string>();
    for (const { child, bareText } of children) {
      if (!bareText.includes(bareLine)) continue;
      const client = mintingClientId(child);
      if (client === undefined) continue;
      if (client === serverClientId) serverKinds.add(carrierKind(child));
      else foreignKinds.add(carrierKind(child));
    }
    for (const s of serverKinds) {
      for (const f of foreignKinds) {
        if (s !== f) return true;
      }
    }
  }
  return false;
}

/** Dispatch (precedent #bridge-invariants-enforced(settlement-based-propagation)): Observer callbacks only flag dirty state. */
export function setupServerObservers(opts: SetupServerObserversOpts): () => void {
  const { doc, xmlFragment, ytext, mdManager, schema } = opts;
  const telemetry = createObserverTelemetry(opts.telemetry);
  const recordObserverLoss = (loss: ObserverLoss): void => {
    if (!telemetry.enabled) return;
    void opts.lossRing?.record({ ...loss, documentPath: opts.documentPath ?? '', writerId: null });
  };

  const handleBridgeMergeLoss = (err: BridgeMergeContentLossError): void => {
    const verbose = process.env.OK_TELEMETRY_VERBOSE === '1';
    telemetry.effect(() =>
      console.warn(
        JSON.stringify({
          ...err.toLog({ verbose }),
          [LOG_PATH]: opts.documentPath ?? null,
          timestamp: new Date().toISOString(),
        }),
      ),
    );
    if (err.info.which === 'growth') telemetry.effect(() => incrementBridgeMergeContentGrowth());
    else if (err.info.which !== 'page-limit')
      telemetry.effect(() => incrementBridgeMergeContentLoss());
    recordObserverLoss({
      event: LOSS_EVENT_DETECTOR_TRIP,
      direction: 'a',
      site: MERGE_BOUNDARY_SITE,
      ...(err.info.which === 'page-limit'
        ? { candidateBytes: err.info.candidateBytes }
        : { lostLen: totalLength(err.info.lostSubstrings) }),
      which: err.info.which,
    });
  };

  const recordSplitBrainRederive = (site: BridgeSplitBrainSite): void => {
    drainDidCorrectiveWork = true;
    pendingSplitBrainRederive = true;
    if (!telemetry.enabled) return;
    try {
      if (emitBridgeSplitBrainRederive(site, opts.documentPath)) {
        incrementBridgeSplitBrainRederives();
        console.warn(
          JSON.stringify({
            event: 'bridge-split-brain-rederive',
            'doc.name': opts.documentPath ?? null,
            site,
          }),
        );
      }
    } catch (telErr) {
      log.warn({ err: telErr }, '[Server Observer A] Split-brain telemetry failed');
    }
  };

  const recordGuardDefer = (pendingLines: readonly string[]): void => {
    void opts.lossRing?.record({
      event: LOSS_EVENT_GUARD_DEFER,
      documentPath: opts.documentPath ?? '',
      writerId: null,
      direction: 'b',
      lostLen: totalLength(pendingLines),
    });
  };

  const detectObserverAApplyLoss = (
    intendedMd: string,
    normIntended: string,
    appliedYText: string,
    normApplied: string,
  ): void => {
    if (opts.lossDetectorEnabled === false) return;
    const dropped = detectApplyArmDrop(intendedMd, normIntended, appliedYText, normApplied);
    if (dropped.length === 0) return;
    telemetry.effect(() => incrementObserverAApplyLoss());
    recordObserverLoss({
      event: LOSS_EVENT_DETECTOR_TRIP,
      direction: 'a',
      site: 'observer-a-apply',
      lostLen: totalLength(dropped),
      digest: fnv1aDigest(dropped.join('\n')),
    });
  };

  const forceResolveExhaustedDefer = (pendingLines: readonly string[]): void => {
    telemetry.effect(() => incrementDeriveTimingDeferForceResolved());
    recordObserverLoss({
      event: LOSS_EVENT_CHECKPOINT_WRITE,
      direction: 'b',
      site: 'derive-timing-exhaustion',
      lostLen: totalLength(pendingLines),
    });
  };

  const tripReDeriveBackstop = (rounds: number): void => {
    bDirectionFrozen = true;
    telemetry.effect(() => incrementReDeriveBackstopTripped());
    opts.onReDeriveBackstop?.(rounds);
    recordObserverLoss({
      event: LOSS_EVENT_BACKSTOP_TRIP,
      direction: 'b',
      site: 'rederive-backstop',
    });
  };

  const textEdits = new WeakMap<Y.Transaction, NonNullable<ReturnType<typeof paragraphTextEdit>>>();
  let lastSyncedCanonicalMd = '';
  let lastSyncedYTextBytes = '';
  let headWitness: HeadWitness | undefined;
  const mdastMemo = createEditorMdastMemo();
  const serializeBlockMemo = createSerializeBlockMemo(
    telemetry.enabled ? recordSerializeBlockMemoReport : undefined,
  );
  let canonicalWitnessCoherent = false;
  let xmlDirty = false;
  let textDirty = false;
  let lastExternalYtextChangeMs = 0;
  let lastExternalEditorChangeMs = 0;

  const deferGuardEnabled = opts.deferGuardEnabled !== false;
  let lastConvergedFragmentMd = '';
  let fragmentMutatedSinceConverge = false;
  let consecutiveDeriveTimingDefers = 0;
  let pendingDuplicationRecovery = false;
  let pendingSplitBrainRederive = false;

  const fixedPointBackstopEnabled = opts.fixedPointBackstopEnabled !== false;
  const preDrainEnabled = opts.preDrainEnabled !== false;
  const REDERIVE_DIGEST_RING = MAX_REDERIVE_ROUNDS;
  const recentSettledDigests: string[] = [];
  let oscillationRun = 0;
  let bDirectionFrozen = false;
  let drainDidCorrectiveWork = false;
  let drainReachedRawFixedPoint = false;
  let drainDeferred = false;
  let drainRefusedMerge = false;

  /**
   * STOP: the Path A/B router strict-compares this witness against
   * `ytext.toString()`, and `mergeThreeWay`'s diverged-branch base must be a
   * true Y.Text ancestor. It must only ever hold a real Y.Text byte
   * snapshot — never assign a serialized/recomposed string here.
   * `recordDivergedAttachBaselines` is the one existing exception; its
   * reason and open follow-ups are recorded under precedent #minimal-crdt-mutation-in-bridges(diff3-dmp-merge).
   */
  const refreshRawWitness = (): void => {
    lastSyncedYTextBytes = ytext.toString();
    headWitness = readHeadWitness(lastSyncedYTextBytes, xmlFragment);
  };

  const refreshYTextWitness = (): void => {
    refreshRawWitness();
    canonicalWitnessCoherent = false;
  };

  const recordSettledBaselines = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    refreshYTextWitness();
    canonicalWitnessCoherent = canonicalMd !== '';
    if (fixedPointBackstopEnabled && canonicalMd !== '' && lastSyncedYTextBytes === canonicalMd) {
      drainReachedRawFixedPoint = true;
    }
  };

  const recordDivergedAttachBaselines = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    lastSyncedYTextBytes = canonicalMd;
    headWitness = undefined;
    canonicalWitnessCoherent = false;
  };

  const refreshCanonicalWitnessOnly = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    canonicalWitnessCoherent = false;
  };

  /**
   * The same-drain Observer B re-derive the caller enqueues then rebuilds the fragment from Y.Text
   * (Y.Text-is-truth, precedent #ytext-is-truth), so the split-brain state converges.
   */
  const recordSplitBrainRecoveryBaselines = (canonicalMd: string): void => {
    lastSyncedCanonicalMd = canonicalMd;
    lastSyncedYTextBytes = ytext.toString();
    headWitness = undefined;
    canonicalWitnessCoherent = true;
  };

  const readCurrentFm = (): string => stripFrontmatter(ytext.toString()).frontmatter;

  const composeDerivedBodyMd = (frontmatter: string, derivedBody: string): BridgeComposition => {
    const { slot } = splitFmBoundarySlot(frontmatter, stripFrontmatter(ytext.toString()).body);
    return composeWithDerivedBody(frontmatter, slot + derivedBody);
  };

  const observerParseOpts =
    opts.resolveEmbed && opts.documentPath
      ? {
          resolveEmbed: opts.resolveEmbed,
          resolveSize: opts.resolveSize,
          sourcePath: opts.documentPath,
        }
      : undefined;

  const embedLookups = watchEmbedLookups(opts);
  const canonicalizeBody = createDocCanonicalizer(mdManager, {
    ...embedLookups.resolvers,
    documentPath: opts.documentPath,
  });
  const readRespelledMarkup = (body: string) => mdManager.readRespelledMarkup(body);

  let memoParseEquivalentLeft = '';
  let memoParseEquivalentRight = '';
  let hasParseEquivalentMemo = false;
  const isRestingParseEquivalent = (
    left: string,
    right: string,
    canonicalize: (body: string) => string = canonicalizeBody,
  ): boolean => {
    if (
      hasParseEquivalentMemo &&
      left === memoParseEquivalentLeft &&
      right === memoParseEquivalentRight
    ) {
      return true;
    }
    const equivalent = isParseEquivalentBridge(left, right, canonicalize, readRespelledMarkup);
    if (equivalent) {
      memoParseEquivalentLeft = left;
      memoParseEquivalentRight = right;
      hasParseEquivalentMemo = true;
    }
    return equivalent;
  };

  const settlesSplitBrainChecked = (
    settledText: string,
    md: string,
    normMdPre?: string,
    normSettledPre?: string,
  ): boolean =>
    settlesSplitBrain(settledText, md, normMdPre, normSettledPre) &&
    !isRestingParseEquivalent(settledText, md);

  try {
    const attached = opts.attachedFragment;
    const initialBody =
      attached?.fragmentBody ??
      mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
    const initialFrontmatter = readCurrentFm();
    const canonicalInit = composeDerivedBodyMd(initialFrontmatter, initialBody).md;
    const attachedCanonical = attached?.canonicalSource;
    const canonicalizeInit =
      attachedCanonical === undefined
        ? canonicalizeBody
        : (body: string) =>
            body === attachedCanonical.body ? attachedCanonical.canonical : canonicalizeBody(body);
    const restingSource = ytext.toString();
    const memo = opts.parseEquivalenceMemo;
    const memoName = opts.documentPath;
    const sourceSplit = stripFrontmatter(restingSource);
    const initSplit = stripFrontmatter(canonicalInit);
    const consultsMemo =
      memo !== undefined &&
      memoName !== undefined &&
      sourceSplit.frontmatter === initSplit.frontmatter &&
      sourceSplit.body !== initSplit.body;
    const remembered = consultsMemo
      ? memo.recall(memoName, restingSource, canonicalInit)
      : undefined;
    let settledAtInit: boolean;
    if (remembered === 'parse-equivalent') {
      memoParseEquivalentLeft = restingSource;
      memoParseEquivalentRight = canonicalInit;
      hasParseEquivalentMemo = true;
      settledAtInit = true;
    } else if (remembered !== undefined) {
      settledAtInit = false;
    } else {
      let canonicalizeAttempted = false;
      let canonicalizeCompleted = false;
      settledAtInit = isRestingParseEquivalent(restingSource, canonicalInit, (body) => {
        canonicalizeAttempted = true;
        const canonical = canonicalizeInit(body);
        canonicalizeCompleted = true;
        return canonical;
      });
      const canonicalizeThrew = canonicalizeAttempted && !canonicalizeCompleted;
      if (consultsMemo && !embedLookups.consulted() && !canonicalizeThrew)
        memo.remember(
          memoName,
          restingSource,
          canonicalInit,
          settledAtInit ? 'parse-equivalent' : 'diverges',
        );
    }
    if (settledAtInit) {
      recordSettledBaselines(canonicalInit);
    } else {
      recordDivergedAttachBaselines(canonicalInit);
    }
    lastConvergedFragmentMd = canonicalInit;
  } catch (err) {
    telemetry.effect(() => incrementServerObserverError('a'));
    telemetry.effect(() =>
      log.warn(
        { err: toError(err) },
        '[Server Observer A] Baseline init failed — starting from empty snapshot',
      ),
    );
    recordSettledBaselines('');
  }

  let lastGuardedBody: string | undefined;
  const PRODUCER_GUARD_LOG_COOLDOWN_MS = 5_000;
  const FRESHNESS_QUIESCENCE_MS = 2_000;
  const guardLogState = new Map<string, { lastMs: number; suppressed: number }>();

  /**
   * Never throws, never corrective-writes (precedent #ytext-is-truth): the drain still persists the bytes
   * as-computed.
   */
  const reportProducerGuardViolation = (
    verdict: Extract<ReturnType<typeof comparePmStructural>, { equivalent: false }>,
    construct: string,
  ): void => {
    if (!telemetry.enabled) return;
    const key = opts.documentPath ?? '__nodoc__';
    const now = Date.now();
    const prev = guardLogState.get(key);
    const throttled = prev !== undefined && now - prev.lastMs < PRODUCER_GUARD_LOG_COOLDOWN_MS;
    if (throttled) {
      prev.suppressed += 1;
      incrementProducerGuardFiresSuppressed();
    } else {
      const suppressedSincePrevious = prev?.suppressed ?? 0;
      guardLogState.set(key, { lastMs: now, suppressed: 0 });
      incrementProducerGuardFires();
      console.warn(
        JSON.stringify({
          event: 'producer-guard-violation',
          [LOG_PATH]: opts.documentPath ?? null,
          reason: verdict.reason,
          construct,
          appliedDegrades: verdict.appliedDegrades,
          suppressedSincePrevious,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  };

  const runProducerGuard = (json: PmStructuralNode, body: string): void => {
    if (body === lastGuardedBody) return;
    lastGuardedBody = body;
    if (!fragmentContainsDangerSpace(json)) return;

    const reparsed = mdManager.parseWithFallback(body, observerParseOpts) as PmStructuralNode;
    const verdict = comparePmStructural(json, reparsed, { rawSourceSide: 'expected' });
    if (verdict.equivalent || verdict.reason !== 'content-loss') return;

    if (shouldRethrowBridgeMergeLoss()) {
      throw new ProducerGuardViolationError({
        documentPath: opts.documentPath,
        reason: verdict.reason,
        detail: verdict.detail,
      });
    }
    reportProducerGuardViolation(verdict, dangerSpaceLocator(json));
  };

  const recordPublicationBaselines = (canonical: string): void => {
    recordSettledBaselines(canonical);
    lastConvergedFragmentMd = canonical;
    fragmentMutatedSinceConverge = false;
    consecutiveDeriveTimingDefers = 0;
  };

  const runObserverASyncImpl = (
    beforePublication: boolean,
    transactions: readonly Y.Transaction[] | undefined,
  ): boolean => {
    try {
      const json = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
      const rawWitnessCoherent = ytext.toString() === lastSyncedYTextBytes;
      const ytextQuiescent = Date.now() - lastExternalYtextChangeMs >= FRESHNESS_QUIESCENCE_MS;
      const freshnessSafe = rawWitnessCoherent && ytextQuiescent;
      const serializedNewPm = serializeEditorBody(
        mdManager,
        json as JSONContent,
        beforePublication
          ? undefined
          : {
              skipFreshnessDerive: !freshnessSafe,
              blockMemo: serializeBlockMemo,
            },
      );
      if (freshnessSafe) runProducerGuard(json as PmStructuralNode, serializedNewPm.body);
      const frontmatter = readCurrentFm();
      const currentText = ytext.toString();
      const canonical = composeDerivedBodyMd(frontmatter, serializedNewPm.body);
      let body = serializedNewPm.body;
      let publicationSplice: YTextMapDrivenSplice | undefined;
      if (beforePublication) {
        if (
          !settlesSplitBrainChecked(currentText, canonical.md) &&
          !addsBlankLines(currentText, canonical.md) &&
          !docEdgeRunsDiffer(currentText, canonical.md)
        ) {
          recordPublicationBaselines(canonical.md);
          return true;
        }
        if (
          !rawWitnessCoherent &&
          (!canonicalWitnessCoherent ||
            settlesSplitBrainChecked(lastSyncedYTextBytes, lastConvergedFragmentMd))
        )
          return false;
        const rawBody = parsedBodyOf(lastSyncedYTextBytes);
        const currentBody = parsedBodyOf(currentText);
        const leafEdits = computePublicationLeafSplices(
          currentBody,
          rawBody,
          serializedNewPm.body,
          mdManager,
        );
        if (leafEdits && leafEdits.splices.length > 0) {
          const offset = currentText.length - currentBody.length;
          const expected = currentText.slice(0, offset) + leafEdits.body;
          doc.transact(() => {
            for (const { spliceStart, spliceEnd, newSlice } of leafEdits.splices.toReversed()) {
              if (spliceEnd > spliceStart)
                ytext.delete(offset + spliceStart, spliceEnd - spliceStart);
              if (newSlice !== '') ytext.insert(offset + spliceStart, newSlice);
            }
            opts.__testApplyLossInjector?.(ytext);
          }, OBSERVER_SYNC_ORIGIN);
          const applied = ytext.toString();
          if (applied !== expected) {
            detectObserverAApplyLoss(
              expected,
              normalizeBridge(expected),
              applied,
              normalizeBridge(applied),
            );
            return false;
          }
          recordPublicationBaselines(canonical.md);
          if (settlesSplitBrainChecked(expected, canonical.md)) {
            textDirty = true;
            recordSplitBrainRederive('post-merge');
          }
          telemetry.effect(() => incrementServerObserverFire('a'));
          return true;
        }
        const splice = computeMapDrivenBodySplice(rawBody, serializedNewPm.json, mdManager, {
          serializedNewPm,
          lineEnding: documentBodyLineEnding(lastSyncedYTextBytes),
          onFallback: (reason, err) => {
            telemetry.effect(() => incrementMapDrivenSpliceFallback(reason));
            if (telemetry.enabled && reason === 'parse-error')
              warnOnceMapDrivenParseError(opts.documentPath, err);
          },
        });
        if (splice) {
          body =
            rawBody.slice(0, splice.spliceStart) +
            splice.newSlice +
            rawBody.slice(splice.spliceEnd);
          const offset = lastSyncedYTextBytes.length - rawBody.length;
          publicationSplice = {
            spliceStart: offset + splice.spliceStart,
            spliceEnd: offset + splice.spliceEnd,
            newSlice: splice.newSlice,
          };
        }
      }
      const composition =
        publicationSplice === undefined ? canonical : composeDerivedBodyMd(frontmatter, body);
      const md = composition.md;

      const settledHead = rawWitnessCoherent ? headWitness : undefined;
      const currentParagraphs = settledHead === undefined ? [] : leadingParagraphs(xmlFragment);
      let retainedHead: string | undefined;
      if (settledHead && settledHead.count > 0) {
        const { exceptions, usual } = settledHead;
        retainedHead = exceptions
          ? currentParagraphs.map((paragraph) => exceptions.get(paragraph) ?? usual).join('')
          : usual.repeat(currentParagraphs.length);
      }
      const changedHeadSpelling = retainedHead !== undefined && retainedHead !== settledHead?.run;
      const edgesDiffer = (): boolean =>
        settledHead === undefined
          ? docEdgeRunsDiffer(currentText, md)
          : changedHeadSpelling ||
            (settledHead.count === 0 && currentParagraphs.length >= MIN_CARRIED_LEADING_EMPTIES) ||
            bodyEdgeEmpties(currentText).trailing !== bodyEdgeEmpties(md).trailing;

      const overMultiplied = overMultipliedBodyLines(
        md,
        currentText,
        DUPLICATION_GATE_MIN_LINE_LENGTH,
      );
      if (
        overMultiplied.length > 0 &&
        findRaceDuplicatedSpans(xmlFragment, doc.clientID, overMultiplied)
      ) {
        if (beforePublication) return false;
        recordDivergedAttachBaselines(md);
        textDirty = true;
        pendingDuplicationRecovery = true;
        recordSplitBrainRederive('duplication-guard');
        telemetry.effect(() => incrementObserverADuplicationRederives());
        telemetry.attributes({ 'observer.a.path': 'gated-duplication-rederive' });
        return false;
      }

      const deriveDeferPending = consecutiveDeriveTimingDefers > 0;
      if (freshnessSafe && !beforePublication) {
        lastConvergedFragmentMd = canonical.md;
        fragmentMutatedSinceConverge = false;
        consecutiveDeriveTimingDefers = 0;
      }

      if (canonicalWitnessCoherent && lastSyncedCanonicalMd === md && !changedHeadSpelling) {
        if (settlesSplitBrainChecked(ytext.toString(), md)) {
          if (beforePublication) return false;
          recordDivergedAttachBaselines(md);
          textDirty = true;
          recordSplitBrainRederive('identity-gate');
          telemetry.attributes({ 'observer.a.path': 'gated-fragment-unchanged-rederive' });
        } else {
          telemetry.attributes({ 'observer.a.path': 'gated-fragment-unchanged' });
        }
        return !beforePublication;
      }

      const normCurrent = normalizeBridge(currentText);
      const normMd = normalizeBridge(md);
      if (normCurrent === normMd && !addsBlankLines(currentText, md) && !edgesDiffer()) {
        telemetry.attributes({
          'observer.a.path': 'gated-in-sync',
          'observer.a.gate_reason': currentText === md ? 'bytes-identical' : 'tolerance-equivalent',
        });
        recordSettledBaselines(canonical.md);
        if (beforePublication) recordPublicationBaselines(canonical.md);
        return true;
      }

      const preMergeBaseline = lastSyncedYTextBytes;
      const ytextInSync = currentText === lastSyncedYTextBytes;
      const residualMergeEligible =
        ytextInSync &&
        canonicalWitnessCoherent &&
        lastSyncedYTextBytes !== lastSyncedCanonicalMd &&
        normCurrent !== normalizeBridge(lastSyncedCanonicalMd);
      telemetry.attributes({
        'observer.a.path': ytextInSync
          ? residualMergeEligible
            ? 'residual-merge'
            : 'path-a'
          : 'path-b',
      });
      const pathBState: { mergedText: string | null } = { mergedText: null };

      const computeSplice = (
        onResidualFallback?: (reason: ResidualMergeSpliceUnavailableReason) => void,
        editorHolds?: (body: string) => boolean,
      ): YTextMapDrivenSplice | null => {
        if (composition.adjusted !== 'none') {
          onResidualFallback?.('composition-adjusted');
          return null;
        }
        if (edgesDiffer()) {
          onResidualFallback?.('doc-edge-runs');
          return null;
        }
        const splice =
          publicationSplice && ytextInSync
            ? publicationSplice
            : tryComputeMapDrivenSplice({
                editorHolds,
                currentText,
                lastSyncedXmlMd: lastSyncedYTextBytes,
                mdManager,
                documentPath: opts.documentPath,
                mdastMemo,
                serializedNewPm,
                normalizedTarget: normMd,
                onResidualFallback,
                telemetry: telemetry.enabled,
              });
        if (splice && settledHead?.exceptions) {
          const rawBody = splitDocumentHeadBom(parsedBodyOf(currentText)).source;
          const headEnd = currentText.length - rawBody.length + settledHead.run.length;
          if (splice.spliceStart < headEnd) {
            const overlap = currentText.slice(splice.spliceStart, headEnd);
            const respelled = spellLineEndings(overlap, documentBodyLineEnding(currentText));
            if (
              splice.spliceEnd < headEnd ||
              LEADING_LINE_BREAKS_RE.exec(overlap)?.[0] !== overlap ||
              !splice.newSlice.startsWith(respelled)
            ) {
              onResidualFallback?.('doc-edge-runs');
              return null;
            }
            return { ...splice, newSlice: overlap + splice.newSlice.slice(respelled.length) };
          }
        }
        return splice;
      };
      let residualSplice = false;
      const landResidualMerge = (merged: string): string => {
        if (!residualMergeEligible || !settlesSplitBrainChecked(merged, md, normMd)) return merged;
        let unavailable: ResidualMergeSpliceUnavailableReason = deriveDeferPending
          ? 'derive-defer-pending'
          : 'not-settled';
        const splice = deriveDeferPending
          ? null
          : computeSplice((reason) => {
              unavailable = reason;
            });
        if (splice !== null) {
          const spliced =
            currentText.slice(0, splice.spliceStart) +
            splice.newSlice +
            currentText.slice(splice.spliceEnd);
          if (!settlesSplitBrainChecked(spliced, md, normMd)) {
            const droppedSourceContent = findDroppedSourceContentInRange(
              lastSyncedCanonicalMd,
              currentText,
              { start: splice.spliceStart, end: splice.spliceEnd },
              splice.newSlice,
            );
            if (droppedSourceContent.length > 0) {
              telemetry.effect(() => incrementObserverAResidualMergeSpliceBlockedLossy());
              telemetry.attributes({
                'observer.a.residual_merge_fallback': 'splice-blocked-lossy',
              });
              return merged;
            }
            residualSplice = true;
            return spliced;
          }
        }
        telemetry.effect(() => incrementObserverAResidualMergeSpliceUnavailable(unavailable));
        telemetry.attributes({
          'observer.a.residual_merge_fallback': 'splice-unavailable',
          'observer.a.residual_merge_fallback_reason': unavailable,
        });
        return merged;
      };

      const spliceComputeStart = performance.now();
      const parseEditor = (body: string): JSONContent =>
        withPreservedFragmentOnlyState(
          xmlFragment,
          schema,
          schema.nodeFromJSON(mdManager.parse(body, observerParseOpts)),
        ).toJSON();
      const ordinarySplice = residualMergeEligible
        ? null
        : computeSplice(
            undefined,
            transactions && editedOnlyByPeers(transactions)
              ? (body) =>
                  JSON.stringify(
                    withPreservedFragmentOnlyState(
                      xmlFragment,
                      schema,
                      schema.nodeFromJSON(mdManager.parse(body, observerParseOpts)),
                    ).toJSON().content,
                  ) === JSON.stringify(json.content)
              : undefined,
          );
      const changed = transactions?.filter((transaction) => transaction.changed.size > 0);
      const textEdit = changed?.length === 1 ? textEdits.get(changed[0]) : undefined;
      const capturedSplice =
        textEdit &&
        (ordinarySplice !== null || residualMergeEligible) &&
        ytextInSync &&
        !deriveDeferPending &&
        !pendingDuplicationRecovery &&
        !pendingSplitBrainRederive &&
        composition.adjusted === 'none' &&
        !edgesDiffer() &&
        (opts.documentPath === undefined || !isSystemDoc(opts.documentPath))
          ? computeCapturedSourceSplice(
              currentText,
              textEdit,
              ordinarySplice,
              serializedNewPm.json,
              canonicalWitnessCoherent ? parsedBodyOf(lastSyncedCanonicalMd) : undefined,
              mdManager,
              parseEditor,
              () => telemetry.attributes({ 'observer.a.captured_splice_declined': 'parse-error' }),
            )
          : null;
      const mapDrivenSplice = capturedSplice ?? ordinarySplice;
      if (mapDrivenSplice) {
        telemetry.attributes({
          'observer.a.path': 'map-driven-splice',
          'observer.a.splice.compute_ms': Math.round(performance.now() - spliceComputeStart),
        });
      }

      let publicationRefused = false;
      const applyTarget = (target: string, ordinary: typeof applyFastDiff): boolean => {
        if (beforePublication && settlesSplitBrainChecked(target, canonical.md)) {
          publicationRefused = true;
          return false;
        }
        (beforePublication ? applySourceEdits : ordinary)(ytext, currentText, target);
        return true;
      };
      doc.transact(() => {
        if (mapDrivenSplice) {
          if (beforePublication) {
            const { spliceStart, spliceEnd, newSlice } = mapDrivenSplice;
            const target =
              currentText.slice(0, spliceStart) + newSlice + currentText.slice(spliceEnd);
            if (!applyTarget(target, applyFastDiff)) return;
          } else {
            applyMapDrivenSplice(ytext, currentText, mapDrivenSplice);
          }
        } else if (ytextInSync && !residualMergeEligible) {
          const { slot } = splitFmBoundarySlot(frontmatter, stripFrontmatter(currentText).body);
          const derivedHead = splitDocumentHeadBom(composition.body.slice(slot.length));
          const derived = derivedHead.source;
          const current = splitUncarriedDocHead(parsedBodyOf(currentText));
          const ending = documentBodyLineEnding(currentText);
          const bom = current.bom || (derivedHead.hadBom ? '\uFEFF' : '');
          let headed: string;
          if (retainedHead === undefined) {
            headed =
              (opensWithLineBreak(derived) ? '' : current.leading) +
              spellLineEndings(derived, ending);
          } else {
            const unadjusted =
              retainedHead +
              spellLineEndings(
                splitDocumentHeadBom(body).source.slice(currentParagraphs.length),
                ending,
              );
            headed =
              composition.adjusted === 'body' &&
              composesAmbiguously(composition.frontmatter, slot + bom + unadjusted)
                ? retainedHead + spellLineEndings(derived, ending)
                : unadjusted;
          }
          const target = composition.frontmatter + slot + bom + headed;
          if (!applyTarget(target, applyIncrementalDiff)) return;
        } else {
          const mergeBase = ytextInSync ? lastSyncedCanonicalMd : preMergeBaseline;
          const boundarySpace = createMergeBoundarySpace(body);
          const projectMerged = (merged: string): string =>
            boundarySpace.unproject(merged, currentText);
          const mergeThreeWayFn = opts.mergeThreeWay ?? mergeThreeWay;
          let mergedText: string;
          let loss: BridgeMergeContentLossError | undefined;
          try {
            mergedText = landResidualMerge(
              projectMerged(
                mergeThreeWayFn(
                  boundarySpace.project(mergeBase),
                  boundarySpace.project(md),
                  boundarySpace.project(currentText),
                ),
              ),
            );
          } catch (mergeErr) {
            if (!(mergeErr instanceof BridgeMergeContentLossError)) throw mergeErr;
            loss = mergeErr;
            mergedText = projectMerged(mergeErr.info.result);
          }
          const limit = opts.maxMergedSourceBytes;
          if (limit !== undefined) {
            const candidateBytes = documentSourceBytes(mergedText);
            if (growsPastPageLine(documentSourceBytes(currentText), candidateBytes, limit)) {
              drainRefusedMerge = true;
              mergedText = currentText;
              if (loss) handleBridgeMergeLoss(loss);
              loss = new BridgeMergeContentLossError({
                baseline: mergeBase,
                userText: md,
                agentText: currentText,
                result: currentText,
                lostSubstrings: [],
                which: 'page-limit',
                candidateBytes,
                side: 'user',
              });
            }
          }
          if (loss) {
            handleBridgeMergeLoss(loss);
            if (shouldRethrowBridgeMergeLoss()) throw loss;
            if (beforePublication) {
              publicationRefused = true;
              return;
            }
          }
          if (!applyTarget(mergedText, applyFastDiff)) return;
          if (residualSplice && !drainRefusedMerge) {
            telemetry.effect(() => incrementObserverAResidualMergeSpliceLanded());
            telemetry.attributes({ 'observer.a.residual_merge_fallback': 'map-driven-splice' });
          }
          pathBState.mergedText = mergedText;
        }
        opts.__testApplyLossInjector?.(ytext);
      }, OBSERVER_SYNC_ORIGIN);
      if (publicationRefused) return false;

      if (mapDrivenSplice) telemetry.effect(() => incrementMapDrivenSpliceApplied());

      const appliedYText = ytext.toString();
      const normApplied = normalizeBridge(appliedYText);
      if (mapDrivenSplice && (capturedSplice || mapDrivenSplice.keepsOtherBlockSpelling)) {
        const splicedText =
          currentText.slice(0, mapDrivenSplice.spliceStart) +
          mapDrivenSplice.newSlice +
          currentText.slice(mapDrivenSplice.spliceEnd);
        detectObserverAApplyLoss(
          splicedText,
          normalizeBridge(splicedText),
          appliedYText,
          normApplied,
        );
      } else if (mapDrivenSplice || (ytextInSync && !residualMergeEligible)) {
        detectObserverAApplyLoss(md, normMd, appliedYText, normApplied);
      }

      const mergedText = pathBState.mergedText;
      if (mergedText !== null) {
        if (ytextInSync) {
          telemetry.effect(() => incrementObserverAResidualMergeRuns());
        } else if (telemetry.enabled && emitObserverAPathBFired(opts.documentPath)) {
          telemetry.effect(() => incrementObserverAPathBFires());
          telemetry.effect(() =>
            console.warn(
              JSON.stringify({
                event: 'observer-a-path-b-fired',
                'doc.name': opts.documentPath ?? null,
                xmlFragmentAdvanced: true,
                ytextDiverged: true,
                mergeBytesChanged: Math.abs(mergedText.length - currentText.length),
              }),
            ),
          );
        }
      }

      telemetry.effect(() => incrementServerObserverFire('a'));
      if (beforePublication) {
        if (settlesSplitBrainChecked(appliedYText, canonical.md)) return false;
        recordPublicationBaselines(canonical.md);
        return true;
      }
      if (drainRefusedMerge) {
        textDirty = true;
        recordSplitBrainRederive('post-merge');
        return true;
      }
      if (mapDrivenSplice?.keepsOtherBlockSpelling) {
        refreshYTextWitness();
        refreshCanonicalWitnessOnly(canonical.md);
      } else {
        recordSettledBaselines(canonical.md);
      }

      if (settlesSplitBrainChecked(appliedYText, md, normMd, normApplied)) {
        if (appliedYText === preMergeBaseline) recordDivergedAttachBaselines(md);
        textDirty = true;
        recordSplitBrainRederive('post-merge');
      }
      return true;
    } catch (err) {
      if (
        err instanceof BridgeMergeContentLossError ||
        err instanceof ProducerGuardViolationError
      ) {
        throw err;
      }
      telemetry.effect(() => incrementServerObserverError('a'));
      telemetry.effect(() => log.error({ err }, '[Server Observer A] Failed to sync tree→text'));
      try {
        const recoveryJson = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
        const recoveryBody = mdManager.serialize(recoveryJson);
        const recoveryMd = composeDerivedBodyMd(readCurrentFm(), recoveryBody).md;
        if (beforePublication) return false;
        if (settlesSplitBrainChecked(ytext.toString(), recoveryMd)) {
          recordSplitBrainRecoveryBaselines(recoveryMd);
          textDirty = true;
          recordSplitBrainRederive('error-recovery');
        } else {
          recordSettledBaselines(recoveryMd);
        }
      } catch (innerErr) {
        telemetry.effect(() =>
          log.warn(
            {
              documentPath: opts.documentPath ?? null,
              originalError: err instanceof Error ? err.message : String(err),
              recoveryError: innerErr instanceof Error ? innerErr.message : String(innerErr),
            },
            '[Server Observer A] Baseline recovery also failed',
          ),
        );
        if (!beforePublication) {
          lastSyncedCanonicalMd = '';
          lastSyncedYTextBytes = '';
          headWitness = undefined;
          canonicalWitnessCoherent = false;
        }
      }
      return false;
    }
  };

  const runObserverASync = (
    beforePublication: boolean,
    transactions: readonly Y.Transaction[] | undefined,
  ): boolean =>
    telemetry.span(
      'observer.runASync',
      { attributes: { 'doc.name': opts.documentPath ?? '' } },
      () => runObserverASyncImpl(beforePublication, transactions),
    );

  const observerA = (events: Y.YEvent<Y.XmlFragment>[], transaction: Y.Transaction) => {
    if (transaction.origin === OBSERVER_SYNC_ORIGIN) return;

    if (isPairedWriteOrigin(transaction.origin)) {
      try {
        const frontmatter = readCurrentFm();
        refreshYTextWitness();
        lastConvergedFragmentMd = lastSyncedYTextBytes;
        fragmentMutatedSinceConverge = false;
        consecutiveDeriveTimingDefers = 0;
        priorFmForTelemetry = frontmatter;
      } catch (err) {
        telemetry.effect(() => incrementServerObserverError('a'));
        telemetry.effect(() =>
          log.warn(
            { err: toError(err) },
            '[Server Observer A] Paired-write baseline refresh failed — falling through to settlement',
          ),
        );
        xmlDirty = true;
      }
      return;
    }

    if (
      events.length === 1 &&
      events[0] instanceof Y.YTextEvent &&
      lastSyncedYTextBytes.includes('<') &&
      lastSyncedYTextBytes.includes('\r\n') &&
      /(?<!\r)\n/.test(lastSyncedYTextBytes)
    ) {
      const edit = paragraphTextEdit(events[0]);
      if (edit) textEdits.set(transaction, edit);
    }
    if (isConnectionOrigin(transaction.origin)) lastExternalEditorChangeMs = Date.now();

    xmlDirty = true;
    fragmentMutatedSinceConverge = true;
  };

  if (xmlFragment.length > 0 && ytext.length === 0) {
    try {
      const json = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
      const body = mdManager.serialize(json);
      const frontmatter = readCurrentFm();
      const md = composeDerivedBodyMd(frontmatter, body).md;
      doc.transact(() => {
        ytext.insert(0, md);
      }, OBSERVER_SYNC_ORIGIN);
      recordSettledBaselines(md);
    } catch (err) {
      telemetry.effect(() => incrementServerObserverError('a'));
      telemetry.effect(() => log.error({ err }, '[Server Observer A] Failed initial sync'));
      recordSettledBaselines('');
    }
  }

  let priorFmForTelemetry = readCurrentFm();
  const runObserverBSyncImpl = (): void => {
    try {
      const md = ytext.toString();

      const { frontmatter, body } = stripFrontmatter(md);
      const { slot: fmBoundarySlot, body: parseBody } = splitFmBoundarySlot(frontmatter, body);

      if (
        !pendingSplitBrainRederive &&
        normalizeBridge(lastSyncedYTextBytes) === normalizeBridge(md) &&
        !docEdgeRunsDiffer(lastSyncedYTextBytes, md) &&
        (headWitness === undefined ||
          headWitness.count === 0 ||
          (leadingBreakRun(md)?.match(/\r?\n/g) ?? []).length === headWitness.count)
      ) {
        if (headWitness !== undefined && headWitness.run !== leadingBreakRun(md)) {
          refreshRawWitness();
        }
        if (priorFmForTelemetry !== frontmatter) {
          telemetry.effect(() => recordFrontmatterEditSurface('source-mode'));
          priorFmForTelemetry = frontmatter;
        }
        if (fixedPointBackstopEnabled && canonicalWitnessCoherent && lastSyncedCanonicalMd === md) {
          drainReachedRawFixedPoint = true;
        }
        return;
      }

      if (bDirectionFrozen && !drainRefusedMerge) {
        telemetry.attributes({ 'observer.b.path': 'backstop-frozen' });
        return;
      }

      if (pendingDuplicationRecovery || drainRefusedMerge) {
        pendingDuplicationRecovery = false;
      } else if (deferGuardEnabled && fragmentMutatedSinceConverge) {
        const freshFragmentBody = mdManager.serialize(
          yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON(),
        );
        const freshFragmentMd = composeDerivedBodyMd(frontmatter, freshFragmentBody).md;
        if (fragmentHoldsPendingContent(freshFragmentMd, md, lastConvergedFragmentMd)) {
          if (consecutiveDeriveTimingDefers >= MAX_DERIVE_TIMING_DEFERS) {
            forceResolveExhaustedDefer(
              pendingContentLines(freshFragmentMd, md, lastConvergedFragmentMd),
            );
            consecutiveDeriveTimingDefers = 0;
            telemetry.attributes({ 'observer.b.path': 'derive-timing-force-resolve' });
          } else {
            consecutiveDeriveTimingDefers += 1;
            xmlDirty = true;
            textDirty = true;
            recordGuardDefer(pendingContentLines(freshFragmentMd, md, lastConvergedFragmentMd));
            opts.onDeriveTimingDefer?.({
              canonicalWitness: lastSyncedCanonicalMd,
              rawWitness: lastSyncedYTextBytes,
            });
            drainDeferred = true;
            telemetry.attributes({ 'observer.b.path': 'derive-timing-defer' });
            return;
          }
        }
      }

      const parsedJson = mdManager.parseWithFallback(parseBody, observerParseOpts);

      const pmNode = schema.nodeFromJSON(parsedJson);

      const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

      doc.transact(() => {
        const meta = { mapping: new Map(), isOMark: new Map() };
        updateYFragment(doc, xmlFragment, derivedNode, meta);
      }, OBSERVER_SYNC_ORIGIN);
      pendingSplitBrainRederive = false;

      if (fixedPointBackstopEnabled) drainDidCorrectiveWork = true;

      if (priorFmForTelemetry !== frontmatter) {
        telemetry.effect(() => recordFrontmatterEditSurface('source-mode'));
        priorFmForTelemetry = frontmatter;
      }

      telemetry.effect(() => incrementServerObserverFire('b'));

      try {
        const canonicalBody = mdManager.serialize(parsedJson);
        const canonicalYText = prependFrontmatter(frontmatter, fmBoundarySlot + canonicalBody);
        assertBridgeInvariant(ytext.toString(), canonicalYText, {
          site: 'observer-b',
          telemetry: telemetry.enabled,
          documentPath: opts.documentPath,
          canonicalizeBody: (b) =>
            b === body ? fmBoundarySlot + canonicalBody : canonicalizeBody(b),
          readRespelledMarkup,
        });
        recordSettledBaselines(canonicalYText);
        lastConvergedFragmentMd = canonicalYText;
        fragmentMutatedSinceConverge = false;
        consecutiveDeriveTimingDefers = 0;
      } catch (reserializeErr) {
        if (reserializeErr instanceof BridgeInvariantViolationError) {
          throw reserializeErr;
        }
        telemetry.effect(() =>
          log.warn(
            { err: reserializeErr },
            '[Server Observer B] Post-sync re-serialization failed — using input body as baseline',
          ),
        );
        recordSettledBaselines(prependFrontmatter(frontmatter, body));
      }
    } catch (err) {
      if (err instanceof BridgeInvariantViolationError) {
        throw err;
      }
      telemetry.effect(() => incrementServerObserverError('b'));
      telemetry.effect(() => log.error({ err }, '[Server Observer B] Failed to sync text→tree'));
      try {
        const postJson = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
        const postBody = mdManager.serialize(postJson);
        const fm = readCurrentFm();
        refreshCanonicalWitnessOnly(composeDerivedBodyMd(fm, postBody).md);
      } catch (innerErr) {
        if (innerErr instanceof BridgeInvariantViolationError) {
          throw innerErr;
        }
        telemetry.effect(() =>
          log.warn({ err: innerErr }, '[Server Observer B] Baseline recovery also failed'),
        );
      }
    }
  };

  const runObserverBSync = (): void => {
    telemetry.span(
      'observer.runBSync',
      { attributes: { 'doc.name': opts.documentPath ?? '' } },
      runObserverBSyncImpl,
    );
  };

  const observerB = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === OBSERVER_SYNC_ORIGIN) return;

    if (isPairedWriteOrigin(transaction.origin)) {
      try {
        const frontmatter = readCurrentFm();
        refreshYTextWitness();
        priorFmForTelemetry = frontmatter;
      } catch (err) {
        telemetry.effect(() => incrementServerObserverError('b'));
        telemetry.effect(() =>
          log.warn(
            { err: toError(err) },
            '[Server Observer B] Paired-write baseline refresh failed — falling through to settlement',
          ),
        );
        textDirty = true;
      }
      return;
    }

    if (isConnectionOrigin(transaction.origin)) lastExternalEditorChangeMs = Date.now();

    lastExternalYtextChangeMs = Date.now();
    textDirty = true;
  };

  let escapedFailure = false;
  let draining = false;
  let transactionsDuringDrain: Y.Transaction[] = [];
  const afterAll = (
    _drained: Y.Doc,
    transactions: Y.Transaction[],
    beforePublication = false,
  ): boolean => {
    if (draining) {
      transactionsDuringDrain.push(...transactions);
      return false;
    }
    draining = true;
    try {
      const settled = dispatchDrain(transactions, beforePublication);
      while (transactionsDuringDrain.some((t) => t.origin !== OBSERVER_SYNC_ORIGIN)) {
        if (beforePublication && !settled) return false;
        const next = transactionsDuringDrain;
        transactionsDuringDrain = [];
        dispatchDrain(next, false);
      }
      return settled;
    } catch (error) {
      escapedFailure = true;
      throw error;
    } finally {
      draining = false;
      transactionsDuringDrain = [];
    }
  };

  const dispatchDrain = (transactions: Y.Transaction[], beforePublication: boolean): boolean => {
    const links = telemetry.enabled ? connectionTraceLinks(transactions) : [];
    return telemetry.span(
      'observer.dispatch',
      { attributes: { 'doc.name': opts.documentPath ?? '' }, ...(links.length > 0 && { links }) },
      (span) => {
        if (!beforePublication && !xmlDirty && !textDirty) {
          span.setAttribute('observer.dispatch', 'none');
          opts.onDispatch?.('none');
          return true;
        }
        if (!beforePublication && transactions.every((t) => t.origin === OBSERVER_SYNC_ORIGIN)) {
          xmlDirty = false;
          textDirty = false;
          span.setAttribute('observer.dispatch', 'none');
          opts.onDispatch?.('none');
          return true;
        }

        drainDidCorrectiveWork = false;
        drainReachedRawFixedPoint = false;
        drainDeferred = false;
        drainRefusedMerge = false;

        const ranA = beforePublication || xmlDirty;
        if (ranA) {
          xmlDirty = false;
          opts.onDispatch?.('a');
          const peerEdits = beforePublication || textDirty ? undefined : transactions;
          if (!runObserverASync(beforePublication, peerEdits) && beforePublication) {
            xmlDirty = fragmentMutatedSinceConverge;
            span.setAttribute('observer.dispatch', 'a');
            return false;
          }
        }
        const ranB = textDirty;
        if (textDirty) {
          textDirty = false;
          opts.onDispatch?.('b');
          runObserverBSync();
        }

        if (fixedPointBackstopEnabled && !drainDeferred) {
          if (drainReachedRawFixedPoint) {
            oscillationRun = 0;
            recentSettledDigests.length = 0;
            bDirectionFrozen = false;
          } else if (drainDidCorrectiveWork && !drainRefusedMerge) {
            const digest = fnv1aDigest(ytext.toString());
            if (recentSettledDigests.includes(digest)) {
              oscillationRun += 1;
              if (oscillationRun >= MAX_REDERIVE_ROUNDS && !bDirectionFrozen) {
                tripReDeriveBackstop(oscillationRun);
              }
            } else {
              oscillationRun = 0;
            }
            recentSettledDigests.push(digest);
            if (recentSettledDigests.length > REDERIVE_DIGEST_RING) recentSettledDigests.shift();
          }
        }

        span.setAttribute(
          'observer.dispatch',
          ranA && ranB ? 'a-then-b' : ranA ? 'a' : ranB ? 'b' : 'none',
        );
        return true;
      },
    );
  };

  xmlFragment.observeDeep(observerA);
  ytext.observe(observerB);
  doc.on('afterAllTransactions', afterAll);
  const detachQuiescence = telemetry.enabled ? attachQuiescenceTracker(doc) : () => {};

  const preDrainController: PreDrainController = {
    preDrain(op: PreDrainOpInput): PreDrainVerdict {
      if (!preDrainEnabled) return { preDrain: false, reason: 'skip-disabled' };
      if (!fragmentMutatedSinceConverge) return { preDrain: false, reason: 'skip-no-pending' };

      try {
        const json = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
        const fullMd = ytext.toString();
        const body = parsedBodyOf(fullMd);
        const fmPrefixLen = fullMd.length - body.length;

        const { preDrain, verdict, splice } = planPreDrain({
          pendingDirty: true,
          body,
          fragmentPmJson: json,
          witnessMatched: fullMd === lastSyncedYTextBytes,
          fmPrefixLen,
          lineEnding: documentBodyLineEnding(fullMd),
          op:
            op.kind === 'agent-undo'
              ? { kind: 'agent-undo', ytext, stackItem: op.stackItem }
              : { kind: 'agent-write', writeKind: op.writeKind },
          mdManager,
        });
        if (!preDrain) return verdict;

        const flushComposition = composeDerivedBodyMd(readCurrentFm(), mdManager.serialize(json));
        if (flushComposition.adjusted !== 'none') {
          return { preDrain: false, reason: 'checkpoint-fm-ambiguous' };
        }

        doc.transact(() => {
          applyMapDrivenSplice(ytext, fullMd, {
            spliceStart: fmPrefixLen + splice.spliceStart,
            spliceEnd: fmPrefixLen + splice.spliceEnd,
            newSlice: splice.newSlice,
          });
        }, OBSERVER_SYNC_ORIGIN);
        const canonicalMd = flushComposition.md;
        recordSettledBaselines(canonicalMd);
        lastConvergedFragmentMd = canonicalMd;
        fragmentMutatedSinceConverge = false;
        consecutiveDeriveTimingDefers = 0;
        return verdict;
      } catch (err) {
        telemetry.effect(() => incrementServerObserverError('a'));
        telemetry.effect(() =>
          log.warn(
            { err: toError(err), documentPath: opts.documentPath },
            '[Server pre-drain] Discrimination threw — routing to the checkpoint floor',
          ),
        );
        return { preDrain: false, reason: 'checkpoint-witness-mismatch' };
      }
    },
  };
  preDrainControllers.set(doc, preDrainController);
  const fragmentHoldsUnconvergedContent = (): boolean => {
    try {
      const body = mdManager.serialize(
        yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON(),
      );
      return fragmentHoldsPendingContent(
        composeDerivedBodyMd(readCurrentFm(), body).md,
        ytext.toString(),
        lastConvergedFragmentMd,
      );
    } catch {
      return true;
    }
  };
  const publicationReady = (): boolean => {
    if (escapedFailure || xmlDirty || textDirty || fragmentMutatedSinceConverge) return false;
    const current = ytext.toString();
    if (current !== lastSyncedYTextBytes) return false;
    try {
      const body = mdManager.serialize(
        yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON(),
      );
      return !settlesSplitBrainChecked(current, composeDerivedBodyMd(readCurrentFm(), body).md);
    } catch (err) {
      telemetry.effect(() =>
        log.warn(
          { err, documentPath: opts.documentPath },
          '[Server Observer A] Publication proof failed',
        ),
      );
      return false;
    }
  };
  bridgeSettlementProbes.set(doc, {
    settlePendingFragment: () => {
      if (escapedFailure) return false;
      if (
        (xmlDirty ||
          textDirty ||
          fragmentMutatedSinceConverge ||
          ytext.toString() !== lastSyncedYTextBytes) &&
        !afterAll(doc, [], true)
      )
        return false;
      return publicationReady();
    },
    publicationReady,
    state: () => {
      if (escapedFailure) return 'failed';
      if (xmlDirty || textDirty) return drainDeferred ? 'deferred' : 'dirty';
      if (fragmentMutatedSinceConverge && fragmentHoldsUnconvergedContent()) return 'dirty';
      return 'clean';
    },
    clearFailure: (converged) => {
      if (!escapedFailure) return true;
      if (!converged()) return false;
      escapedFailure = false;
      return true;
    },
  });
  convergedFragmentWitnesses.set(doc, () => lastConvergedFragmentMd);
  externalEditorRecencies.set(doc, () =>
    lastExternalEditorChangeMs > 0 ? lastExternalEditorChangeMs : undefined,
  );

  return () => {
    detachQuiescence();
    preDrainControllers.delete(doc);
    bridgeSettlementProbes.delete(doc);
    convergedFragmentWitnesses.delete(doc);
    externalEditorRecencies.delete(doc);
    doc.off('afterAllTransactions', afterAll);
    xmlFragment.unobserveDeep(observerA);
    ytext.unobserve(observerB);
  };
}
