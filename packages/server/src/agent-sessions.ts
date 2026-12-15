/** Each session creates its own frozen LocalTransactionOrigin at birth (precedent #typed-transaction-origins). */
import type { DirectConnection, Document, Hocuspocus } from '@hocuspocus/server';
import {
  documentSourceBytes,
  evictStaleEntries,
  growsPastPageLine,
  pageGrowthLimitDetail,
  parseFrontmatterYaml,
  prependFrontmatter,
  stripFrontmatter,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core';
import { splitPayloadFrontmatter } from './payload-frontmatter.ts';

export { colorFromSeed } from '@inkeep/openknowledge-core';

import * as Y from 'yjs';
import type { YjsStackItemShape } from './agent-activity.ts';
import { type RawWriterId, UNIDENTIFIED_WRITER_ID } from './agent-id.ts';
import { mayDeriveAppendedTail } from './bridge-appended-tail.ts';
import {
  composeAndWriteRawBody,
  deriveFragmentFromYtext,
  type PrecomputedParse,
  replaceRawBody,
} from './bridge-intake.ts';
import {
  type BridgeDeriveLossReporter,
  DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE,
  type DeriveLossDetectOptions,
} from './bridge-loss-detector.ts';
import { shouldRunPairedIntakeDetection } from './bridge-loss-suppression.ts';
import { type DocumentKindFacts, isSystemDoc, isTextOnlyDoc } from './cc1-broadcast.ts';
import { ConcurrentOverwriteRefusedError } from './concurrent-overwrite-refused-error.ts';
import { ConnectionKeyLedger } from './connection-keys.ts';
import {
  type AgentWriteContentDivergence,
  evaluateContentDivergence,
} from './content-divergence-gate.ts';
import { type DocExtensions, stripDocExtension } from './doc-extensions.ts';
import { FrontmatterMalformedError } from './frontmatter-malformed-error.ts';
import { recordFrontmatterEditSurface } from './frontmatter-telemetry.ts';
import type { MarkdownParseEmbedResolver, PrepareMarkdownParse } from './markdown-parse.ts';
import { incrementAgentSessionEvictions } from './metrics.ts';
import { getLogger } from './runtime-logger.ts';
import {
  getConvergedFragmentWitness,
  getLastExternalEditorChangeMs,
  getPreDrainController,
  type PairedWriteOrigin,
  settlePendingFragmentForPublication,
} from './server-observers.ts';
import type { NamedDocument } from './stage-document.ts';
import type { DocId } from './storage/doc-id.ts';
import {
  type AgentLiveRoute,
  type AgentWriteContext,
  AgentWriteRefusedError,
  DocumentClosingError,
  isStagingRequest,
  type StagedResidentWriter,
} from './storage/providers.ts';
import { getMeter, setActiveSpanAttributes, withSpanSync } from './telemetry-api.ts';
import { writeTextOnlyContent } from './text-only-write.ts';

export type { AgentWriteContentDivergence };

const log = getLogger('agent-sessions');

export interface AgentDirectConnection extends DirectConnection {
  document: Document;
}

/**
 * Agent write origin — typed `PairedWriteOrigin` per precedent #typed-transaction-origins extension; the typed marker
 * carries the `paired: true` field that `isPairedWriteOrigin` reads to gate paired-write
 * transactions.
 */
export const AGENT_WRITE_ORIGIN = {
  source: 'local',
  skipStoreHooks: false,
  context: { origin: 'agent-write', paired: true },
} as const satisfies PairedWriteOrigin;

export { iconFromClientName } from '@inkeep/openknowledge-core';

export type AgentDocumentKinds = Pick<DocExtensions, 'getDocExtension'> & DocumentKindFacts;

function docNameToFile(docExtensions: AgentDocumentKinds, docName: string): string {
  if (docName.endsWith('.md') || docName.endsWith('.mdx')) return docName;
  return `${stripDocExtension(docName)}${docExtensions.getDocExtension(docName)}`;
}

/**
 * Y.Text-is-truth agent write composition (precedent #ytext-is-truth): compose the delta against current
 * Y.Text bytes, then route through the sibling primitive matching the caller's intent. The caller
 * must wrap this in `session.dc.document.transact(fn, session.origin)` (precedent #per-session-actor-identity).
 */
export async function prepareAgentMarkdownParse(
  docExtensions: AgentDocumentKinds,
  document: Document,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
  embedResolver?: MarkdownParseEmbedResolver,
  prepareParse?: PrepareMarkdownParse,
): Promise<PrecomputedParse | undefined> {
  if (isTextOnlyDoc(docExtensions, document.name)) return undefined;
  const composed = composeAgentWrite(
    docExtensions,
    document.name,
    document.getText('source').toString(),
    markdown,
    position,
  );
  if (composed === undefined) return undefined;
  return prepareParse?.(composed.newContent, embedResolver);
}

export interface AgentWriteLossDetect {
  reporter: BridgeDeriveLossReporter;
  writerId: string | null;
}

export const CONCURRENT_REPLACE_WINDOW_MS = 2_000;

class AgentWriteRecency {
  private readonly writes = new WeakMap<Document, Map<RawWriterId, number>>();

  record(document: Document, agentId: RawWriterId, nowMs: number): void {
    this.recentWrites(document, nowMs).set(agentId, nowMs);
  }

  recordEarlier(
    document: Document,
    agentId: RawWriterId,
    writtenAtMs: number,
    nowMs: number,
  ): void {
    const byAgent = this.recentWrites(document, nowMs);
    const held = byAgent.get(agentId);
    if (held === undefined || held < writtenAtMs) byAgent.set(agentId, writtenAtMs);
  }

  private recentWrites(document: Document, nowMs: number): Map<RawWriterId, number> {
    const byAgent = this.writes.get(document) ?? new Map<RawWriterId, number>();
    for (const [writerId, writtenAtMs] of byAgent) {
      if (!isRecent(writtenAtMs, nowMs)) byAgent.delete(writerId);
    }
    this.writes.set(document, byAgent);
    return byAgent;
  }

  hasRecentPeer(document: Document, agentId: RawWriterId | undefined, nowMs: number): boolean {
    const byAgent = this.writes.get(document);
    if (byAgent === undefined) return false;
    for (const [writerId, writtenAtMs] of byAgent) {
      const ageMs = nowMs - writtenAtMs;
      if (Math.abs(ageMs) >= CONCURRENT_REPLACE_WINDOW_MS) {
        byAgent.delete(writerId);
        continue;
      }
      if (writerId !== agentId) return true;
    }
    return false;
  }
}

const agentWriteRecency = new AgentWriteRecency();

function recordAgentWrite(document: Document, writerId: RawWriterId): void {
  agentWriteRecency.record(document, writerId, Date.now());
}

function isRecent(timestampMs: number | undefined, nowMs: number): boolean {
  if (timestampMs === undefined) return false;
  return Math.abs(nowMs - timestampMs) < CONCURRENT_REPLACE_WINDOW_MS;
}

function assertConcurrentReplaceAllowed(
  docExtensions: AgentDocumentKinds,
  document: Document,
  position: 'append' | 'prepend' | 'replace' | 'patch',
  suppliedWriterId: RawWriterId | undefined,
  nowMs: number,
): void {
  if (position !== 'replace') return;
  const recentAgentWrite = agentWriteRecency.hasRecentPeer(document, suppliedWriterId, nowMs);
  const recentEditorWrite = isRecent(
    getLastExternalEditorChangeMs(document as unknown as Y.Doc),
    nowMs,
  );
  if (!recentAgentWrite && !recentEditorWrite) return;
  throw new ConcurrentOverwriteRefusedError(docNameToFile(docExtensions, document.name));
}

export function agentWriteLossDetect(session: {
  bridgeLossReporter?: BridgeDeriveLossReporter;
  agentId: string;
}): AgentWriteLossDetect | undefined {
  return session.bridgeLossReporter
    ? { reporter: session.bridgeLossReporter, writerId: session.agentId }
    : undefined;
}

function intakeLossDetect(
  lossDetect: AgentWriteLossDetect | undefined,
): AgentWriteLossDetect | undefined {
  return shouldRunPairedIntakeDetection(AGENT_WRITE_ORIGIN.context.origin) ? lossDetect : undefined;
}

export function agentWriteLiveRoute(
  docExtensions: AgentDocumentKinds,
  liveDocument: Document,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
  precomputed: PrecomputedParse | undefined,
  lossDetect: AgentWriteLossDetect | undefined,
): AgentLiveRoute | undefined {
  if (
    position !== 'append' ||
    isTextOnlyDoc(docExtensions, liveDocument.name) ||
    precomputed !== undefined ||
    intakeLossDetect(lossDetect) !== undefined
  )
    return undefined;
  const current = liveDocument.getText('source').toString();
  const composed = composeAgentWrite(docExtensions, liveDocument.name, current, markdown, position);
  return composed === undefined || mayDeriveAppendedTail(liveDocument, current, composed.newContent)
    ? 'now'
    : 'next';
}

export function agentWritePreDrain(
  docExtensions: AgentDocumentKinds,
  document: Document,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
): void {
  const controller = getPreDrainController(document as unknown as Y.Doc);
  if (!controller) return;
  const source = document.getText('source').toString();
  if (composeAgentWrite(docExtensions, document.name, source, markdown, position) === undefined)
    return;
  controller.preDrain({ kind: 'agent-write', writeKind: position });
}

export interface StagedAgentWriteContext {
  readonly kind: 'staged';
  readonly document: NamedDocument;
  readonly liveDocument: Document;
  readonly onCommitted: (record: () => void) => void;
}

export function stagedAgentWrite(): {
  readonly target: (
    liveDocument: Document,
    document: NamedDocument,
  ) => Document | StagedAgentWriteContext;
  readonly onCommitted: () => void;
} {
  let recordCommittedWrite: (() => void) | undefined;
  return {
    target: (liveDocument, document) =>
      document === liveDocument
        ? liveDocument
        : {
            kind: 'staged',
            document,
            liveDocument,
            onCommitted: (record) => {
              recordCommittedWrite = record;
            },
          },
    onCommitted: () => {
      recordCommittedWrite?.();
    },
  };
}

export function applyAgentMarkdownWrite(
  docExtensions: AgentDocumentKinds,
  target: Document | StagedAgentWriteContext,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
  embedResolver:
    | {
        resolveEmbed: (basename: string, sourcePath: string) => string | null;
        sourcePath: string;
      }
    | undefined,
  precomputed: PrecomputedParse | undefined,
  lossDetect: AgentWriteLossDetect | undefined,
  suppliedWriterId: RawWriterId | undefined,
  write?: AgentWriteContext,
): AgentWriteContentDivergence | undefined {
  const staged = 'kind' in target ? target : undefined;
  const liveDocument = 'kind' in target ? target.liveDocument : target;
  const document: NamedDocument = staged?.document ?? liveDocument;
  return withSpanSync(
    'agent.applyAgentMarkdownWrite',
    {
      attributes: {
        'doc.name': document.name,
        'agent.write_position': position,
        'agent.markdown.bytes': markdown.length,
      },
    },
    () => {
      const divergence = applyAgentMarkdownWriteInner(
        docExtensions,
        document,
        liveDocument,
        markdown,
        position,
        embedResolver,
        precomputed,
        lossDetect,
        suppliedWriterId,
        staged?.onCommitted,
        write,
      );
      if (divergence !== undefined) {
        setActiveSpanAttributes({
          'agent.content_divergent': true,
          'agent.intended_bytes': divergence.intendedBytes,
          'agent.actual_bytes': divergence.actualBytes,
          'agent.byte_delta': divergence.byteDelta,
          'agent.divergence_type': divergence.divergenceType,
        });
      }
      return divergence;
    },
    isStagingRequest,
  );
}

export function snapshotBlocks(document: Y.Doc): string[] {
  return document
    .getXmlFragment('default')
    .toArray()
    .map((child) => child.toString());
}

type ComposedAgentWrite =
  | { kind: 'text'; newContent: string }
  | { kind: 'markdown'; existingFm: string; finalFm: string; newContent: string };

function composeAgentWrite(
  docExtensions: DocumentKindFacts,
  docName: string,
  currentYText: string,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
): ComposedAgentWrite | undefined {
  return isTextOnlyDoc(docExtensions, docName)
    ? composeTextWrite(currentYText, markdown, position)
    : composeMarkdownWrite(currentYText, markdown, position);
}

function composeTextWrite(
  current: string,
  payload: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
): ComposedAgentWrite | undefined {
  switch (position) {
    case 'replace':
    case 'patch':
      return { kind: 'text', newContent: payload };
    case 'append':
      return payload === '' ? undefined : { kind: 'text', newContent: current + payload };
    case 'prepend':
      return payload === '' ? undefined : { kind: 'text', newContent: payload + current };
  }
}

function composeMarkdownWrite(
  currentYText: string,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
): ComposedAgentWrite | undefined {
  const { frontmatter: existingFm, body: currentBody } = stripFrontmatter(currentYText);
  const { frontmatter: payloadFm, body: payloadBody } =
    position === 'append' || position === 'prepend'
      ? splitPayloadFrontmatter(markdown)
      : stripFrontmatter(markdown);

  if ((position === 'append' || position === 'prepend') && payloadBody === '') {
    return undefined;
  }

  let finalFm: string;
  let newBody: string;
  switch (position) {
    case 'replace':
      finalFm = payloadFm || existingFm;
      newBody = payloadBody;
      break;
    case 'patch':
      finalFm = payloadFm || existingFm;
      newBody = payloadBody;
      break;
    case 'prepend':
      finalFm = existingFm;
      newBody =
        currentBody.length > 0
          ? `${withoutTrailingNewlines(payloadBody)}\n\n${currentBody.replace(/^\n+/, '')}`
          : payloadBody;
      break;
    case 'append':
      finalFm = existingFm;
      newBody =
        currentBody.length > 0
          ? `${withoutTrailingNewlines(currentBody)}\n\n${payloadBody.replace(/^\n+/, '')}`
          : payloadBody;
      break;
  }

  return {
    kind: 'markdown',
    existingFm,
    finalFm,
    newContent: prependFrontmatter(finalFm, newBody),
  };
}

function withoutTrailingNewlines(text: string): string {
  let end = text.length;
  while (text[end - 1] === '\n') end -= 1;
  return text.slice(0, end);
}

function assertComposedFrontmatter(
  docExtensions: AgentDocumentKinds,
  docName: string,
  { existingFm, finalFm, newContent }: Extract<ComposedAgentWrite, { kind: 'markdown' }>,
): boolean {
  if (finalFm !== existingFm) {
    const parsed = parseFrontmatterYaml(unwrapFrontmatterFences(finalFm));
    if (parsed.map === null) {
      throw new FrontmatterMalformedError({
        file: docNameToFile(docExtensions, docName),
        parseError: parsed.parseError ?? 'unknown YAML parse error',
      });
    }
    return true;
  }
  if (finalFm === '' && stripFrontmatter(newContent).frontmatter !== '') {
    throw new FrontmatterMalformedError({
      file: docNameToFile(docExtensions, docName),
      parseError:
        "the payload's leading `---` fence pair would land at byte 0, where the composed document re-reads it as the frontmatter region instead of body",
      refusalClass: 'byte-0-promotion',
      hint: 'Start the payload with a blank line so the fence pair cannot open the document, or use `***` / `___` for the thematic break.',
    });
  }
  return false;
}

function applyAgentMarkdownWriteInner(
  docExtensions: AgentDocumentKinds,
  document: NamedDocument,
  liveDocument: Document,
  markdown: string,
  position: 'append' | 'prepend' | 'replace' | 'patch',
  embedResolver?: {
    resolveEmbed: (basename: string, sourcePath: string) => string | null;
    sourcePath: string;
  },
  precomputed?: PrecomputedParse,
  lossDetect?: AgentWriteLossDetect,
  suppliedWriterId?: RawWriterId,
  onCommitted?: (record: () => void) => void,
  write?: AgentWriteContext,
): AgentWriteContentDivergence | undefined {
  try {
    const ytext = document.getText('source');
    const currentYText = ytext.toString();
    const composed = composeAgentWrite(
      docExtensions,
      document.name,
      currentYText,
      markdown,
      position,
    );
    if (composed === undefined) {
      return;
    }
    const { newContent } = composed;

    const detecting = intakeLossDetect(lossDetect);
    const detect: DeriveLossDetectOptions | undefined = detecting
      ? {
          report: (obs) =>
            detecting.reporter(
              document.name,
              obs,
              detecting.writerId,
              DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE,
            ),
          baselineFullMd: currentYText,
        }
      : undefined;

    const frontmatterEdited =
      composed.kind === 'markdown' &&
      assertComposedFrontmatter(docExtensions, document.name, composed);

    assertConcurrentReplaceAllowed(
      docExtensions,
      liveDocument,
      position,
      suppliedWriterId,
      Date.now(),
    );
    if (composed.kind === 'text') {
      write?.admit(newContent, 'unbounded');
      writeTextOnlyContent(document, newContent);
    } else if (position === 'replace') {
      write?.admit(newContent, 'unbounded');
      replaceRawBody(document, newContent, embedResolver, precomputed, detect);
    } else {
      composeAndWriteRawBody(
        document,
        newContent,
        'agent',
        embedResolver,
        precomputed,
        detect,
        liveDocument,
        write,
      );
    }
    if (frontmatterEdited) recordFrontmatterEditSurface('mcp-write');

    const actualYText = document.getText('source').toString();
    if (suppliedWriterId !== undefined && actualYText !== currentYText) {
      const record = () => recordAgentWrite(liveDocument, suppliedWriterId);
      if (onCommitted) onCommitted(record);
      else record();
    }
    const divergence = evaluateContentDivergence(actualYText, newContent, position);
    log.debug(
      {
        docName: document.name,
        position,
        markdownBytes: markdown.length,
        divergent: divergence !== undefined,
      },
      '[agent-write] applied agent markdown write',
    );
    return divergence;
  } catch (err) {
    if (
      !(err instanceof FrontmatterMalformedError) &&
      !(err instanceof ConcurrentOverwriteRefusedError) &&
      !(err instanceof AgentWriteRefusedError) &&
      !isStagingRequest(err)
    ) {
      log.error(
        { err, docName: document.name, position, markdownLen: markdown.length },
        `[applyAgentMarkdownWrite] failed for '${document.name}'`,
      );
    }
    throw err;
  }
}

export type AgentUndoSteps = number | 'all';

export interface AgentUndoResult {
  readonly undone: boolean;
  readonly undoneSteps: number;
}

/**
 * Y.Text-is-truth agent undo, the only sanctioned server-side undo write surface: bridged documents
 * derive XmlFragment from the post-undo Y.Text and text-only documents leave it empty (precedent #ytext-is-truth).
 */
export function applyAgentUndo(
  docExtensions: AgentDocumentKinds,
  session: SessionRecord,
  steps: AgentUndoSteps,
  embedResolver?: {
    resolveEmbed: (basename: string, sourcePath: string) => string | null;
    sourcePath: string;
  },
  growthLine?: number,
): AgentUndoResult {
  return withSpanSync(
    'agent.applyAgentUndo',
    {
      attributes: {
        'doc.name': session.dc.document.name,
        'agent.undo_steps': String(steps),
      },
    },
    () => {
      const result = applyAgentUndoInner(docExtensions, session, steps, embedResolver, growthLine);
      setActiveSpanAttributes({
        'agent.undo_effective': result.undone,
        'agent.undo_steps_applied': result.undoneSteps,
      });
      return result;
    },
  );
}

const UNCAPTURED_WRITE_AFTER_FRAME = Symbol('uncaptured-write-after-frame');

function undoFrameCount(um: Y.UndoManager, steps: AgentUndoSteps): number {
  const { undoStack } = um;
  if (steps === 'all') return undoStack.length;
  const requested = Math.min(Math.max(0, steps), undoStack.length);
  for (let i = 0; i < requested; i++) {
    if (undoStack[undoStack.length - i - 1].meta.has(UNCAPTURED_WRITE_AFTER_FRAME)) return i;
  }
  return requested;
}

const UNDO_PREVIEW_ORIGIN = { context: { origin: 'agent-undo-preview' } } as const;

function previewUndoSource(session: SessionRecord, frames: number): string {
  const live = session.dc.document;
  const preview = new Y.Doc({ gc: false });
  let undoManager: Y.UndoManager | undefined;
  try {
    Y.applyUpdate(preview, Y.encodeStateAsUpdate(live));
    preview.transact((transaction) => {
      for (const structs of live.store.clients.values())
        for (const struct of structs) {
          if (!(struct instanceof Y.Item) || struct.redone === null) continue;
          const { client, clock } = struct.id;
          const item = Y.getItemCleanStart(transaction, struct.id);
          Y.getItemCleanEnd(
            transaction,
            preview.store,
            Y.createID(client, clock + struct.length - 1),
          );
          item.redone = struct.redone;
        }
    });
    const previewing = new Y.UndoManager(
      [preview.getText('source'), preview.getMap('agent-flash')],
      { ignoreRemoteMapChanges: true },
    );
    undoManager = previewing;
    previewing.undoStack = session.um.undoStack.slice(-frames);
    preview.transact(() => {
      for (let i = 0; i < frames && previewing.undoStack.length > 0; i++) previewing.undo();
    }, UNDO_PREVIEW_ORIGIN);
    return preview.getText('source').toString();
  } finally {
    undoManager?.destroy();
    preview.destroy();
  }
}

function refuseUndoPastLine(session: SessionRecord, frames: number, line: number): void {
  if (frames === 0 || session.um.undoStack.length === 0) return;
  const before = documentSourceBytes(session.dc.document.getText('source').toString());
  const after = documentSourceBytes(previewUndoSource(session, frames));
  if (!growsPastPageLine(before, after, line)) return;
  throw new AgentWriteRefusedError('document-too-large', pageGrowthLimitDetail(after, line), {
    bytes: after,
    limit: line,
  });
}

function popUndoFrames(um: Y.UndoManager, frames: number): number {
  const history = um.undoStack;
  const selected = history.splice(history.length - frames);
  um.undoStack = selected;
  let applied = 0;
  try {
    while (selected.length > 0 && um.undo() !== null) applied += 1;
  } finally {
    for (const item of selected) history.push(item);
    um.undoStack = history;
  }
  return applied;
}

function applyAgentUndoInner(
  docExtensions: DocumentKindFacts,
  session: SessionRecord,
  steps: AgentUndoSteps,
  embedResolver?: {
    resolveEmbed: (basename: string, sourcePath: string) => string | null;
    sourcePath: string;
  },
  growthLine?: number,
): AgentUndoResult {
  const { dc, um, undoOrigin } = session;
  const document = dc.document;

  const framesToPop = undoFrameCount(um, steps);
  if (framesToPop === 0) return { undone: false, undoneSteps: 0 };

  if (framesToPop === 1 && um.undoStack.length > 0) {
    getPreDrainController(document as unknown as Y.Doc)?.preDrain({
      kind: 'agent-undo',
      stackItem: um.undoStack[um.undoStack.length - 1] as unknown as YjsStackItemShape,
    });
  }
  if (growthLine !== undefined) refuseUndoPastLine(session, framesToPop, growthLine);

  let undone = false;
  let undoneSteps = 0;
  const reporter = session.bridgeLossReporter;
  const detect: DeriveLossDetectOptions | undefined =
    reporter && shouldRunPairedIntakeDetection(undoOrigin.context.origin)
      ? {
          report: (obs) => reporter(session.docName, obs, session.agentId),
          baselineFullMd: document.getText('source').toString(),
        }
      : undefined;
  document.transact((transaction) => {
    undoneSteps = popUndoFrames(um, framesToPop);
    const changed: ReadonlyMap<unknown, unknown> = transaction.changed;
    const activity = document.getMap('agent-flash');
    if (changed.has(activity)) evictStaleEntries(activity);
    undone = changed.has(document.getText('source'));
    if (undone) {
      um.stopCapturing();
      if (!isTextOnlyDoc(docExtensions, session.docName))
        deriveFragmentFromYtext(document, embedResolver, detect);
    }
  }, undoOrigin);

  if (!undone && steps === 1) {
    um.stopCapturing();
    um.undoStack.at(-1)?.meta.set(UNCAPTURED_WRITE_AFTER_FRAME, true);
  }
  log.debug(
    {
      docName: session.docName,
      agentId: session.agentId,
      steps,
      framesToPop,
      undoneSteps,
      undone,
    },
    '[agent-session] applied agent undo',
  );
  return { undone, undoneSteps };
}

export type AgentSessionOperationAcquirer = (
  docName: string,
  agentId?: string,
  identity?: AgentSessionIdentity,
  expectedResident?: Document,
) => Promise<SessionRecord>;

export interface AgentSessionIdentity {
  displayName: string;
  colorSeed: string;
  clientName?: string;
  principalId?: string;
}

interface SessionRecord {
  dc: AgentDirectConnection;
  origin: PairedWriteOrigin;
  undoOrigin: PairedWriteOrigin;
  um: Y.UndoManager;
  agentId: string;
  docName: string;
  bridgeLossReporter?: BridgeDeriveLossReporter;
  lastUsedAt: number;
}

/** Create a frozen per-session PairedWriteOrigin (precedent #per-session-actor-identity(frozen-session-origin)). */
function createSessionOrigin(
  sessionId: string,
  agentType?: string,
  principalId?: string,
  displayName?: string,
  colorSeed?: string,
): PairedWriteOrigin {
  // precedent #typed-transaction-origins: typed transaction origin object (not string).
  const context: Record<string, unknown> & { origin: string; paired: true } = {
    origin: 'agent-write',
    paired: true as const,
    session_id: sessionId,
  };
  if (agentType !== undefined) context.agent_type = agentType;
  if (principalId !== undefined) context.principal = principalId;
  if (displayName !== undefined) context.display_name = displayName;
  if (colorSeed !== undefined) context.color_seed = colorSeed;
  Object.freeze(context);
  const origin: PairedWriteOrigin = {
    source: 'local',
    skipStoreHooks: false,
    context,
  };
  Object.freeze(origin);
  return origin;
}

function createUndoOrigin(sessionId: string, agentType?: string): PairedWriteOrigin {
  // precedent #typed-transaction-origins: typed transaction origin; paired: true so observers short-circuit.
  const context: Record<string, unknown> & { origin: string; paired: true } = {
    origin: 'agent-undo',
    paired: true as const,
    session_id: sessionId,
  };
  if (agentType !== undefined) context.agent_type = agentType;
  Object.freeze(context);
  const origin: PairedWriteOrigin = {
    source: 'local',
    skipStoreHooks: false,
    context,
  };
  Object.freeze(origin);
  return origin;
}

export const MAX_AGENT_SESSIONS = 256;

const MAX_LINKED_PRESENCE_KEYS = 4096;

const MAX_SESSIONS_PER_PRESENCE_KEY = 16;

export const MIN_EVICTABLE_IDLE_MS = 5_000;

export type AgentSessionIdleReleaseSchedule = 'timer' | 'on-demand';

export class AgentSessionCapacityError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Maximum agent session count reached (${limit})`);
    this.name = 'AgentSessionCapacityError';
    this.limit = limit;
  }
}

export { DocumentClosingError };

let _evictionCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;
function evictionCounter(): ReturnType<ReturnType<typeof getMeter>['createCounter']> {
  _evictionCounter ||= getMeter().createCounter('ok.sessions.evictions_total', {
    description:
      'Agent sessions evicted (LRU-idle) under capacity pressure to admit a new session. Sustained growth means the working set exceeds the cap.',
    unit: '{sessions}',
  });
  return _evictionCounter;
}

let _idleReleaseCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;
function idleReleaseCounter(): ReturnType<ReturnType<typeof getMeter>['createCounter']> {
  _idleReleaseCounter ||= getMeter().createCounter('ok.sessions.idle_releases_total', {
    description:
      'Agent sessions closed by the idle sweep after sitting idle past the release window, which lets their documents unload (source sweep).',
    unit: '{sessions}',
  });
  return _idleReleaseCounter;
}

let _ledgerEvictedConnectionsCounter: ReturnType<
  ReturnType<typeof getMeter>['createCounter']
> | null = null;
function ledgerEvictedConnectionsCounter(): ReturnType<
  ReturnType<typeof getMeter>['createCounter']
> {
  _ledgerEvictedConnectionsCounter ||= getMeter().createCounter(
    'ok.sessions.connection_ledger_evicted_connections_total',
    {
      description:
        'Connections with no live keepalive that aged out of the full connection ledger. A keepalive grace cleanup for such a connection closes none of the sessions it recorded.',
      unit: '{connections}',
    },
  );
  return _ledgerEvictedConnectionsCounter;
}

let _ledgerDroppedKeysCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null =
  null;
function ledgerDroppedKeysCounter(): ReturnType<ReturnType<typeof getMeter>['createCounter']> {
  _ledgerDroppedKeysCounter ||= getMeter().createCounter(
    'ok.sessions.connection_ledger_dropped_keys_total',
    {
      description:
        "Recorded session and presence keys a connection dropped past its per-connection bound. That connection's keepalive grace cleanup leaves those keys open.",
      unit: '{keys}',
    },
  );
  return _ledgerDroppedKeysCounter;
}

export class AgentSessionManager {
  private connectionLedger: ConnectionKeyLedger | undefined;
  private readonly maxRecordedConnections: number | undefined;
  private sessions = new Map<string, SessionRecord>();
  private pendingSessions = new Map<string, Promise<SessionRecord>>();
  private readonly stagedPublications = new Map<string, Set<Promise<void>>>();
  private readonly reservedSlots = new Map<string, number>();
  private readonly closing = new Map<
    SessionRecord,
    { key: string; document: Document; closed: Promise<void> }
  >();
  private readonly closingDocuments = new Map<string, number>();
  private readonly attachWaiters = new Map<string, Set<() => void>>();
  private readonly pendingOperations = new Map<string, number>();
  private readonly sessionOperations = new WeakMap<SessionRecord, number>();
  private hocuspocus: Hocuspocus;
  private readonly maxSessions: number;
  private readonly minEvictableIdleMs: number;
  private readonly idleReleaseMs: number | undefined;
  private readonly idleReleaseSchedule: AgentSessionIdleReleaseSchedule;
  private idleReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  private idleSweep: Promise<void> | undefined;
  private bridgeLossReporter?: BridgeDeriveLossReporter;
  private readonly assertDocumentScope?: (docName: string) => void;
  private readonly admitsDocument?: (document: Document, docName: string) => boolean;
  private readonly retiredSessions = new Set<SessionRecord>();
  private readonly presenceSessions = new Map<string, Set<string>>();
  private readonly freshAgentCreates = new Map<DocId, Map<RawWriterId, number>>();
  private evictions = 0;
  private idleReleases = 0;

  constructor(
    hocuspocus: Hocuspocus,
    options: {
      maxSessions?: number;
      minEvictableIdleMs?: number;
      idleReleaseMs?: number;
      idleReleaseSchedule?: AgentSessionIdleReleaseSchedule;
      bridgeLossReporter?: BridgeDeriveLossReporter;
      assertDocumentScope?: (docName: string) => void;
      maxRecordedConnections?: number;
      admitsDocument?: (document: Document, docName: string) => boolean;
    } = {},
  ) {
    this.maxRecordedConnections = options.maxRecordedConnections;
    this.hocuspocus = hocuspocus;
    this.maxSessions = options.maxSessions ?? MAX_AGENT_SESSIONS;
    this.minEvictableIdleMs = options.minEvictableIdleMs ?? MIN_EVICTABLE_IDLE_MS;
    if (
      options.idleReleaseMs !== undefined &&
      (!Number.isSafeInteger(options.idleReleaseMs) || options.idleReleaseMs < 1)
    )
      throw new Error('idleReleaseMs must be a positive safe integer.');
    this.idleReleaseMs = options.idleReleaseMs;
    this.idleReleaseSchedule = options.idleReleaseSchedule ?? 'timer';
    this.bridgeLossReporter = options.bridgeLossReporter;
    this.assertDocumentScope = options.assertDocumentScope;
    this.admitsDocument = options.admitsDocument;
  }

  enableConnectionLedger(): ConnectionKeyLedger {
    this.connectionLedger ??= new ConnectionKeyLedger({
      ...(this.maxRecordedConnections === undefined
        ? {}
        : { maxRecordedConnections: this.maxRecordedConnections }),
      onConnectionsEvicted: (connections) => {
        ledgerEvictedConnectionsCounter().add(connections);
        log.debug(
          { connections },
          '[agent-session] connection ledger aged out connections with no live keepalive',
        );
      },
      onKeysDropped: (keys) => {
        ledgerDroppedKeysCounter().add(keys);
        log.debug(
          { keys },
          '[agent-session] connection ledger dropped keys past the per-connection bound',
        );
      },
    });
    return this.connectionLedger;
  }

  get connectionKeys(): ConnectionKeyLedger | undefined {
    return this.connectionLedger;
  }

  recordAgentCreate(documentId: DocId, writerId: RawWriterId): void {
    const nowMs = Date.now();
    this.pruneAgentCreates(nowMs);
    const byWriter = this.freshAgentCreates.get(documentId) ?? new Map<RawWriterId, number>();
    byWriter.set(writerId, nowMs);
    this.freshAgentCreates.set(documentId, byWriter);
  }

  adoptAgentCreates(documentId: DocId, liveDocument: Document): void {
    const nowMs = Date.now();
    this.pruneAgentCreates(nowMs);
    const byWriter = this.freshAgentCreates.get(documentId);
    if (byWriter === undefined) return;
    for (const [writerId, createdAtMs] of byWriter)
      agentWriteRecency.recordEarlier(liveDocument, writerId, createdAtMs, nowMs);
  }

  private pruneAgentCreates(nowMs: number): void {
    for (const [documentId, byWriter] of this.freshAgentCreates) {
      for (const [writerId, createdAtMs] of byWriter)
        if (!isRecent(createdAtMs, nowMs)) byWriter.delete(writerId);
      if (byWriter.size === 0) this.freshAgentCreates.delete(documentId);
    }
  }

  public attachBridgeLossReporter(reporter: BridgeDeriveLossReporter): void {
    this.bridgeLossReporter = reporter;
  }

  public get liveSessionCount(): number {
    return this.sessions.size + this.retiredSessions.size;
  }

  get protectedSessionCount(): number {
    return [...this.sessions].filter(([key, session]) => this.isSessionActive(key, session)).length;
  }

  public get sessionLimit(): number {
    return this.maxSessions;
  }

  public get evictionCount(): number {
    return this.evictions;
  }

  public get idleReleaseCount(): number {
    return this.idleReleases;
  }

  private sessionSlotCounts(keys: ReadonlySet<string>) {
    const live = (candidate: string) =>
      this.sessions.has(candidate) || this.pendingSessions.has(candidate);
    return {
      cachedSessions: this.sessions.size,
      pendingSessions: this.pendingSessions.size,
      retiredSessions: this.retiredSessions.size,
      reservedSlots: [...this.reservedSlots.keys()].filter((reserved) => !live(reserved)).length,
      requestedSlots: [...keys].filter((key) => !live(key) && !this.reservedSlots.has(key)).length,
    };
  }

  private occupiedSlots(keys: ReadonlySet<string>): number {
    return Object.values(this.sessionSlotCounts(keys)).reduce((total, count) => total + count, 0);
  }

  reserveSlot(docName: string, agentId = UNIDENTIFIED_WRITER_ID): (() => void) | undefined {
    return this.reserveSlots(new Set([this.sessionKey(docName, agentId)]));
  }

  private reserveSlots(keys: ReadonlySet<string>): (() => void) | undefined {
    if (this.occupiedSlots(keys) > this.maxSessions) return undefined;
    for (const key of keys) this.reservedSlots.set(key, (this.reservedSlots.get(key) ?? 0) + 1);
    return () => {
      for (const key of keys) {
        const remaining = (this.reservedSlots.get(key) ?? 1) - 1;
        if (remaining > 0) this.reservedSlots.set(key, remaining);
        else this.reservedSlots.delete(key);
      }
    };
  }

  holdClosingDocuments(docNames: Iterable<string>): () => void {
    const held = [...docNames];
    for (const docName of held)
      this.closingDocuments.set(docName, (this.closingDocuments.get(docName) ?? 0) + 1);
    return () => {
      for (const docName of held) {
        const remaining = (this.closingDocuments.get(docName) ?? 1) - 1;
        if (remaining > 0) this.closingDocuments.set(docName, remaining);
        else {
          this.closingDocuments.delete(docName);
          this.wakeAttachWaiters(docName);
        }
      }
    };
  }

  isClosingDocument(docName: string): boolean {
    return this.closingDocuments.has(docName);
  }

  documentUnloaded(docName: string): void {
    this.wakeAttachWaiters(docName);
  }

  async whenAttachable(docName: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const woken = Promise.withResolvers<boolean>();
      const wake = (): void => woken.resolve(true);
      const waiters = this.attachWaiters.get(docName) ?? new Set<() => void>();
      waiters.add(wake);
      this.attachWaiters.set(docName, waiters);
      const timer = setTimeout(() => woken.resolve(false), Math.max(0, deadline - Date.now()));
      timer.unref?.();
      try {
        if (this.isAttachable(docName)) return true;
        if (!(await woken.promise)) return false;
      } finally {
        clearTimeout(timer);
        this.attachWaiters.get(docName)?.delete(wake);
        if (this.attachWaiters.get(docName)?.size === 0) this.attachWaiters.delete(docName);
      }
    }
  }

  private isAttachable(docName: string): boolean {
    if (this.isClosingDocument(docName)) return false;
    const resident = this.hocuspocus.documents.get(docName);
    return resident === undefined || this.admitsDocument?.(resident, docName) !== false;
  }

  private wakeAttachWaiters(docName: string): void {
    const waiters = this.attachWaiters.get(docName);
    if (waiters === undefined) return;
    this.attachWaiters.delete(docName);
    for (const wake of waiters) wake();
  }

  private touchSession(key: string, session: SessionRecord): void {
    session.lastUsedAt = Date.now();
    this.sessions.delete(key);
    this.sessions.set(key, session);
    this.reviewIdleRelease();
  }

  private oldestIdleUse(): number | undefined {
    for (const [key, session] of this.sessions) {
      if (!this.isSessionActive(key, session)) return session.lastUsedAt;
    }
    return undefined;
  }

  reviewIdleRelease(): void {
    if (this.idleReleaseMs === undefined || this.idleSweep !== undefined) return;
    if (this.idleReleaseSchedule === 'on-demand') {
      const oldest = this.oldestIdleUse();
      if (oldest !== undefined && oldest + this.idleReleaseMs <= Date.now())
        this.sweepIdleSessions();
      return;
    }
    if (this.idleReleaseTimer !== undefined || this.sessions.size === 0) return;
    const oldest = this.oldestIdleUse();
    const delay =
      oldest === undefined
        ? this.idleReleaseMs
        : Math.max(0, oldest + this.idleReleaseMs - Date.now());
    this.idleReleaseTimer = setTimeout(() => {
      this.idleReleaseTimer = undefined;
      this.sweepIdleSessions();
    }, delay);
    this.idleReleaseTimer.unref?.();
  }

  private sweepIdleSessions(): void {
    this.idleSweep = this.releaseIdleSessions()
      .catch((err: unknown) => {
        log.error({ err }, '[agent-session] idle release failed');
        return 0;
      })
      .then((released) => {
        this.idleSweep = undefined;
        if (released > 0 || this.idleReleaseSchedule === 'timer') this.reviewIdleRelease();
      });
  }

  private async releaseIdleSessions(): Promise<number> {
    if (this.idleReleaseMs === undefined) return 0;
    const cutoff = Date.now() - this.idleReleaseMs;
    let released = 0;
    for (const [key, session] of this.sessions) {
      if (this.isSessionActive(key, session)) continue;
      if (session.lastUsedAt > cutoff) break;
      await this.closeClaimed(this.claimSessions([[key, session]]), { idleReleased: true });
      released++;
    }
    if (released > 0) {
      this.idleReleases += released;
      idleReleaseCounter().add(released, { source: 'sweep' });
      log.info(
        { released, remaining: this.sessions.size, source: 'sweep' },
        '[agent-session] Released idle sessions',
      );
    }
    return released;
  }

  async evictIdleUntil(satisfied: () => boolean): Promise<boolean> {
    while (!satisfied()) {
      if ((await this.evictLruIdleSession()) === null) return false;
    }
    return true;
  }

  async unloadIdleDocumentsUntil(
    satisfied: () => boolean,
    keep: (docName: string) => boolean = () => false,
  ): Promise<boolean> {
    while (!satisfied()) {
      if (!(await this.evictLruIdleDocument(keep))) return false;
    }
    return true;
  }

  private sessionKey(docName: string, agentId: string): string {
    return `${docName}\0${agentId}`;
  }

  linkPresence(presenceKey: string, sessionAgentId: string): void {
    if (presenceKey === sessionAgentId) return;
    const linked = this.presenceSessions.get(presenceKey) ?? new Set<string>();
    this.presenceSessions.delete(presenceKey);
    linked.delete(sessionAgentId);
    linked.add(sessionAgentId);
    for (const oldest of linked) {
      if (linked.size <= MAX_SESSIONS_PER_PRESENCE_KEY) break;
      linked.delete(oldest);
    }
    this.presenceSessions.set(presenceKey, linked);
    for (const oldest of this.presenceSessions.keys()) {
      if (this.presenceSessions.size <= MAX_LINKED_PRESENCE_KEYS) break;
      this.presenceSessions.delete(oldest);
    }
  }

  public *sessionsForConnection(connectionId: string): IterableIterator<SessionRecord> {
    const suffixes = [connectionId, ...(this.presenceSessions.get(connectionId) ?? [])].map(
      (agentId) => `\0${agentId}`,
    );
    const matches = (key: string) => suffixes.some((suffix) => key.endsWith(suffix));
    for (const [key, session] of this.sessions) {
      if (matches(key)) yield session;
    }
    for (const session of this.retiredSessions) {
      if (matches(this.sessionKey(session.docName, session.agentId))) yield session;
    }
  }

  public getLiveSession(docName: string, agentId: string): SessionRecord | undefined {
    this.assertDocumentScope?.(docName);
    const key = this.sessionKey(docName, agentId);
    const session = this.sessions.get(key);
    if (session) this.touchSession(key, session);
    return session;
  }

  bindStagedWriter(
    docName: string,
    epoch: string,
    agentId: string,
    identity: AgentSessionIdentity | undefined,
  ): StagedResidentWriter | undefined {
    const document = this.hocuspocus.documents.get(docName);
    if (
      document === undefined ||
      !this.isAttachable(docName) ||
      getConvergedFragmentWitness(document) === undefined
    )
      return undefined;
    return {
      documentName: docName,
      document,
      epoch,
      settle: () => settlePendingFragmentForPublication(document),
      publish: (run) =>
        this.withSessions(async (getSession) => {
          const session = await getSession(docName, agentId, identity, document);
          if (
            session.dc.document !== document ||
            this.sessions.get(this.sessionKey(docName, agentId)) !== session
          ) {
            throw new DocumentClosingError(docName);
          }
          this.assertCurrentResident(docName, document);
          const previous = session.um.undoStack.at(-1);
          session.um.stopCapturing();
          try {
            const published = await run(session.origin);
            return published && session.um.undoStack.at(-1) !== previous;
          } finally {
            session.um.stopCapturing();
          }
        }),
    };
  }

  markUncapturedWrite(docName: string, agentId: string, resident: Y.Doc | undefined): void {
    const session = this.sessions.get(this.sessionKey(docName, agentId));
    if (!session || session.dc.document !== resident) return;
    session.um.stopCapturing();
    session.um.undoStack.at(-1)?.meta.set(UNCAPTURED_WRITE_AFTER_FRAME, true);
  }

  recordConnectionPresence(keepaliveId: string, presenceKey: string): void {
    this.connectionKeys?.record(keepaliveId, { presence: presenceKey });
  }

  async reserveStagedPublications(
    docNames: readonly string[],
    agentId: string,
    keepaliveId: string | undefined,
    presenceKey: string = agentId,
  ): Promise<() => void> {
    const keys = new Set(docNames.map((docName) => this.sessionKey(docName, agentId)));
    const done = Promise.withResolvers<void>();
    const holds = [...keys].map((key) => {
      const held = this.stagedPublications.get(key) ?? new Set<Promise<void>>();
      held.add(done.promise);
      this.stagedPublications.set(key, held);
      return [key, held] as const;
    });
    let releaseSlots: (() => void) | undefined;
    const release = () => {
      releaseSlots?.();
      for (const [key, held] of holds) {
        held.delete(done.promise);
        if (held.size === 0) this.stagedPublications.delete(key);
      }
      done.resolve();
      this.reviewIdleRelease();
    };
    try {
      if (keepaliveId !== undefined)
        this.connectionKeys?.record(keepaliveId, { session: agentId, presence: presenceKey });
      const evictable = [...this.evictableSessions()].length;
      if (this.occupiedSlots(keys) - evictable > this.maxSessions)
        throw new AgentSessionCapacityError(this.maxSessions);
      const reserved = await this.evictIdleUntil(() => {
        releaseSlots = this.reserveSlots(keys);
        return releaseSlots !== undefined;
      });
      if (!reserved) throw new AgentSessionCapacityError(this.maxSessions);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  private assertCurrentResident(docName: string, document: Document): void {
    if (
      document.isDestroyed ||
      this.hocuspocus.documents.get(docName) !== document ||
      this.hocuspocus.loadingDocuments.has(docName) ||
      !this.isAttachable(docName)
    ) {
      throw new DocumentClosingError(docName);
    }
  }

  async withSessions<T>(
    operation: (getSession: AgentSessionOperationAcquirer) => Promise<T>,
  ): Promise<T> {
    const releases: Array<() => Promise<void>> = [];
    const getSession: AgentSessionOperationAcquirer = async (
      docName,
      agentId = UNIDENTIFIED_WRITER_ID,
      identity,
      expectedResident,
    ) => {
      const key = this.sessionKey(docName, agentId);
      this.pendingOperations.set(key, (this.pendingOperations.get(key) ?? 0) + 1);
      const releasePending = (): void => {
        const remaining = (this.pendingOperations.get(key) ?? 1) - 1;
        if (remaining > 0) this.pendingOperations.set(key, remaining);
        else this.pendingOperations.delete(key);
      };
      let acquired: SessionRecord | undefined;
      const release = async (): Promise<void> => {
        if (acquired) {
          const remaining = (this.sessionOperations.get(acquired) ?? 1) - 1;
          if (remaining > 0) this.sessionOperations.set(acquired, remaining);
          else this.sessionOperations.delete(acquired);
        } else {
          releasePending();
        }
        await this.closeRetiredForDoc(docName);
      };
      let session: SessionRecord;
      try {
        session = await this.getSession(docName, agentId, identity, expectedResident);
      } catch (error) {
        await release();
        throw error;
      }
      acquired = session;
      releasePending();
      this.sessionOperations.set(session, (this.sessionOperations.get(session) ?? 0) + 1);
      releases.push(release);
      await this.closeRetiredForDoc(docName);
      return session;
    };
    try {
      return await operation(getSession);
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  }

  async getSession(
    docName: string,
    agentId = UNIDENTIFIED_WRITER_ID,
    identity?: AgentSessionIdentity,
    expectedResident?: Document,
  ): Promise<SessionRecord> {
    if (isSystemDoc(docName)) {
      throw new Error(`Cannot create agent session for reserved doc: ${docName}`);
    }
    this.assertDocumentScope?.(docName);
    if (this.closingDocuments.has(docName)) throw new DocumentClosingError(docName);
    const key = this.sessionKey(docName, agentId);

    const existing = this.sessions.get(key);
    if (existing) {
      if (expectedResident !== undefined && existing.dc.document !== expectedResident)
        throw new DocumentClosingError(docName);
      this.touchSession(key, existing);
      return existing;
    }

    const inflight = this.pendingSessions.get(key);
    if (inflight) {
      log.debug({ docName, agentId }, '[agent-session] joining in-flight session creation');
      return inflight;
    }

    while (this.occupiedSlots(new Set([key])) > this.maxSessions) {
      const evictedKey = await this.evictLruIdleSession();
      if (evictedKey === null) {
        log.warn(
          {
            docName,
            agentId,
            limit: this.maxSessions,
            ...this.sessionSlotCounts(new Set([key])),
            occupiedSlots: this.occupiedSlots(new Set([key])),
            retiredActiveSessions: [...this.retiredSessions].filter((session) =>
              this.isSessionActive(this.sessionKey(session.docName, session.agentId), session),
            ).length,
          },
          '[agent-session] session capacity reached, refusing new session',
        );
        throw new AgentSessionCapacityError(this.maxSessions);
      }
      if (this.closingDocuments.has(docName)) throw new DocumentClosingError(docName);
    }

    if (expectedResident !== undefined) this.assertCurrentResident(docName, expectedResident);
    const promise = this._createSession(docName, agentId, identity);
    const admits = this.admitsDocument;
    if (admits !== undefined) {
      const installing = promise.then((session) => this.installAdmitted(key, session, admits));
      this.pendingSessions.set(key, installing);
      try {
        return await installing;
      } finally {
        this.pendingSessions.delete(key);
      }
    }
    this.pendingSessions.set(key, promise);
    try {
      const session = await promise;
      this.sessions.set(key, session);
      this.reviewIdleRelease();
      return session;
    } finally {
      this.pendingSessions.delete(key);
    }
  }

  private async installAdmitted(
    key: string,
    session: SessionRecord,
    admits: (document: Document, docName: string) => boolean,
  ): Promise<SessionRecord> {
    const { document } = session.dc;
    if (admits(document, document.name)) {
      this.sessions.set(key, session);
      this.reviewIdleRelease();
      return session;
    }
    await this.closeClaimed([[key, session]], { refused: true });
    throw new DocumentClosingError(session.docName);
  }

  private async _createSession(
    docName: string,
    agentId: string,
    identity: AgentSessionIdentity | undefined,
  ): Promise<SessionRecord> {
    const agentType = identity?.clientName;
    const rawSessionId = agentId.startsWith('agent-') ? agentId.slice('agent-'.length) : agentId;
    const origin = createSessionOrigin(
      rawSessionId,
      agentType,
      identity?.principalId,
      identity?.displayName,
      identity?.colorSeed,
    );
    const undoOrigin = createUndoOrigin(rawSessionId, agentType);

    const sessionContext = {
      session_id: rawSessionId,
      ...(agentType !== undefined ? { agent_type: agentType } : {}),
      ...(identity?.clientName !== undefined ? { client_name: identity.clientName } : {}),
      ...(identity?.principalId !== undefined ? { principalId: identity.principalId } : {}),
    };

    const dc = (await this.hocuspocus.openDirectConnection(
      docName,
      sessionContext,
    )) as AgentDirectConnection;
    log.debug(
      { docName, agentId, sessionId: rawSessionId, agentType },
      '[agent-session] DirectConnection opened',
    );

    const um = new Y.UndoManager(
      [dc.document.getText('source'), dc.document.getMap('agent-flash')],
      {
        trackedOrigins: new Set([origin]),
        captureTimeout: 500,
        captureTransaction: (tr: { origin: unknown }) => tr.origin !== undoOrigin,
        ignoreRemoteMapChanges: true,
      },
    );

    const stampTime = ({ stackItem }: { stackItem: { meta: Map<unknown, unknown> } }): void => {
      stackItem.meta.set('time', Date.now());
    };
    um.on('stack-item-added', stampTime);
    um.on('stack-item-updated', stampTime);

    log.info(
      { docName, agentId, sessionId: rawSessionId },
      `[agent-session] Created session for: ${docName} / ${agentId}`,
    );

    return {
      dc,
      origin,
      undoOrigin,
      um,
      agentId,
      docName,
      lastUsedAt: Date.now(),
      bridgeLossReporter: this.bridgeLossReporter,
    };
  }

  private *evictableSessions(): Generator<[string, SessionRecord]> {
    for (const [key, session] of this.sessions) {
      if (this.isSessionActive(key, session)) continue;
      if (Date.now() - session.lastUsedAt < this.minEvictableIdleMs) return;
      yield [key, session];
    }
  }

  private async evictLruIdleSession(): Promise<string | null> {
    const next = this.evictableSessions().next();
    if (next.done) return null;
    await this.evictSessions(this.claimSessions([next.value]));
    return next.value[0];
  }

  private async evictLruIdleDocument(keep: (docName: string) => boolean): Promise<boolean> {
    const holders = new Map<string, Array<[string, SessionRecord]>>();
    for (const entry of this.evictableSessions()) {
      if (keep(entry[1].docName)) continue;
      const held = holders.get(entry[1].docName);
      if (held) held.push(entry);
      else holders.set(entry[1].docName, [entry]);
    }
    for (const held of holders.values()) {
      const [first] = held;
      if (!first || first[1].dc.document.getConnectionsCount() !== held.length) continue;
      await this.evictSessions(this.claimSessions(held));
      return true;
    }
    return false;
  }

  private async evictSessions(
    claimed: ReadonlyArray<readonly [string, SessionRecord]>,
  ): Promise<void> {
    const now = Date.now();
    await this.closeClaimed(claimed, { evicted: true });
    for (const [, session] of claimed) {
      this.evictions++;
      incrementAgentSessionEvictions();
      evictionCounter().add(1);
      log.info(
        { docName: session.docName, agentId: session.agentId, idleMs: now - session.lastUsedAt },
        '[agent-session] Evicted LRU idle session under capacity pressure',
      );
    }
  }

  hasSession(docName: string, agentId = UNIDENTIFIED_WRITER_ID): boolean {
    return this.sessions.has(this.sessionKey(docName, agentId));
  }

  private claimSessions(
    entries: Iterable<readonly [string, SessionRecord]>,
  ): Array<readonly [string, SessionRecord]> {
    const claimed: Array<readonly [string, SessionRecord]> = [];
    for (const [key, session] of entries) {
      if (this.sessions.get(key) !== session && !this.retiredSessions.has(session)) continue;
      if (this.sessions.get(key) === session) this.sessions.delete(key);
      this.retiredSessions.delete(session);
      claimed.push([key, session]);
    }
    return claimed;
  }

  private closeClaimed(
    claimed: ReadonlyArray<readonly [string, SessionRecord]>,
    context: Record<string, unknown>,
  ): Promise<void> {
    const closed = this.disconnectSessions(claimed, context).finally(() => {
      for (const [, session] of claimed) this.closing.delete(session);
    });
    for (const [key, session] of claimed)
      this.closing.set(session, { key, document: session.dc.document, closed });
    return closed;
  }

  async closeForDocument(document: Document): Promise<void> {
    const inFlight = [...this.closing.values()].filter((entry) => entry.document === document);
    const claimed = this.claimSessions([
      ...[...this.sessions].filter(([, session]) => session.dc.document === document),
      ...[...this.retiredSessions]
        .filter((session) => session.dc.document === document)
        .map((session) => [this.sessionKey(session.docName, session.agentId), session] as const),
    ]);
    await Promise.all([this.closeClaimed(claimed, {}), ...inFlight.map(({ closed }) => closed)]);
  }

  private async closeMatching(
    matches: (key: string) => boolean,
    context: Record<string, unknown>,
  ): Promise<number> {
    const inFlight = [...this.closing.values()].filter(({ key }) => matches(key));
    const claimed = this.claimSessions([
      ...[...this.sessions].filter(([key]) => matches(key)),
      ...[...this.retiredSessions]
        .map((session) => [this.sessionKey(session.docName, session.agentId), session] as const)
        .filter(([key]) => matches(key)),
    ]);
    await Promise.all([
      this.closeClaimed(claimed, context),
      ...inFlight.map(({ closed }) => closed),
    ]);
    return claimed.length;
  }

  private async disconnectSessions(
    claimed: ReadonlyArray<readonly [string, SessionRecord]>,
    context: Record<string, unknown>,
  ): Promise<void> {
    for (const [, session] of claimed) {
      const logContext = { docName: session.docName, agentId: session.agentId, ...context };
      log.debug(logContext, '[agent-session] closing session');
      try {
        session.um.destroy();
      } catch (err) {
        log.error({ err, ...logContext }, '[agent-session] um.destroy() failed');
      }
      try {
        await session.dc.disconnect();
      } catch (err) {
        log.error({ err, ...logContext }, '[agent-session] dc.disconnect() failed');
      }
    }
  }

  async closeSession(docName: string, agentId = UNIDENTIFIED_WRITER_ID): Promise<void> {
    const key = this.sessionKey(docName, agentId);
    if ((await this.closeMatching((candidate) => candidate === key, {})) > 0)
      log.info({ docName, agentId }, `[agent-session] Closed session for: ${docName} / ${agentId}`);
  }

  async closeAllForAgent(agentId: string, isCurrent?: () => boolean): Promise<void> {
    if (isCurrent?.() === false) return;
    const suffix = `\0${agentId}`;

    const pending: Promise<unknown>[] = [];
    for (const [key, session] of this.pendingSessions)
      if (key.endsWith(suffix)) pending.push(session);
    for (const [key, publications] of this.stagedPublications)
      if (key.endsWith(suffix)) pending.push(...publications);
    if (pending.length > 0) await Promise.allSettled(pending);
    if (isCurrent?.() === false) return;

    log.debug(
      { agentId, pendingSettled: pending.length },
      '[agent-session] closing all sessions for agent',
    );
    await this.closeMatching((key) => key.endsWith(suffix), {});
  }

  async retireDetachedForDoc(docName: string): Promise<number> {
    const current = this.hocuspocus.documents.get(docName);
    let retired = 0;
    for (const [key, session] of this.sessions) {
      if (session.docName === docName && session.dc.document !== current) {
        this.sessions.delete(key);
        this.retiredSessions.add(session);
        retired += 1;
      }
    }
    if (retired > 0)
      log.info({ docName, retired }, '[agent-session] Retired detached document sessions');
    await this.closeRetiredForDoc(docName);
    return retired;
  }

  private isSessionActive(key: string, session: SessionRecord): boolean {
    return (
      this.sessionOperations.has(session) ||
      (this.pendingOperations.get(key) ?? 0) > 0 ||
      (this.stagedPublications.has(key) && this.sessions.get(key) === session)
    );
  }

  private async closeRetiredForDoc(docName: string): Promise<void> {
    const claimed = this.claimSessions(
      [...this.retiredSessions]
        .map((session) => [this.sessionKey(session.docName, session.agentId), session] as const)
        .filter(
          ([key, session]) => session.docName === docName && !this.isSessionActive(key, session),
        ),
    );
    await this.closeClaimed(claimed, { retired: true });
  }

  async closeAllForDoc(docName: string): Promise<void> {
    const prefix = `${docName}\0`;
    log.debug({ docName }, '[agent-session] closing all sessions for doc');
    await this.closeMatching((key) => key.startsWith(prefix), {});
  }

  async closeAll(docName?: string): Promise<void> {
    if (docName) {
      await this.closeAllForDoc(docName);
      return;
    }
    await this.idleSweep;
    clearTimeout(this.idleReleaseTimer);
    this.idleReleaseTimer = undefined;
    log.debug({ closing: this.sessions.size }, '[agent-session] closing all sessions');
    await this.closeMatching(() => true, {});
  }
}
