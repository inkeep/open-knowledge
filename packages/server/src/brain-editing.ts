import { Document, type Hocuspocus } from '@hocuspocus/server';
import {
  type AgentFlashEntry,
  AgentPatchRequestSchema,
  type AgentPatchSuccess,
  AgentPatchSuccessSchema,
  AgentWriteMdRequestSchema,
  type AgentWriteMdSuccess,
  AgentWriteMdSuccessSchema,
  type AgentWriteOutcomeFields,
  applyPatchToFm,
  changedBlockRange,
  composeWithDerivedFrontmatter,
  type DiskEditReconciledWarning,
  detectFmRegion,
  documentSourceBytes,
  type FmEditError,
  type FrontmatterMap,
  FrontmatterPatchRequestSchema,
  type FrontmatterPatchSuccess,
  FrontmatterPatchSuccessSchema,
  growsPastPageLine,
  pageGrowthLimitDetail,
  parseFencedFmRegion,
  splitDocumentHeadBom,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type { DocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  type DocumentPath,
  newPagePath,
  storedDocumentPath,
} from '@inkeep/openknowledge-core/document-path';
import type { Transaction } from 'yjs';
import { validateMermaidFences } from '#optional-services';
import { captureEffect } from './activity-log.ts';
import { type parseAgentBodyFields, toBroadcasterKey } from './agent-id.ts';
import {
  AgentSessionCapacityError,
  type AgentSessionManager,
  agentWriteLiveRoute,
  agentWriteLossDetect,
  agentWritePreDrain,
  applyAgentMarkdownWrite,
  DocumentClosingError,
  snapshotBlocks,
  stagedAgentWrite,
} from './agent-sessions.ts';
import type { AgentWriteDisk, AgentWriteIntake, AgentWriteSettle } from './agent-write-disk.ts';
import {
  type HeldSave,
  holdOfHostWrite,
  outcomeOfHostWrite,
  REFUSAL_OUTCOMES,
} from './agent-write-outcome.ts';
import type { NormalizedSummary } from './agent-write-summary.ts';
import { ifMatchSatisfied } from './asset-conditional.ts';
import type { ExecWritePresence } from './bash/exec-call.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
  type DocumentRequestAccess,
  recordBrainActionAuthority,
  withBrainActionScope,
} from './brain-action-authority.ts';
import { admissionRefusalOf } from './brain-admission.ts';
import type {
  BrainApplicationOptions,
  BrainContentWrite,
  writeBrainContent,
} from './brain-application.ts';
import { catalogRouteScope, createsStoredFile } from './brain-create-route.ts';
import {
  admittedCreatePath,
  admittedNewPath,
  admittedPath,
  refuseBuiltinSkillFile,
  refusedDestination,
  storedPath,
} from './brain-document-name.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem as problem,
} from './brain-operation-error.ts';
import { createStoredFile, type ImportedFileUpload } from './brain-pages/import.ts';
import { pageOverTextDocument, parentFolderCollision } from './brain-pages/problems.ts';
import {
  agentAppendFailure,
  agentWriteMdResponse,
  brainBusyWithoutCommitClaim,
  type DivergenceHandler,
  isAgentWriteProblem,
  logAgentWriteRefusal,
  recordAgentPatchFmTouch,
  recordContentDivergenceGate,
  summaryResponseFields,
} from './brain-responses.ts';
import {
  BrainBusyError,
  type BrainWorkBudget,
  COLD_DOCUMENT_WORK_COST,
  documentClosingRefusal,
  recordSessionLimitRefusal,
  residentLimitRefusal,
  WARM_DOCUMENT_WORK_COST,
} from './brain-work-budget.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { caseClashProblem } from './case-clash-refusal.ts';
import { isTextOnlyDoc } from './cc1-broadcast.ts';
import { componentPropWarnings } from './component-prop-advice.ts';
import { BUILT_IN_COMPONENTS } from './component-reference.ts';
import { DocumentInConflictError } from './conflict-errors.ts';
import type { AgentWriteContentDivergence } from './content-divergence-gate.ts';
import { isSupportedDocFile } from './doc-extensions.ts';
import { requireEffectiveDocumentAuthority } from './document-action-authority.ts';
import type { AdmissionOwner } from './document-admission.ts';
import { type HeldChange, hostWriteHoldDetail } from './held-save-detail.ts';
import { agentSessionCapacityWithoutCommitClaim } from './http/agent-session-capacity.ts';
import { findMatches, matchLines } from './match-lines.ts';
import { incrementAgentPatchFindMismatches } from './metrics.ts';
import { buildReconcileWarning } from './reconcile-warning.ts';
import { serializeError } from './serialize-error.ts';
import type { StoreFileOps } from './services/store-file-ops.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES } from './skill-bundles.ts';
import type { NamedDocument } from './stage-document.ts';
import { publishAgentFlash } from './storage/agent-write-flash.ts';
import type { DocId } from './storage/doc-id.ts';
import type { createDocumentReadService } from './storage/document-read-service.ts';
import type {
  AgentLiveRoute,
  AgentWriteAttribution,
  AgentWriteContext,
  DocCreateResult,
  DocRegistry,
  SegmentRefusalCause,
} from './storage/providers.ts';
import { refuseSymlinkedPaths, type SymlinkFinder } from './symlinked-path-refusal.ts';
import { documentEtag, documentIdOf } from './version-hash.ts';
import { WHOLE_FILE_WRITE_FIELDS } from './whole-file-write.ts';
import { createWriteAdvisor } from './write-advisor.ts';
import type { WriteAdvisoryTargets } from './write-advisory-links.ts';

interface BrainEditAnswers {
  readonly 'agent-write-md': AgentWriteMdSuccess;
  readonly 'agent-patch': AgentPatchSuccess;
  readonly 'frontmatter-patch': FrontmatterPatchSuccess;
}

export type BrainEditKind = keyof BrainEditAnswers;

const EDIT_ANSWERS: {
  readonly [Kind in BrainEditKind]: { parse(value: unknown): BrainEditAnswers[Kind] };
} = {
  'agent-write-md': AgentWriteMdSuccessSchema,
  'agent-patch': AgentPatchSuccessSchema,
  'frontmatter-patch': FrontmatterPatchSuccessSchema,
};

interface EditKindOptions {
  readonly 'agent-write-md': { readonly wholeFileWrite?: true };
  readonly 'agent-patch': { readonly wholeFileWrite?: never };
  readonly 'frontmatter-patch': { readonly wholeFileWrite?: never };
}

export type BrainEditRequest<Kind extends BrainEditKind = BrainEditKind> = {
  readonly [Each in Kind]: BrainEditFields<Each> & EditKindOptions[Each];
}[Kind];

interface BrainEditFields<Kind extends BrainEditKind> {
  readonly actionAccess?: BrainActionAccess;
  readonly resourceAccess?: DocumentRequestAccess;
  kind: Kind;
  body: Record<string, unknown>;
  documentPath?: string;
  documentId?: string;
  sessionId?: string;
  agent: ReturnType<typeof parseAgentBodyFields>;
  actor: string;
  summary: NormalizedSummary;
  attribution: AgentWriteAttribution;
  readonly refusalHandler?: string;
  readonly divergenceHandler?: DivergenceHandler;
  ifMatch?: string;
  ifMatchHeader?: string;
  readonly refuseMissing?: true | (() => Error);
  readonly refuseStoredFile?: true;
  readonly refusedBeforeWriting?: (refusal: unknown) => unknown;
  readonly diskIntake?: 'at-save';
  readonly presence?: ExecWritePresence;
  readonly flash?: {
    readonly agentId: string;
    readonly threadId?: string;
    readonly principalId?: string;
  };
}

export interface BrainEdit<Kind extends BrainEditKind = BrainEditKind> {
  readonly answer: BrainEditAnswers[Kind];
  readonly documentPath: DocumentPath;
  readonly documentId?: string;
  readonly source: string;
  readonly heldSave?: HeldSave;
}

export class StaleEtagError extends Error {
  override readonly name = 'StaleEtagError' as const;
  readonly currentEtag: string;

  constructor(currentEtag: string) {
    super('The document changed since that etag. Read it again, then retry.');
    this.currentEtag = currentEtag;
  }
}

export class SeveralMatchesError extends Error {
  override readonly name = 'SeveralMatchesError' as const;
  readonly matchCount: number;
  readonly lines: readonly number[];
  readonly currentEtag: string;

  constructor(matchCount: number, lines: readonly number[], currentEtag: string) {
    super(
      `The text to find matches ${matchCount} times. Add surrounding text so it matches once, or choose a match with occurrence and send this etag as ifMatch.`,
    );
    this.matchCount = matchCount;
    this.lines = lines;
    this.currentEtag = currentEtag;
  }
}

function storedFileRefusal(path: string): BrainOperationError {
  return problem(
    400,
    'invalid-request',
    `${path} would be stored as an uploaded file, not a document, so it cannot be written as text. Upload it instead.`,
  );
}

function storedProperties(fenced: string): FrontmatterMap {
  const parsed = parseFencedFmRegion(fenced);
  if (parsed.map === null)
    throw new Error(`The frontmatter could not be read back: ${parsed.parseError}`);
  return parsed.map;
}

export interface BrainResidentCapacity {
  readonly loadingCharge: (name: DocumentPath) => Promise<number | undefined>;
  readonly reserve: (
    name: DocumentPath,
    loadingBytes: number | undefined,
  ) => (() => void) | undefined;
  readonly reclaimUntil: (
    satisfied: () => boolean,
    name: DocumentPath,
    loadingBytes: number | undefined,
  ) => Promise<boolean>;
  readonly refuseVersionRestore: (name: DocumentPath, loadingBytes: number | undefined) => void;
}

export interface BrainEditingDependencies {
  readOnlySkillNames?: ReadonlySet<string>;
  prepareEdit?: <Kind extends BrainEditKind>(
    session: Awaited<ReturnType<AgentSessionManager['getSession']>>,
    name: DocumentPath,
    request: BrainEditRequest<Kind>,
  ) => Promise<{
    embedResolver?: Parameters<typeof applyAgentMarkdownWrite>[3];
    precomputed?: Parameters<typeof applyAgentMarkdownWrite>[4];
  }>;
  resolveEmbed?: ((basename: string, sourcePath: string) => string | null) | undefined;
  hocuspocus: Hocuspocus;
  sessionManager: AgentSessionManager;
  documentReadService: Pick<ReturnType<typeof createDocumentReadService>, 'exists'>;
  docRegistry: Pick<DocRegistry, 'admittedNames' | 'resolveDocSpelling' | 'idForPath'> &
    Partial<Pick<DocRegistry, 'resolvePath' | 'pathForId'>>;
  writeAdvisoryTargets: () => WriteAdvisoryTargets;
  agentWriteDisk?: AgentWriteDisk;
  onWritten?: (source: string) => void;
  createDocument: DocRegistry['create'];
  createDocumentWithContent?: StoreFileOps['createDocumentWithContent'];
  pageGrowthLimit?: number;
  writeContent: (
    session: Parameters<typeof writeBrainContent>[1],
    documentName: DocumentPath,
    attribution: AgentWriteAttribution,
    mutate: BrainContentWrite,
    authority?: BrainActionAuthority,
    onCommitted?: () => void,
    owner?: AdmissionOwner,
    liveRoute?: AgentLiveRoute,
  ) => ReturnType<typeof writeBrainContent>;
  admitDocument?: (name: DocumentPath, document: Document) => Promise<AdmissionOwner>;
  signal: NonNullable<BrainApplicationOptions['signal']>;
  workBudget?: BrainWorkBudget;
  residentCapacity: BrainResidentCapacity | undefined;
  recordAgentEffects?: boolean;
  admitsWrite?: (document: Document, name: DocumentPath) => boolean;
  segmentRefusalCause?: (document: Document) => SegmentRefusalCause | undefined;
  renamedOnDiskTo?: (name: DocumentPath) => DocumentPath | undefined;
  uploadFile?: ImportedFileUpload;
  findSymlink?: SymlinkFinder;
}

const WholeFileWriteRequestSchema = AgentWriteMdRequestSchema.extend(WHOLE_FILE_WRITE_FIELDS);

const AGENT_WRITE_INTAKE_BUDGET_MS = 2_000;
const AGENT_WRITE_SETTLE_BUDGET_MS = 5_000;

export async function editBrainDocument<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
) {
  return (await editBrainDocumentWithSource(application, request)).answer;
}

export async function editBrainDocumentWithSource<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
): Promise<BrainEdit<Kind>> {
  try {
    return await withBrainActionScope(
      request.actionAccess ?? request.resourceAccess?.documentAccess,
      () => editBudgetedBrainDocument(application, request),
    );
  } catch (error) {
    logAgentWriteRefusal(error, request.refusalHandler ?? request.kind);
    throw error;
  }
}

async function editBudgetedBrainDocument<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
): Promise<BrainEdit<Kind>> {
  const budget = application.workBudget;
  const name = admissibleTarget(application, request.documentPath ?? request.body.documentPath);
  if (!budget || name === undefined) return editAdmittedBrainDocument(application, request);
  const { documents, loadingDocuments } = application.hocuspocus;
  const cold = !documents.has(name) && !loadingDocuments.has(name);
  return budget.run(cold ? COLD_DOCUMENT_WORK_COST : WARM_DOCUMENT_WORK_COST, async () => {
    const release = await reserveBrainEditDocument(
      application,
      name,
      sessionAgentKey(request),
      request.kind,
    ).catch((refusal: unknown) => {
      throw request.refusedBeforeWriting?.(refusal) ?? refusal;
    });
    try {
      return await editAdmittedBrainDocument(application, request);
    } finally {
      release();
    }
  });
}

export async function reserveBrainEditDocument(
  application: Pick<
    BrainEditingDependencies,
    'residentCapacity' | 'documentReadService' | 'hocuspocus' | 'sessionManager'
  >,
  name: DocumentPath,
  sessionKey: string,
  kind?: BrainEditRequest['kind'],
): Promise<() => void> {
  const { residentCapacity, documentReadService, hocuspocus, sessionManager } = application;
  let releaseResident: (() => void) | undefined;
  let releaseSession: (() => void) | undefined;
  const release = () => {
    releaseResident?.();
    releaseSession?.();
  };
  if ((kind === 'agent-patch' || kind === 'frontmatter-patch') && !documentReadService.exists(name))
    return release;
  const cold = !hocuspocus.documents.has(name) && !hocuspocus.loadingDocuments.has(name);
  const sessionReserved = (): boolean => {
    releaseSession ??= sessionManager.reserveSlot(name, sessionKey);
    return releaseSession !== undefined;
  };
  try {
    if (residentCapacity) {
      const loadingBytes = cold ? await residentCapacity.loadingCharge(name) : undefined;
      const residentReserved = (): boolean => {
        releaseResident ??= residentCapacity.reserve(name, loadingBytes);
        return releaseResident !== undefined;
      };
      if (!(await residentCapacity.reclaimUntil(residentReserved, name, loadingBytes)))
        throw residentLimitRefusal();
    }
    if (cold && !(await sessionManager.evictIdleUntil(sessionReserved))) {
      recordSessionLimitRefusal();
      throw new AgentSessionCapacityError(sessionManager.sessionLimit);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

function sessionAgentKey<Kind extends BrainEditKind>(request: BrainEditRequest<Kind>): string {
  return toBroadcasterKey(request.sessionId ?? request.agent.rawAgentId ?? request.actor);
}

function writeTargetPath(
  application: Pick<
    BrainEditingDependencies,
    'docRegistry' | 'documentReadService' | 'readOnlySkillNames'
  >,
  requested: string,
  extension: DocExtension | undefined,
): DocumentPath {
  const exact = storedPath(application.docRegistry, admittedPath(requested));
  if (application.documentReadService.exists(exact)) return exact;
  const created = storedPath(
    application.docRegistry,
    extension !== undefined && !isSupportedDocFile(requested)
      ? admittedNewPath(newPagePath(requested, extension), readOnlySkillsOf(application))
      : admittedCreatePath(requested, readOnlySkillsOf(application)),
  );
  if (created !== exact && application.documentReadService.exists(created))
    throw new BrainOperationError({
      status: 404,
      type: 'urn:openknowledge:error:document-not-found',
      title: 'Document not found.',
      options: {
        detail: `No document is at ${exact}. ${created} exists: address a document by its full path.`,
      },
    });
  return created;
}

function admissibleTarget(
  application: Pick<
    BrainEditingDependencies,
    'docRegistry' | 'documentReadService' | 'readOnlySkillNames'
  >,
  raw: unknown,
): DocumentPath | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return writeTargetPath(application, raw, undefined);
  } catch {
    return undefined;
  }
}

function renamedAwayRefusal(name: DocumentPath, movedTo: string): BrainOperationError {
  return new BrainOperationError({
    status: 409,
    type: 'urn:openknowledge:error:document-removed',
    title: 'Edit not applied: the document was renamed.',
    options: {
      detail: `${name} was renamed to ${movedTo}, so the edit was refused rather than creating a new page under the old name. Retrying will not help: re-read the document at ${movedTo} and re-apply your change there.`,
      extensions: { ...REFUSAL_OUTCOMES['urn:openknowledge:error:document-removed'] },
    },
  });
}

export function refuseRenamedAway(
  application: Pick<BrainEditingDependencies, 'documentReadService' | 'renamedOnDiskTo'>,
  name: DocumentPath,
): void {
  const movedTo = application.renamedOnDiskTo?.(name);
  if (movedTo !== undefined && application.documentReadService.exists(movedTo))
    throw renamedAwayRefusal(name, movedTo);
}

function assertCreatedOrPresent(
  application: Pick<BrainEditingDependencies, 'documentReadService'>,
  name: DocumentPath,
  result: DocCreateResult | undefined,
): void {
  if (result?.ok === false && result.reason === 'invalid-name') throw refusedDestination(name);
  if (result?.ok === false && result.reason === 'case-clash')
    throw caseClashProblem(name, result.clashesWith);
  if (result?.ok === false && result.reason === 'parent-collision') throw parentFolderCollision();
  if (result?.ok === false && result.reason === 'asset-collision')
    throw problem(409, 'name-collision', `A file named ${name} already exists.`);
  if (!result?.ok && result?.reason !== 'duplicate' && result?.reason !== 'name-collision')
    throw problem(400, 'reserved-document-name', 'Document cannot be created.');
  if (!result?.ok && !application.documentReadService.exists(name))
    throw problem(
      409,
      'document-already-exists',
      'A document or folder with an equivalent name already exists.',
    );
}

export async function createMissingBrainDocument(
  application: Pick<
    BrainEditingDependencies,
    | 'docRegistry'
    | 'documentReadService'
    | 'sessionManager'
    | 'createDocument'
    | 'readOnlySkillNames'
    | 'renamedOnDiskTo'
  >,
  requestedPath: string,
  attribution: AgentWriteAttribution,
): Promise<DocumentPath> {
  const path = writeTargetPath(application, requestedPath, undefined);
  if (application.documentReadService.exists(path)) return path;
  refuseRenamedAway(application, path);
  if (application.sessionManager.isClosingDocument(path)) throw documentClosingRefusal();
  const result = await application.createDocument?.(path, attribution);
  if (result?.ok) return result.path;
  assertCreatedOrPresent(application, path, result);
  return path;
}

async function editAdmittedBrainDocument<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
): Promise<BrainEdit<Kind>> {
  let writing = false;
  const markWriting = (name: DocumentPath): void => {
    if (writing || !request.presence) return;
    writing = true;
    request.presence.writing(name);
  };
  try {
    return await editPresentBrainDocument(application, request, markWriting);
  } finally {
    if (writing) request.presence?.settled();
  }
}

async function editPresentBrainDocument<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
  markWriting: (name: DocumentPath) => void,
): Promise<BrainEdit<Kind>> {
  const { kind, body, agent, actor, summary, attribution } = request;
  const { suppliedWriterId } = agent;
  const patch = kind === 'agent-patch' ? AgentPatchRequestSchema.parse(body) : undefined;
  const frontmatter =
    kind === 'frontmatter-patch' ? FrontmatterPatchRequestSchema.parse(body) : undefined;
  const input =
    patch || frontmatter
      ? {
          documentPath: (patch ?? frontmatter)?.documentPath,
          markdown: '',
          position: 'patch' as const,
          extension: undefined,
        }
      : (request.wholeFileWrite ? WholeFileWriteRequestSchema : AgentWriteMdRequestSchema).parse(
          body,
        );
  const requested = request.documentPath ?? input.documentPath ?? '';
  let name = writeTargetPath(application, requested, input.extension);
  refuseBuiltinSkillFile(readOnlySkillsOf(application), name);
  const resourceAccess = request.resourceAccess;
  const disk = resourceAccess?.scope === 'documents' ? undefined : application.agentWriteDisk;
  const documentAuthority = resourceAccess?.documentAccess
    ? await requireEffectiveDocumentAuthority(
        { ...resourceAccess, documentAccess: resourceAccess.documentAccess },
        request.actionAccess,
        () => ({
          documentId: application.docRegistry.idForPath(name),
          exists: application.documentReadService.exists(name),
        }),
        'can_edit',
      ).catch((error: unknown) => {
        throw request.refusedBeforeWriting?.(error) ?? error;
      })
    : undefined;
  const acquired = documentAuthority ?? (await request.actionAccess?.require());
  const recorded = recordBrainActionAuthority(acquired);
  const { authority } = recorded;
  try {
    assertBrainMutationAuthority(authority);
  } catch (error) {
    throw request.refusedBeforeWriting?.(error) ?? error;
  }
  if (application.sessionManager.isClosingDocument(name)) throw documentClosingRefusal();
  if (
    !frontmatter &&
    input.extension !== undefined &&
    application.documentReadService.exists(name) &&
    isTextOnlyDoc(name)
  )
    throw pageOverTextDocument(name);
  let created = false;
  if (!application.documentReadService.exists(name)) {
    refuseSymlinkedPaths(application.findSymlink, 'edit', [name]);
    if (documentAuthority && !documentAuthority.canCreate)
      throw problem(404, 'document-not-found', 'Document not found.');
    if (
      request.documentId !== undefined &&
      application.docRegistry.idForPath(name) !== request.documentId
    )
      throw documentClosingRefusal();
    refuseRenamedAway(application, name);
    if (typeof request.refuseMissing === 'function') throw request.refuseMissing();
    if (
      patch ||
      frontmatter ||
      request.ifMatch !== undefined ||
      request.ifMatchHeader !== undefined ||
      request.refuseMissing
    )
      throw problem(404, 'document-not-found', 'Document not found.');
    const { uploadFile } = application;
    const storeFile = async (path: string) => {
      if (!uploadFile) throw new Error('This brain stores no files.');
      const created = await createStoredFile(
        { attribution, actionAccess: request.actionAccess },
        authority,
        path,
        uploadFile,
        new TextEncoder().encode(input.markdown),
      );
      return answerCommitted(async () => ({
        answer: EDIT_ANSWERS[kind].parse(
          agentWriteMdResponse({
            appliedAt: new Date().toISOString(),
            summary: summaryResponseFields(summary).response,
            brokenLinks: [],
            brokenLinkSuppression: null,
          }),
        ),
        documentPath: storedDocumentPath(created.path),
        source: input.markdown,
      }));
    };
    if (
      uploadFile &&
      input.extension === undefined &&
      createsStoredFile(requested, input.markdown, catalogRouteScope(application.docRegistry))
    ) {
      if (request.refuseStoredFile) throw storedFileRefusal(requested);
      return storeFile(admittedPath(requested));
    }
    markWriting(name);
    let seeded: { source: string; divergence: AgentWriteContentDivergence | undefined } | undefined;
    let overLine: number | undefined;
    const line = application.pageGrowthLimit;
    if (authority || line !== undefined) {
      if (authority && (!application.createDocumentWithContent || application.prepareEdit))
        throw problem(
          501,
          'not-implemented',
          'Atomic authorized document creation is unavailable.',
        );
      const { source, divergence } = draftSource(name, input, suppliedWriterId);
      const bytes = documentSourceBytes(source);
      if (line !== undefined && growsPastPageLine(0, bytes, line)) overLine = bytes;
      else if (authority) {
        recordWriteDivergence(request, name, input.position ?? 'append', divergence);
        seeded = { source, divergence };
      }
    }
    if (overLine !== undefined && line !== undefined) {
      if (uploadFile && request.actionAccess && !request.refuseStoredFile) return storeFile(name);
      throw problem(
        413,
        'payload-too-large',
        `${name} was not created: the ${pageGrowthLimitDetail(overLine, line)}`,
      );
    }
    const result = seeded
      ? await application.createDocumentWithContent?.(name, attribution, seeded.source, authority)
      : await application.createDocument?.(name, attribution, authority);
    created = result?.ok === true;
    if (result?.ok) name = result.path;
    if (result?.ok && seeded)
      return answerCreated(application, request, disk, name, seeded.source, seeded.divergence);
    assertCreatedOrPresent(application, name, result);
  }
  if (frontmatter && isTextOnlyDoc(name))
    throw problem(
      400,
      'frontmatter-edit-not-supported',
      'A code, config, text or diagram file has no frontmatter; change it with find and replace.',
    );
  const before =
    disk === undefined || created || request.diskIntake === 'at-save'
      ? undefined
      : await disk.beforeWrite(name, AGENT_WRITE_INTAKE_BUDGET_MS);
  if (before?.kind === 'refused') {
    const refusal = new DocumentInConflictError({ file: name, intakeRefusal: before.reason });
    throw request.refusedBeforeWriting?.(refusal) ?? refusal;
  }
  const diskWarning =
    before?.kind === 'taken-in'
      ? buildReconcileWarning({
          reconciled: true,
          baseBytes: before.baseBytes,
          diskBytes: before.diskBytes,
          mergeOutcome: before.mergeOutcome,
          ...(before.keptBlocks === undefined ? {} : { keptBlocks: before.keptBlocks }),
        })
      : undefined;
  let writtenId: DocId | undefined;
  const edited = await application.sessionManager.withSessions(async (getSession) => {
    const session = await getSession(name, sessionAgentKey(request), {
      displayName: agent.displayName,
      clientName: agent.clientName,
      colorSeed: agent.colorSeed ?? actor,
    }).catch((cause: unknown) => {
      const refusal = admissionRefusalOf(cause) ?? cause;
      throw created
        ? refusalAfterCreating(refusal)
        : (request.refusedBeforeWriting?.(refusal) ?? refusal);
    });
    markWriting(name);
    const prepared =
      resourceAccess?.scope === 'documents'
        ? undefined
        : await application.prepareEdit?.(session, name, request);
    const { resolveEmbed } = application;
    const embedResolver =
      resourceAccess?.scope === 'documents'
        ? undefined
        : (prepared?.embedResolver ??
          (resolveEmbed && request.kind !== 'frontmatter-patch'
            ? { resolveEmbed, sourcePath: name }
            : undefined));
    let divergence: AgentWriteContentDivergence | undefined;

    let changedKeys: string[] = [];
    let properties: FrontmatterMap = {};
    let produced: string | undefined;
    const owner = await application
      .admitDocument?.(name, session.dc.document)
      .catch((refusal: unknown) => {
        throw created
          ? refusalAfterCreating(refusal)
          : refusal instanceof DocumentClosingError
            ? (request.refusedBeforeWriting?.(refusal) ?? refusal)
            : refusal;
      });
    let appliedToLiveDocument = false;
    let ownLiveTransaction: Transaction | undefined;
    const markAppliedToLiveDocument = (
      _update: Uint8Array,
      _origin: unknown,
      _document: unknown,
      transaction: Transaction,
    ): void => {
      if (transaction === ownLiveTransaction) appliedToLiveDocument = true;
    };
    const capture = stagedAgentWrite();
    let disposeEffect: (() => void) | undefined;
    const liveDocument = session.dc.document;
    liveDocument.on('update', markAppliedToLiveDocument);
    try {
      if (application.admitsWrite?.(session.dc.document, name) === false) {
        const refusal = new DocumentClosingError(name);
        throw created ? refusal : (request.refusedBeforeWriting?.(refusal) ?? refusal);
      }
      if (!patch && !frontmatter)
        agentWritePreDrain(session.dc.document, input.markdown, input.position ?? 'append');
      const append = application.writeContent(
        session,
        name,
        attribution,
        (document: NamedDocument, write?: AgentWriteContext) => {
          if (document === session.dc.document)
            document.once('afterTransaction', (transaction) => {
              ownLiveTransaction = transaction;
            });
          disposeEffect?.();
          disposeEffect = armAgentEffect(application, request, session, document);
          const target = capture.target(session.dc.document, document);
          writtenId ??= application.docRegistry.idForPath(name);
          if (request.documentId !== undefined && writtenId !== request.documentId)
            throw documentClosingRefusal();
          if (writtenId !== undefined)
            application.sessionManager.adoptAgentCreates(writtenId, session.dc.document);
          const beforeSource = document.getText('source').toString();
          if (request.ifMatch !== undefined || request.ifMatchHeader !== undefined) {
            const current = documentEtag(
              writtenId ?? documentIdOf(application.docRegistry, name),
              beforeSource,
            );
            if (
              (request.ifMatch !== undefined && current !== request.ifMatch) ||
              !ifMatchSatisfied(request.ifMatchHeader ?? null, current, true)
            )
              throw new StaleEtagError(current);
          }
          const beforeBlocks = request.flash && !frontmatter ? snapshotBlocks(document) : undefined;
          if (patch) {
            const full = document.getText('source').toString();
            const textOnly = isTextOnlyDoc(name);
            const bodyStart = textOnly ? 0 : stripFrontmatter(full).frontmatter.length;
            const matches = findMatches(full, patch.find, {
              from: bodyStart,
              occurrence: patch.occurrence ?? 1,
            });
            if (patch.occurrence === undefined && matches.count > 1)
              throw new SeveralMatchesError(
                matches.count,
                matchLines(full, matches.offsets),
                documentEtag(writtenId ?? documentIdOf(application.docRegistry, name), full),
              );
            if (matches.count === 0 && bodyStart > 0 && full.includes(patch.find)) {
              recordAgentPatchFmTouch('intersect');
              throw problem(
                400,
                'frontmatter-edit-not-supported',
                'The text is only in the frontmatter, which find and replace does not change; change properties with the frontmatter edit.',
              );
            }
            const pos = matches.offsets[(patch.occurrence ?? 1) - 1];
            if (pos === undefined) {
              console.warn(
                JSON.stringify({
                  event: 'agent-patch-find-mismatch',
                  'doc.name': name,
                  findLength: patch.find.length,
                  replaceLength: patch.replace.length,
                  hadOccurrence: patch.occurrence !== undefined,
                }),
              );
              incrementAgentPatchFindMismatches();
              throw problem(404, 'target-not-found', 'Text not found in document.');
            }
            const next = full.slice(0, pos) + patch.replace + full.slice(pos + patch.find.length);
            if (!textOnly && bodyStart === 0 && stripFrontmatter(next).frontmatter !== '') {
              recordAgentPatchFmTouch('promoted');
              throw problem(
                400,
                'frontmatter-edit-not-supported',
                'Use frontmatter-patch to change frontmatter.',
              );
            }
            divergence = applyAgentMarkdownWrite(
              target,
              textOnly ? next : stripFrontmatter(next).body,
              'patch',
              embedResolver,
              prepared?.precomputed,
              agentWriteLossDetect(session),
              suppliedWriterId,
              write,
            );
          } else if (frontmatter) {
            const live = document.getText('source').toString();
            const { source } = splitDocumentHeadBom(live);
            const { fenced, body: currentBody } = detectFmRegion(source);
            const result = applyPatchToFm(fenced, frontmatter.patch, frontmatter.listChanges);
            if (!result.ok) {
              throw new BrainOperationError({
                status: 400,
                type: 'urn:openknowledge:error:invalid-frontmatter-patch',
                title: 'Frontmatter patch rejected: schema validation failed.',
                options: { extensions: { fieldErrors: frontmatterFieldErrors(result.error) } },
              });
            }
            const stored = storedProperties(fenced);
            properties = storedProperties(result.nextFenced);
            changedKeys = [
              ...Object.keys(frontmatter.patch),
              ...Object.keys(frontmatter.listChanges ?? {}),
            ].filter((key) => JSON.stringify(stored[key]) !== JSON.stringify(properties[key]));
            if (result.nextFenced !== fenced) {
              const separator =
                fenced === '' && currentBody !== '' && !currentBody.startsWith('\n') ? '\n' : '';
              const next = composeWithDerivedFrontmatter(
                result.nextFenced,
                separator + currentBody,
              ).md;
              const written = live.slice(0, live.length - source.length) + next;
              write?.admit(written, 'unbounded');
              composeAndWriteRawBody(
                document,
                written,
                'agent',
                embedResolver,
                prepared?.precomputed,
              );
            }
          } else {
            divergence = applyAgentMarkdownWrite(
              target,
              input.markdown,
              input.position ?? 'append',
              embedResolver,
              prepared?.precomputed,
              agentWriteLossDetect(session),
              suppliedWriterId,
              write,
            );
          }
          recordWriteDivergence(request, name, input.position ?? 'append', divergence);
          produced = document.getText('source').toString();
          if (request.flash && beforeBlocks && produced !== beforeSource) {
            const agentId = request.flash.agentId;
            const changedBlocks =
              changedBlockRange(beforeBlocks, snapshotBlocks(document)) ?? undefined;
            const entry: AgentFlashEntry = {
              agentId,
              ...(request.flash.threadId === undefined ? {} : { threadId: request.flash.threadId }),
              ...(request.flash.principalId === undefined
                ? {}
                : { principalId: request.flash.principalId }),
              timestamp: Date.now(),
              type: 'insert',
              description: `${patch ? 'Patched' : 'Added'} (${agent.displayName}): ${(
                patch?.find ?? input.markdown
              )
                .trim()
                .slice(0, 50)}`,
              ...(changedBlocks !== undefined ? { changedBlocks } : {}),
            };
            publishAgentFlash(document, entry);
          }
        },
        authority,
        capture.onCommitted,
        owner,
        agentWriteLiveRoute(
          session.dc.document,
          input.markdown,
          input.position ?? 'append',
          prepared?.precomputed,
          agentWriteLossDetect(session),
        ),
      );
      try {
        await append;
      } catch (error) {
        if (
          recorded.isRefusal(error) ||
          error instanceof StaleEtagError ||
          error instanceof SeveralMatchesError
        )
          throw error;
        if (
          created &&
          (error instanceof BrainBusyError || error instanceof AgentSessionCapacityError)
        )
          throw refusalAfterCreating(error);
        if (error instanceof BrainOperationError || isAgentWriteProblem(error)) throw error;
        throw new BrainOperationError(
          agentAppendFailure(
            error,
            !appliedToLiveDocument,
            application.segmentRefusalCause?.(liveDocument),
          ),
          {
            cause: error,
          },
        );
      }
    } finally {
      liveDocument.off('update', markAppliedToLiveDocument);
      disposeEffect?.();
      await owner?.finish();
    }
    return answerCommitted(async () => {
      application.signal('session-activity');
      const source = session.dc.document.getText('source').toString();
      application.onWritten?.(source);
      const result = await editResponse(
        application,
        name,
        summary,
        source,
        divergence,
        resourceAccess?.scope === 'documents',
        diskWarning,
      );
      return {
        result: frontmatter ? { ...result, changedKeys, properties } : result,
        source: produced ?? source,
        diverged: divergence !== undefined,
      };
    });
  });
  return answerCommitted(async () => {
    const intake = !created && (request.diskIntake === 'at-save' || before?.kind === 'deferred');
    const settled = await settledOnDisk(disk, name, before, intake, edited.diverged);
    return {
      answer: EDIT_ANSWERS[kind].parse({ ...edited.result, ...settled?.fields }),
      documentPath: name,
      ...(writtenId === undefined ? {} : { documentId: writtenId }),
      source: edited.source,
      ...heldSaveOf(settled),
    };
  });
}

function draftSource(
  name: DocumentPath,
  input: {
    readonly markdown: string;
    readonly position?: Parameters<typeof applyAgentMarkdownWrite>[2];
  },
  suppliedWriterId: Parameters<typeof applyAgentMarkdownWrite>[6],
): { source: string; divergence: AgentWriteContentDivergence | undefined } {
  const draft = new Document(name);
  try {
    const divergence = applyAgentMarkdownWrite(
      draft,
      input.markdown,
      input.position ?? 'append',
      undefined,
      undefined,
      undefined,
      suppliedWriterId,
    );
    return { source: draft.getText('source').toString(), divergence };
  } finally {
    draft.destroy();
  }
}

function answerCreated<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
  disk: AgentWriteDisk | undefined,
  name: DocumentPath,
  source: string,
  divergence: AgentWriteContentDivergence | undefined,
): Promise<BrainEdit<Kind>> {
  return answerCommitted(async () => {
    application.signal('session-activity');
    application.onWritten?.(source);
    const answer = await editResponse(
      application,
      name,
      request.summary,
      source,
      divergence,
      request.resourceAccess?.scope === 'documents',
    );
    const settled = await settledOnDisk(disk, name, undefined, false, divergence !== undefined);
    return {
      answer: EDIT_ANSWERS[request.kind].parse({ ...answer, ...settled?.fields }),
      documentPath: name,
      source,
      ...heldSaveOf(settled),
    };
  });
}

async function settledOnDisk(
  disk: AgentWriteDisk | undefined,
  name: DocumentPath,
  before: AgentWriteIntake | undefined,
  intake: boolean,
  diverged: boolean,
): Promise<HostWriteSettled | undefined> {
  return disk === undefined ? undefined : settleHostWrite(disk, name, before, intake, diverged);
}

export async function settleHostWrite(
  disk: AgentWriteDisk,
  name: DocumentPath,
  before: AgentWriteIntake | undefined,
  intake: boolean,
  diverged: boolean,
  change: HeldChange = 'write',
): Promise<HostWriteSettled> {
  const settle = await disk
    .afterWrite(name, { intake, budgetMs: AGENT_WRITE_SETTLE_BUDGET_MS })
    .then(
      (answer) => {
        if (!answer.saved)
          console.warn(
            JSON.stringify({
              event: 'agent-write-save-unconfirmed',
              'doc.name': name,
              reason: answer.reason,
              ...(answer.reason === 'conflict' && answer.intakeRefusal !== undefined
                ? { intakeRefusal: answer.intakeRefusal }
                : {}),
              ...(answer.reason === 'path-held'
                ? { hazard: answer.hazard, heldPath: answer.heldPath }
                : {}),
              ...(answer.reason === 'write-error' ? { heldPath: answer.heldPath } : {}),
            }),
          );
        return answer;
      },
      (error: unknown): AgentWriteSettle => {
        console.warn(
          JSON.stringify({
            event: 'agent-write-settle-failed',
            'doc.name': name,
            error: serializeError(error),
          }),
        );
        return { saved: false, reason: 'late' };
      },
    );
  const fields = outcomeOfHostWrite(before, settle, diverged);
  const detail = hostWriteHoldDetail(settle, change);
  return {
    fields: { ...fields, detail: detail ?? null },
    heldSave: holdOfHostWrite(settle),
  };
}

interface HostWriteSettled {
  readonly fields: AgentWriteOutcomeFields & { readonly detail: string | null };
  readonly heldSave: HeldSave | undefined;
}

function heldSaveOf(settled: HostWriteSettled | undefined): { readonly heldSave?: HeldSave } {
  return settled?.heldSave === undefined ? {} : { heldSave: settled.heldSave };
}

function armAgentEffect<Kind extends BrainEditKind>(
  application: BrainEditingDependencies,
  request: BrainEditRequest<Kind>,
  session: { agentId: string; origin: unknown },
  document: NamedDocument,
): (() => void) | undefined {
  if (application.recordAgentEffects !== true || request.kind === 'frontmatter-patch')
    return undefined;
  const { agent, actor } = request;
  return captureEffect(
    document.getText('source'),
    session.agentId,
    session.origin,
    agent.colorSeed ?? agent.rawAgentId ?? actor,
    agent.clientName,
  );
}

function refusalAfterCreating(refusal: unknown): unknown {
  if (refusal instanceof BrainBusyError)
    return new BrainOperationError(brainBusyWithoutCommitClaim(refusal), { cause: refusal });
  if (refusal instanceof AgentSessionCapacityError)
    return new BrainOperationError(agentSessionCapacityWithoutCommitClaim(), { cause: refusal });
  return refusal;
}

async function answerCommitted<T>(answer: () => Promise<T>): Promise<T> {
  try {
    return await answer();
  } catch (error) {
    throw new CommittedChangeError(error, 'answer', {});
  }
}

function recordWriteDivergence<Kind extends BrainEditKind>(
  request: BrainEditRequest<Kind>,
  name: DocumentPath,
  position: string,
  divergence: AgentWriteContentDivergence | undefined,
) {
  if (request.kind !== 'frontmatter-patch')
    recordContentDivergenceGate(request.divergenceHandler ?? request.kind, divergence);
  if (divergence)
    console.warn(
      JSON.stringify({
        event: 'agent-write-content-divergence',
        'doc.name': name,
        position,
        intendedBytes: divergence.intendedBytes,
        actualBytes: divergence.actualBytes,
        byteDelta: divergence.byteDelta,
        'agent.id': request.agent.rawAgentId ?? request.actor,
        'agent.client_name': request.agent.clientName,
      }),
    );
}

export async function editResponse(
  application: BrainEditingDependencies,
  name: DocumentPath,
  summary: NormalizedSummary,
  source: string,
  divergence?: AgentWriteContentDivergence,
  documentScoped = false,
  diskWarning?: DiskEditReconciledWarning,
) {
  const links = documentScoped
    ? undefined
    : {
        admitted: await application.docRegistry.admittedNames(),
        targets: application.writeAdvisoryTargets(),
      };
  const writeAdvisor = createWriteAdvisor();
  const [render, advice] = await Promise.all([
    validateMermaidFences(source, name).catch(() => undefined),
    writeAdvisor({
      documentPath: name,
      source,
      ...(links === undefined ? {} : { links }),
    }),
  ]);
  return agentWriteMdResponse(
    {
      appliedAt: new Date().toISOString(),
      summary: summaryResponseFields(summary).response,
      brokenLinks: advice.brokenLinks,
      brokenLinkSuppression: advice.brokenLinkSuppression ?? null,
    },
    divergence,
    [
      ...(diskWarning === undefined ? [] : [diskWarning]),
      ...(render ?? []),
      ...(isTextOnlyDoc(name) ? [] : componentPropWarnings(source, BUILT_IN_COMPONENTS)),
    ],
  );
}

function frontmatterFieldErrors(editError: FmEditError): Record<string, string> {
  switch (editError.kind) {
    case 'invalid_value':
      return { [editError.key]: editError.reason };
    case 'reserved_key':
      return { [editError.key]: `'${editError.key}' is reserved` };
    case 'unknown_key':
      return { [editError.key]: `'${editError.key}' is not a recognized key` };
    case 'duplicate_target':
      return { [editError.key]: `'${editError.key}' appears more than once` };
    case 'reorder_mismatch':
      return {
        __region__: `frontmatter reorder mismatch (expected: ${editError.expected.join(', ')}; got: ${editError.got.join(', ')})`,
      };
    case 'reorder_changes_values':
      return { __region__: 'the order would change the value of a property' };
    case 'change_not_verified':
      return { __region__: 'the change could not be checked; make it in source mode' };
    case 'region_too_large':
      return {
        __region__: `frontmatter region too large (${editError.bytes} > ${editError.limit} bytes)`,
      };
    case 'parse_failed':
      return { __region__: `frontmatter region unparseable: ${editError.reason}` };
    case 'invalid_path':
      return {
        [editError.path.map(String).join('.') || '__path__']: editError.reason,
      };
    default: {
      const _exhaustive: never = editError;
      return {
        __region__: `unhandled frontmatter edit error (${String(_exhaustive)})`,
      };
    }
  }
}

function readOnlySkillsOf(
  application: Pick<BrainEditingDependencies, 'readOnlySkillNames'>,
): ReadonlySet<string> {
  return application.readOnlySkillNames ?? INTERNAL_BUNDLE_SKILL_NAMES;
}
