import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import {
  type AdvisoryWarning,
  type ContentDivergenceWarning,
  formatDocumentVersion,
  parseFrontmatterRecord,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { SkippedLinkPageReason } from '@inkeep/openknowledge-core/schemas/api';
import {
  MOVES_REPORT_ADVISORIES,
  RUNNER_REPORT_ADVISORIES,
  withAdvisorySpelling,
} from '../advisory-spelling.ts';
import { assetReferenceNeedles } from '../asset-reference-candidates.ts';
import { isSupportedDocFile, wikiLinkStem } from '../doc-extensions.ts';
import type { DocumentAdvisories } from '../link-advisory-policy.ts';
import { type EnrichedPath, LEGACY_EXEC_NAME } from '../mcp/brain/definitions/exec-enrichment.ts';
import { extractFirstHeading } from '../page-identity.ts';
import { getLogger } from '../runtime-logger.ts';
import type { LinkRewriteStop } from '../services/store-rename-references.ts';
import type {
  CommittedDocumentVersion,
  HistoryReadRefusal,
  StoredHeadVersion,
  StoredTextAt,
} from '../storage/providers.ts';
import { registryLinkTargetKeys, type WriteTargetInventory } from '../write-advisory-links.ts';
import {
  ASSET_LINK_SEARCH_LIMIT,
  type CrdtFileSystemDeps,
  type ReadLogEntry,
  type StagedChanges,
  type StagedDocument,
  textDigest,
} from './crdt-fs.ts';
import { type FindBacklinks, type FindMentions, linksToAny } from './exec-backlinks.ts';

const log = getLogger('bash:exec-report');

const ENRICHED_PATHS_LIMIT = 50;
const ADVISED_DOCUMENTS_LIMIT = 50;
const ADVISORY_TEXT_BUDGET = 256 * 1024;
const BACKLINK_LOOKUP_LIMIT = 10;
const BACKLINKS_LISTED = 5;

export type AdviseDocument = (
  documentPath: DocumentPath,
  source: string,
) => Promise<DocumentAdvisories>;

interface WrittenPageAdvisory {
  readonly path: string;
  readonly digest: string;
  readonly advisories: DocumentAdvisories;
}

interface Measured {
  readonly bytes: number;
}

interface ReadPageReport {
  readonly path: string;
  readonly version: string;
  readonly identity: Pick<EnrichedPath, 'title' | 'frontmatter'>;
  readonly lint?: Measured & { readonly advisories: DocumentAdvisories };
}

export interface RunnerReport {
  readonly writes: readonly WrittenPageAdvisory[];
  readonly reads: readonly ReadPageReport[];
  readonly linkTargetsKey: string;
}

export function linkTargetsKey(inventory: WriteTargetInventory): string {
  return textDigest(JSON.stringify([...registryLinkTargetKeys(inventory)].sort()));
}

interface BudgetLeft {
  readonly documents: number;
  readonly bytes: number;
}

interface MovesRequest {
  readonly movedDocs: StagedChanges['movedDocs'];
  readonly renamedFolders: StagedChanges['catalog']['renamedFolders'];
  readonly writtenPaths: readonly string[];
  readonly relinked: readonly DocumentPath[];
}

export interface RemoteMovesInput extends MovesRequest {
  readonly budgetLeft: BudgetLeft;
}

export interface MovesReport {
  readonly advisories: readonly PathAdvisory[];
  readonly unsearched: readonly UnsearchedMove[];
  readonly failedChecks: readonly string[];
  readonly unvalidated: readonly string[];
  readonly refused: readonly RefusedReplay[];
  readonly budgetLeft: BudgetLeft;
}

interface ExecReportDeps {
  readonly ledger: Pick<CrdtFileSystemDeps['ledger'], 'readStoredTextAt'>;
  readonly corpus?: Pick<CrdtFileSystemDeps['corpus'], 'readMirroredHead'>;
  readonly advise: AdviseDocument;
  readonly linkTargets?: WriteTargetInventory;
  readonly backlinks?: FindBacklinks;
  readonly mentions?: FindMentions;
  readonly remoteMoves?: (input: RemoteMovesInput) => Promise<MovesReport>;
}

interface ExecReportRequest {
  readonly reads: readonly ReadLogEntry[];
  readonly documents: StagedChanges['documents'];
  readonly movedDocs: StagedChanges['movedDocs'];
  readonly renamedFolders: StagedChanges['catalog']['renamedFolders'];
  readonly committed: readonly CommittedDocumentVersion[];
  readonly createdPaths?: ReadonlyMap<DocumentPath, DocumentPath>;
  readonly relinked?: readonly DocumentPath[];
  readonly adviseReads: boolean;
  readonly runner?: RunnerReport;
}

function versionToken(version: StoredHeadVersion): string {
  return formatDocumentVersion(version.epoch, version.seq);
}

interface PathAdvisory extends DocumentAdvisories {
  readonly path: string;
}

interface UnsearchedMove {
  readonly from: string;
  readonly root: string;
  readonly cause: 'search-limit' | 'search-unavailable';
}

interface RefusedReplay {
  readonly path: string;
  readonly reason: HistoryReadRefusal['reason'] | 'quarantined';
}

export interface ExecReport {
  readonly enrichedPaths: readonly EnrichedPath[];
  readonly readPathCount: number;
  readonly advisories: readonly PathAdvisory[];
  readonly unvalidatedPaths: readonly string[];
  readonly refusedReplays: readonly RefusedReplay[];
  readonly unsearchedMoves: readonly UnsearchedMove[];
  readonly failedMoveChecks: readonly string[];
  readonly links?: ExecLinkRewrite;
  readonly failure?: string;
}

export interface ExecLinkRewrite {
  readonly movedPaths: readonly string[];
  readonly rewrittenPages: number;
  readonly skipped: readonly { readonly path: string; readonly reason: SkippedLinkPageReason }[];
  readonly notRewritten?: LinkRewriteStop;
}

function markdownIdentity(text: string): Pick<EnrichedPath, 'title' | 'frontmatter'> {
  const frontmatter = parseFrontmatterRecord(text) ?? {};
  const declared = typeof frontmatter.title === 'string' ? frontmatter.title.trim() : '';
  const title = declared === '' ? extractFirstHeading(stripFrontmatter(text).body) : declared;
  return title === undefined ? { frontmatter } : { title, frontmatter };
}

function contentDivergence(
  intended: { readonly bytes: number; readonly digest: string },
  committed: string,
): ContentDivergenceWarning | undefined {
  if (textDigest(committed) === intended.digest) return undefined;
  const actualBytes = Buffer.byteLength(committed, 'utf8');
  return {
    kind: 'content_divergence',
    intendedBytes: intended.bytes,
    actualBytes,
    byteDelta: actualBytes - intended.bytes,
    divergenceType: 'merged-content-mismatch',
    hint: 'Edits made since this command read the file merged into what it wrote. Re-read the file before editing it again.',
  };
}

function landedUnmerged(document: StagedDocument, version: StoredHeadVersion): boolean {
  const base = document.baseVersion;
  return base === undefined
    ? version.seq === 1
    : version.epoch === base.epoch && version.seq === base.seq + 1;
}

function measure(text: string): Measured {
  return { bytes: Buffer.byteLength(text, 'utf8') };
}

const FULL_BUDGET: BudgetLeft = { documents: ADVISED_DOCUMENTS_LIMIT, bytes: ADVISORY_TEXT_BUDGET };

class Validation {
  private bytes: number;
  private documents: number;
  private readonly advise: AdviseDocument;
  private readonly ledger: ExecReportDeps['ledger'];
  private readonly corpus: ExecReportDeps['corpus'];
  private readonly replays = new Map<string, Promise<StoredTextAt>>();
  readonly unvalidated: string[] = [];
  readonly refused: RefusedReplay[] = [];

  constructor(
    ledger: ExecReportDeps['ledger'],
    advise: AdviseDocument,
    budget = FULL_BUDGET,
    corpus?: ExecReportDeps['corpus'],
  ) {
    this.ledger = ledger;
    this.corpus = corpus;
    this.advise = advise;
    this.documents = budget.documents;
    this.bytes = budget.bytes;
  }

  left(): BudgetLeft {
    return { documents: this.documents, bytes: this.bytes };
  }

  spendTo(left: BudgetLeft): void {
    this.documents = Math.min(this.documents, left.documents);
    this.bytes = Math.min(this.bytes, left.bytes);
  }

  exhausted(): boolean {
    return this.documents === 0;
  }

  admit(path: string, measured: Measured): boolean {
    if (this.documents === 0) {
      this.unvalidated.push(path);
      return false;
    }
    this.documents -= 1;
    if (measured.bytes > this.bytes) {
      this.unvalidated.push(path);
      return false;
    }
    this.bytes -= measured.bytes;
    return true;
  }

  async run(
    path: string,
    documentPath: DocumentPath,
    text: string,
    advise: AdviseDocument = this.advise,
  ): Promise<DocumentAdvisories | undefined> {
    if (!isSupportedDocFile(path)) return { warnings: [], brokenLinks: [] };
    return this.admit(path, measure(text)) ? advise(documentPath, text) : undefined;
  }

  replay(
    documentPath: DocumentPath,
    version: StoredHeadVersion | undefined,
  ): Promise<StoredTextAt> {
    const key = `${documentPath}@${version ? versionToken(version) : 'head'}`;
    let replayed = this.replays.get(key);
    if (replayed === undefined) {
      replayed = this.storedText(documentPath, version);
      this.replays.set(key, replayed);
    }
    return replayed;
  }

  private async storedText(
    documentPath: DocumentPath,
    version: StoredHeadVersion | undefined,
  ): Promise<StoredTextAt> {
    if (version === undefined || this.corpus === undefined)
      return this.ledger.readStoredTextAt(documentPath, version);
    const mirrored = await this.corpus.readMirroredHead(documentPath).catch((error: unknown) => {
      log.warn(
        { err: error, documentPath },
        'exec could not read the stored markdown for its report; replaying the page instead',
      );
      return undefined;
    });
    return mirrored?.ok === true && versionToken(mirrored.version) === versionToken(version)
      ? { ok: true, content: mirrored.content, version }
      : this.ledger.readStoredTextAt(documentPath, version);
  }

  async textAt(
    path: string,
    documentPath: DocumentPath,
    version: StoredHeadVersion | undefined,
  ): Promise<string | undefined> {
    const replayed = await this.replay(documentPath, version);
    if (replayed.ok) return replayed.content;
    if (replayed.reason === 'not-found') return undefined;
    this.refused.push({
      path,
      reason:
        replayed.reason === 'version-unreadable' && replayed.cause === 'quarantined'
          ? 'quarantined'
          : replayed.reason,
    });
    return undefined;
  }
}

function legacyExecStem(path: DocumentPath): string {
  const stem = wikiLinkStem(path);
  return stem === '' || stem.endsWith('/') ? path : stem;
}

function readPathsOf(
  reads: readonly ReadLogEntry[],
  afterCommand: (read: ReadLogEntry) => ReadLogEntry = (read) => read,
): Map<string, ReadLogEntry> {
  const readPaths = new Map<string, ReadLogEntry>();
  for (const read of reads.map(afterCommand)) {
    if (!readPaths.has(read.path)) readPaths.set(read.path, read);
  }
  return readPaths;
}

function readAfterCommand(
  movedDocs: ExecReportRequest['movedDocs'],
  committed: ReadonlyMap<string, StoredHeadVersion>,
): (read: ReadLogEntry) => ReadLogEntry {
  const movedTo = new Map(movedDocs.map((move) => [move.from, move.to]));
  return (read) => {
    const moved = movedTo.get(read.documentPath);
    const path = moved ?? read.path;
    const documentPath = moved ?? read.documentPath;
    return { path, documentPath, version: committed.get(documentPath) ?? read.version };
  };
}

function countedOnMain(deps: ExecReportDeps) {
  const counts = { replayed: 0, advised: 0, mentionScans: 0 };
  const { mentions } = deps;
  return {
    counts,
    ledger: {
      readStoredTextAt: (name: DocumentPath, version?: StoredHeadVersion) => {
        counts.replayed += 1;
        return deps.ledger.readStoredTextAt(name, version);
      },
    },
    advise: ((documentPath, source) => {
      counts.advised += 1;
      return deps.advise(documentPath, source);
    }) satisfies AdviseDocument,
    mentions:
      mentions &&
      (((roots) => {
        counts.mentionScans += 1;
        return mentions(roots);
      }) satisfies FindMentions),
  };
}

export async function buildExecReport(
  deps: ExecReportDeps,
  request: ExecReportRequest,
): Promise<ExecReport> {
  const runnerReport =
    request.runner === undefined
      ? undefined
      : withAdvisorySpelling(request.runner, RUNNER_REPORT_ADVISORIES, 'published');
  const versions = new Map(request.committed.map((entry) => [entry.documentName, entry.version]));
  const readPaths = readPathsOf(request.reads, readAfterCommand(request.movedDocs, versions));
  const onMain = countedOnMain(deps);
  const validation = new Validation(onMain.ledger, onMain.advise, FULL_BUDGET, deps.corpus);
  const ranReads = new Map(
    (runnerReport?.reads ?? []).map((report) => [report.path, report] as const),
  );
  let mainLinkTargetsKey: string | undefined;
  const linkedAgainstMain = () => {
    if (runnerReport === undefined || deps.linkTargets === undefined) return false;
    mainLinkTargetsKey ??= linkTargetsKey(deps.linkTargets);
    return mainLinkTargetsKey === runnerReport.linkTargetsKey;
  };
  const runnerRead = (read: ReadLogEntry) => {
    const report = ranReads.get(read.path);
    return read.version !== undefined && report?.version === versionToken(read.version)
      ? report
      : undefined;
  };
  const enriched = [...readPaths.values()].slice(0, ENRICHED_PATHS_LIMIT);
  const identities = new Map<string, ReadPageReport['identity'] | undefined>();
  for (const read of enriched) {
    const ran = runnerRead(read);
    if (ran !== undefined) {
      identities.set(read.path, ran.identity);
      continue;
    }
    const replayed = isSupportedDocFile(read.path)
      ? await validation.replay(read.documentPath, read.version)
      : undefined;
    identities.set(read.path, replayed?.ok ? markdownIdentity(replayed.content) : undefined);
  }
  const backlinkTargets = enriched
    .filter((read) => !isSupportedDocFile(read.path) || identities.get(read.path) !== undefined)
    .slice(0, BACKLINK_LOOKUP_LIMIT)
    .map((read) => read.documentPath);
  const backlinks =
    deps.backlinks && backlinkTargets.length > 0
      ? await deps.backlinks(backlinkTargets)
      : undefined;
  const enrichedPaths: EnrichedPath[] = [];
  for (const read of enriched) {
    const identity = identities.get(read.path);
    const sources = backlinks?.get(read.documentPath);
    enrichedPaths.push({
      path: read.path,
      [LEGACY_EXEC_NAME]: legacyExecStem(read.documentPath),
      ...(read.version ? { version: versionToken(read.version) } : {}),
      ...identity,
      ...(sources === undefined
        ? {}
        : { backlinkCount: sources.length, backlinks: sources.slice(0, BACKLINKS_LISTED) }),
    });
  }

  const advisories: PathAdvisory[] = [];
  const advisedOnRunner =
    runnerReport && new Map(runnerReport.writes.map((advised) => [advised.path, advised]));
  const relinked = new Set(request.relinked);
  for (const document of request.documents) {
    const name = request.createdPaths?.get(document.path) ?? document.path;
    const version = versions.get(name);
    if (!version) continue;
    const landed = landedUnmerged(document, version);
    const text = landed ? document.text : await validation.textAt(document.path, name, version);
    if (text === undefined) continue;
    const divergence = landed ? undefined : contentDivergence(document, text);
    const runner = advisedOnRunner?.get(document.path);
    const relinkedByMove = relinked.has(name);
    const advised = relinkedByMove ? await validation.textAt(document.path, name, undefined) : text;
    if (advised === undefined) continue;
    const found = await validation.run(
      document.path,
      name,
      advised,
      !relinkedByMove &&
        divergence === undefined &&
        runner?.digest === document.digest &&
        linkedAgainstMain()
        ? async () => runner.advisories
        : undefined,
    );
    const warnings: AdvisoryWarning[] = [
      ...(divergence ? [divergence] : []),
      ...(found?.warnings ?? []),
    ];
    advisories.push({
      ...found,
      path: document.path,
      warnings,
      brokenLinks: found?.brokenLinks ?? [],
    });
  }

  const movesRequest: MovesRequest = {
    movedDocs: request.movedDocs,
    renamedFolders: request.renamedFolders,
    writtenPaths: request.documents.map((document) => document.path),
    relinked: request.relinked ?? [],
  };
  const moves =
    deps.remoteMoves !== undefined && request.movedDocs.length > 0
      ? await movesOnRunner(deps.remoteMoves, movesRequest, validation, advisories)
      : await adviseMoves(onMain, movesRequest, validation, advisories);

  if (request.adviseReads) {
    const committedPaths = new Set<string>(request.documents.map((document) => document.path));
    for (const read of readPaths.values()) {
      if (committedPaths.has(read.path) || !isSupportedDocFile(read.path)) continue;
      if (validation.exhausted()) {
        validation.unvalidated.push(read.path);
        continue;
      }
      const lint = runnerRead(read)?.lint;
      if (lint !== undefined && linkedAgainstMain()) {
        if (validation.admit(read.path, lint))
          advisories.push({ ...lint.advisories, path: read.path });
        continue;
      }
      const text = await validation.textAt(read.path, read.documentPath, read.version);
      if (text === undefined) continue;
      const found = await validation.run(read.path, read.documentPath, text);
      if (found) advisories.push({ ...found, path: read.path });
    }
  }

  if (runnerReport !== undefined)
    log.info(
      {
        pages: request.documents.length,
        reads: readPaths.size,
        moves: request.movedDocs.length,
        replayedOnMain: onMain.counts.replayed,
        advisedOnMain: onMain.counts.advised,
        mentionScansOnMain: onMain.counts.mentionScans,
      },
      'exec report checked the pages a runner wrote',
    );

  return {
    enrichedPaths,
    readPathCount: readPaths.size,
    advisories,
    unvalidatedPaths: validation.unvalidated,
    refusedReplays: validation.refused,
    unsearchedMoves: moves.unsearched,
    failedMoveChecks: moves.failedChecks,
  };
}

export async function reportOnRunner(
  deps: Pick<ExecReportDeps, 'ledger' | 'advise'> & Pick<RunnerReport, 'linkTargetsKey'>,
  request: {
    readonly reads: readonly ReadLogEntry[];
    readonly documents: readonly StagedDocument[];
    readonly adviseReads: boolean;
  },
  expired: () => boolean,
): Promise<RunnerReport> {
  const validation = new Validation(deps.ledger, deps.advise);
  const writes: WrittenPageAdvisory[] = [];
  for (const document of request.documents) {
    if (expired()) break;
    const found = await validation.run(document.path, document.path, document.text);
    if (found) writes.push({ path: document.path, digest: document.digest, advisories: found });
  }
  const written = new Set<string>(request.documents.map((document) => document.path));
  const reads: ReadPageReport[] = [];
  let index = 0;
  for (const read of readPathsOf(request.reads).values()) {
    const enrich = index < ENRICHED_PATHS_LIMIT;
    index += 1;
    const advise = request.adviseReads && !written.has(read.path) && !validation.exhausted();
    if (expired()) break;
    if (read.version === undefined || !isSupportedDocFile(read.path) || !(enrich || advise))
      continue;
    const replayed = await validation.replay(read.documentPath, read.version);
    if (!replayed.ok) continue;
    const measured = measure(replayed.content);
    const found =
      advise && validation.admit(read.path, measured)
        ? await deps.advise(read.documentPath, replayed.content)
        : undefined;
    reads.push({
      path: read.path,
      version: versionToken(read.version),
      identity: markdownIdentity(replayed.content),
      ...(found === undefined ? {} : { lint: { ...measured, advisories: found } }),
    });
  }
  return withAdvisorySpelling(
    { writes, reads, linkTargetsKey: deps.linkTargetsKey },
    RUNNER_REPORT_ADVISORIES,
    'legacy',
  );
}

export async function checkMovesOnRunner(
  deps: Pick<ExecReportDeps, 'ledger' | 'advise' | 'mentions'>,
  input: RemoteMovesInput,
): Promise<MovesReport> {
  const validation = new Validation(deps.ledger, deps.advise, input.budgetLeft);
  const advisories: PathAdvisory[] = [];
  const moves = await adviseMoves(deps, input, validation, advisories);
  return withAdvisorySpelling(
    {
      advisories,
      ...moves,
      unvalidated: validation.unvalidated,
      refused: validation.refused,
      budgetLeft: validation.left(),
    },
    MOVES_REPORT_ADVISORIES,
    'legacy',
  );
}

async function movesOnRunner(
  remoteMoves: NonNullable<ExecReportDeps['remoteMoves']>,
  request: MovesRequest,
  validation: Validation,
  advisories: PathAdvisory[],
): Promise<{ unsearched: UnsearchedMove[]; failedChecks: string[] }> {
  try {
    const checked = withAdvisorySpelling(
      await remoteMoves({ ...request, budgetLeft: validation.left() }),
      MOVES_REPORT_ADVISORIES,
      'published',
    );
    advisories.push(...checked.advisories);
    validation.unvalidated.push(...checked.unvalidated);
    validation.refused.push(...checked.refused);
    validation.spendTo(checked.budgetLeft);
    return { unsearched: [...checked.unsearched], failedChecks: [...checked.failedChecks] };
  } catch (error) {
    log.warn(
      { err: error, moves: request.movedDocs.length },
      'the exec runner could not check what this exec moved; its moves are reported unsearched',
    );
    const written = new Set(request.writtenPaths);
    return {
      unsearched: request.movedDocs.map((move) => ({
        from: move.from,
        root: searchRoot(move, request.renamedFolders),
        cause: 'search-unavailable',
      })),
      failedChecks: [
        ...new Set(request.movedDocs.map((move) => move.to).filter((to) => !written.has(to))),
      ],
    };
  }
}

function linkFindings(
  found: DocumentAdvisories,
  keep: (link: DocumentAdvisories['brokenLinks'][number]) => boolean,
): DocumentAdvisories | undefined {
  const brokenLinks = found.brokenLinks.filter(keep);
  const warnings = found.warnings.filter((warning) => warning.kind === 'link_check_deferred');
  if (brokenLinks.length === 0 && warnings.length === 0 && !found.brokenLinkSuppression) {
    return undefined;
  }
  return {
    warnings,
    brokenLinks,
    ...(found.brokenLinkSuppression ? { brokenLinkSuppression: found.brokenLinkSuppression } : {}),
  };
}

function searchRoot(
  move: StagedChanges['movedDocs'][number],
  renamedFolders: MovesRequest['renamedFolders'],
): string {
  const carrier =
    posix.basename(move.from) === posix.basename(move.to)
      ? renamedFolders.find((folder) => move.from.startsWith(`${folder.from}/`))
      : undefined;
  return carrier?.from ?? wikiLinkStem(move.from);
}

async function adviseMovedPage(
  path: DocumentPath,
  validation: Validation,
  advisories: PathAdvisory[],
): Promise<void> {
  if (validation.exhausted()) {
    validation.unvalidated.push(path);
    return;
  }
  const text = await validation.textAt(path, path, undefined);
  if (text === undefined) return;
  const found = await validation.run(path, path, text);
  const findings = found && linkFindings(found, () => true);
  if (findings) advisories.push({ ...findings, path });
}

async function adviseReferrers(
  mentions: FindMentions,
  roots: readonly string[],
  movedFrom: ReadonlySet<DocumentPath>,
  relinked: ReadonlySet<DocumentPath>,
  advised: Set<string>,
  validation: Validation,
  advisories: PathAdvisory[],
): Promise<'searched' | 'search-limit'> {
  const pages = await mentions(roots);
  if (pages === undefined) return 'search-limit';
  const movedLinkKeys: ReadonlySet<string> = new Set([...movedFrom].map(wikiLinkStem));
  for (const page of pages) {
    if (advised.has(page.path)) continue;
    const content = relinked.has(page.documentPath)
      ? await validation.textAt(page.path, page.documentPath, undefined)
      : page.content;
    if (content === undefined || !linksToAny(page.documentPath, content, movedFrom)) continue;
    advised.add(page.path);
    const found = await validation.run(page.path, page.documentPath, content);
    if (!found || found.brokenLinkSuppression) continue;
    const findings = linkFindings(
      found,
      (link) =>
        typeof link.resolvedTo === 'string' && movedLinkKeys.has(wikiLinkStem(link.resolvedTo)),
    );
    if (findings) advisories.push({ ...findings, path: page.path });
  }
  return 'searched';
}

async function adviseMoves(
  deps: Pick<ExecReportDeps, 'mentions'>,
  request: MovesRequest,
  validation: Validation,
  advisories: PathAdvisory[],
): Promise<{ unsearched: UnsearchedMove[]; failedChecks: string[] }> {
  const advised = new Set(request.writtenPaths);
  const roots = new Set<string>();
  const movedFrom = new Set(request.movedDocs.map((move) => move.from));
  const searched: { from: string; root: string }[] = [];
  const unsearched: UnsearchedMove[] = [];
  const failedChecks: string[] = [];
  for (const move of request.movedDocs) {
    const root = searchRoot(move, request.renamedFolders);
    if (!deps.mentions) {
      unsearched.push({ from: move.from, root, cause: 'search-unavailable' });
    } else if (assetReferenceNeedles([...roots, root]).length <= ASSET_LINK_SEARCH_LIMIT) {
      roots.add(root);
      searched.push({ from: move.from, root });
    } else {
      unsearched.push({ from: move.from, root, cause: 'search-limit' });
    }
    if (advised.has(move.to)) continue;
    advised.add(move.to);
    await adviseMovedPage(move.to, validation, advisories).catch((error: unknown) => {
      log.warn(
        { err: error, from: move.from, to: move.to },
        'exec could not check the links in a page it moved',
      );
      failedChecks.push(move.to);
    });
  }
  if (!deps.mentions || roots.size === 0) return { unsearched, failedChecks };
  try {
    const search = await adviseReferrers(
      deps.mentions,
      [...roots],
      movedFrom,
      new Set(request.relinked),
      advised,
      validation,
      advisories,
    );
    if (search === 'search-limit') {
      for (const move of searched) unsearched.push({ ...move, cause: 'search-limit' });
    }
  } catch (error) {
    log.warn(
      { err: error, roots: roots.size, movedPages: searched.length },
      'exec could not search for the pages linking what it moved',
    );
    for (const move of searched) unsearched.push({ ...move, cause: 'search-unavailable' });
  }
  return { unsearched, failedChecks };
}
