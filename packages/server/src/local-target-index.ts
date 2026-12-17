import { type Dirent, existsSync, realpathSync, statSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  addDocumentFolders,
  type BasenameIndex,
  classifyMarkdownHref,
  createBasenameIndex,
  createTargetNamespace,
  createWikiAssetResolver,
  type IdentityKey,
  identityKey,
  leafKey,
  type MutableTargetNamespace,
  resolveAssetBrainPath,
  toWikiLinkSlug,
  wikiAssetPathKey,
} from '@inkeep/openknowledge-core';
import { isLinkIndexExcludedDoc } from './cc1-broadcast.ts';
import type { ContentFilter } from './content-filter.ts';
import { resolveDirectoryRoot } from './directory-root.ts';
import { isSupportedDocFile, wikiLinkStem } from './doc-extensions.ts';
import { instrumentIndexRebuild, instrumentIndexUpdate } from './index-telemetry.ts';
import {
  assessLocalTargetOccurrences,
  createTolerantDocumentResolver,
  isProjectableToLocalTargetSurfaces,
  type LocalTargetAssessment,
  type LocalTargetInventory,
  wikiAssetName,
  wikiFilePath,
} from './local-target-assessment.ts';
import { extractLocalTargetOccurrences } from './local-target-occurrences.ts';
import { isWithinDir, toPosix } from './path-utils.ts';

function projectableAssessments(
  assessments: readonly LocalTargetAssessment[],
): LocalTargetAssessment[] {
  return assessments.filter((assessment) => isProjectableToLocalTargetSurfaces(assessment));
}

function maintainedAssessments(
  assessments: readonly LocalTargetAssessment[],
): LocalTargetAssessment[] {
  return assessments.filter(
    (assessment) =>
      isProjectableToLocalTargetSurfaces(assessment) ||
      wikiAssetName(assessment.occurrence) !== null,
  );
}

function basenameIndexOf(files: Iterable<string>): BasenameIndex {
  const index = createBasenameIndex();
  for (const file of files) index.add(file);
  return index;
}

function fileBasenameDependencyKey(relativePath: string): string {
  return `file-basename:${leafKey('file', relativePath.slice(relativePath.lastIndexOf('/') + 1))}`;
}

function wikiFileFoldDependencyKey(relativePath: string): string {
  return `wiki-file:${wikiAssetPathKey(relativePath)}`;
}

function wikiAssetDependencyKeys(assessment: LocalTargetAssessment): string[] {
  const name = wikiAssetName(assessment.occurrence);
  if (name === null) return [];
  const filePath = wikiFilePath(assessment.occurrence.href);
  if (filePath === null) return [];
  const keys = [
    filePath.includes('/')
      ? wikiFileFoldDependencyKey(filePath)
      : fileBasenameDependencyKey(filePath),
  ];
  if (assessment.targetKind === 'file' && assessment.status === 'missing') {
    keys.push(...tolerantDependencyKeys(name));
  }
  return keys;
}

export interface LocalTargetSourceAssessments {
  source: string;
  assessments: readonly LocalTargetAssessment[];
}

export interface LocalTargetIndexStats {
  sources: number;
  occurrences: number;
  documentTargets: number;
  fileTargets: number;
}

export interface LocalTargetIndexOptions {
  contentDir: string;
  contentFilter?: ContentFilter;
  readDocument?: (filePath: string) => Promise<string>;
  readDirectory?: (dir: string) => Promise<Dirent[]>;
}

export interface LocalTargetRebuildResult {
  sources: number;
  occurrences: number;
}

export interface LocalTargetRebuildInventory {
  documentTargets: Iterable<string>;
  fileTargets: Iterable<string>;
  folderTargets?: Iterable<string>;
}

export function isExcludedFileOnDisk(
  contentDir: string,
  contentFilter: ContentFilter | undefined,
  contentRootRelativePath: string,
): boolean {
  if (contentFilter === undefined) return false;
  if (!contentFilter.isExcludedByIgnoreFiles(contentRootRelativePath)) return false;
  if (contentFilter.isPathIgnored(contentRootRelativePath, { bypassFilters: true })) return false;
  const candidate = resolve(contentDir, contentRootRelativePath);
  if (!isWithinDir(candidate, contentDir)) return false;
  try {
    const canonicalCandidate = realpathSync(candidate);
    return (
      isWithinDir(canonicalCandidate, realpathSync(contentDir)) &&
      statSync(canonicalCandidate).isFile()
    );
  } catch {
    return false;
  }
}

function assessmentTargetDeps(
  assessment: LocalTargetAssessment,
  sourceDocumentPath: string,
): {
  docs: string[];
  files: string[];
} {
  const docs: string[] = [];
  const files: string[] = [];
  if (assessment.resolvedTarget !== null) {
    if (assessment.targetKind === 'document') docs.push(assessment.resolvedTarget);
    else if (assessment.targetKind === 'file') files.push(assessment.resolvedTarget);
  }
  if (assessment.occurrence.role === 'link') {
    const classified = classifyMarkdownHref(assessment.occurrence.href, sourceDocumentPath);
    if (classified?.kind === 'doc') {
      docs.push(classified.documentPath);
      const filePath = resolveAssetBrainPath(assessment.occurrence.href, sourceDocumentPath, {
        literal: false,
      });
      if (filePath === classified.documentPath && !isSupportedDocFile(filePath))
        files.push(filePath);
    }
  }
  if (assessment.fallbackTarget !== null) docs.push(assessment.fallbackTarget);
  return { docs, files };
}

function addReverseEdge<K extends string>(
  reverse: Map<K, Set<string>>,
  target: K,
  source: string,
): void {
  let sources = reverse.get(target);
  if (!sources) {
    sources = new Set();
    reverse.set(target, sources);
  }
  sources.add(source);
}

function removeReverseEdge<K extends string>(
  reverse: Map<K, Set<string>>,
  target: K,
  source: string,
): void {
  const sources = reverse.get(target);
  if (!sources) return;
  sources.delete(source);
  if (sources.size === 0) reverse.delete(target);
}

function documentKey(spelling: string): IdentityKey<'document'> {
  return identityKey('document', wikiLinkStem(spelling));
}

function tolerantDependencyKeys(target: string): string[] {
  const stem = wikiLinkStem(target);
  const keys: string[] = [];
  const slug = toWikiLinkSlug(stem);
  if (slug) keys.push(`slug:${slug}`);
  if (!stem.includes('/') && slug) keys.push(`basename:${slug}`);
  keys.push(folderDependencyKey(target));
  return keys;
}

function folderDependencyKey(folderPath: string): string {
  return `folder:${identityKey('folder', folderPath)}`;
}

function documentMutationKeys(path: string): string[] {
  const stem = wikiLinkStem(path);
  const keys: string[] = [];
  const slug = toWikiLinkSlug(stem);
  if (slug) keys.push(`slug:${slug}`);
  const leaf = stem.slice(stem.lastIndexOf('/') + 1);
  const leafSlug = toWikiLinkSlug(leaf);
  if (leafSlug) keys.push(`basename:${leafSlug}`);
  let slash = path.indexOf('/');
  while (slash !== -1) {
    keys.push(folderDependencyKey(path.slice(0, slash)));
    slash = path.indexOf('/', slash + 1);
  }
  return keys;
}

function syncReverseEdges<K extends string>(
  reverse: Map<K, Set<string>>,
  previous: ReadonlySet<K> | undefined,
  next: ReadonlySet<K>,
  source: string,
): void {
  if (previous) {
    for (const target of previous) {
      if (!next.has(target)) removeReverseEdge(reverse, target, source);
    }
  }
  for (const target of next) {
    if (!previous?.has(target)) addReverseEdge(reverse, target, source);
  }
}

function assessmentsEqual(
  left: readonly LocalTargetAssessment[],
  right: readonly LocalTargetAssessment[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((a, index) => {
    const b = right[index];
    if (!b) return false;
    const ar = a.occurrence.reference;
    const br = b.occurrence.reference;
    return (
      a.targetKind === b.targetKind &&
      a.resolvedTarget === b.resolvedTarget &&
      a.status === b.status &&
      a.reason === b.reason &&
      a.resolutionMethod === b.resolutionMethod &&
      a.fallbackTarget === b.fallbackTarget &&
      a.occurrence.role === b.occurrence.role &&
      a.occurrence.sourceForm === b.occurrence.sourceForm &&
      a.occurrence.href === b.occurrence.href &&
      a.occurrence.range.start === b.occurrence.range.start &&
      a.occurrence.range.end === b.occurrence.range.end &&
      a.occurrence.line === b.occurrence.line &&
      a.occurrence.column === b.occurrence.column &&
      ar?.label === br?.label &&
      ar?.kind === br?.kind &&
      ar?.definition.href === br?.definition.href &&
      ar?.definition.repairRange.start === br?.definition.repairRange.start &&
      ar?.definition.repairRange.end === br?.definition.repairRange.end
    );
  });
}

export class LocalTargetIndex {
  private readonly contentDir: string;
  private readonly canonicalContentDir: string;
  private readonly contentFilter?: ContentFilter;
  private readonly readDocument: (filePath: string) => Promise<string>;
  private readonly readDirectory: (dir: string) => Promise<Dirent[]>;

  private sourceAssessments = new Map<string, LocalTargetAssessment[]>();
  private sourceDocKeys = new Map<string, Set<IdentityKey<'document'>>>();
  private sourceFileDeps = new Map<string, Set<string>>();
  private sourceFileKeys = new Map<string, Set<IdentityKey<'file'>>>();
  private reverseByDoc = new Map<IdentityKey<'document'>, Set<string>>();
  private reverseByFile = new Map<IdentityKey<'file'>, Set<string>>();
  private reverseByTolerant = new Map<string, Set<string>>();
  private sourceTolerantDeps = new Map<string, Set<string>>();

  private documents: MutableTargetNamespace<'document'> = createTargetNamespace('document');
  private tolerantDocumentResolver: (documentPath: string) => string | null = () => null;
  private files: MutableTargetNamespace<'file'> = createTargetNamespace('file');
  private fileBasenames: BasenameIndex = createBasenameIndex();
  private wikiFileResolver: ((relativePath: string) => string | undefined) | null = null;

  private generationValue = 0;
  private freshnessEpoch = 0;
  private readyValue = false;
  private closed = false;

  private folderPaths: MutableTargetNamespace<'folder'> = createTargetNamespace('folder');
  private injectedFolderPaths: MutableTargetNamespace<'folder'> = createTargetNamespace('folder');

  private readonly inventory: LocalTargetInventory = {
    resolveDocument: (documentPath) => this.documents.resolve(documentPath),
    resolveFile: (relativePath) => this.files.resolve(relativePath),
    resolveFileByBasename: (basename, sourceDocumentPath) =>
      this.fileBasenames.resolveEmbed(basename, sourceDocumentPath) ?? undefined,
    resolveWikiFile: (relativePath) => {
      this.wikiFileResolver ??= createWikiAssetResolver(this.files);
      return this.wikiFileResolver(relativePath);
    },
    isExcludedFile: (relativePath) =>
      isExcludedFileOnDisk(this.contentDir, this.contentFilter, relativePath),
    resolveTolerantDocument: (documentPath) => this.tolerantDocumentResolver(documentPath),
    resolveFolder: (folderPath) =>
      this.folderPaths.resolve(folderPath) ?? this.injectedFolderPaths.resolve(folderPath),
  };

  constructor(options: LocalTargetIndexOptions) {
    this.contentDir = options.contentDir;
    this.canonicalContentDir = resolveDirectoryRoot(resolve(options.contentDir), {
      root: 'content',
      component: 'local-target-index',
    });
    this.contentFilter = options.contentFilter;
    this.readDocument = options.readDocument ?? ((filePath) => readFile(filePath, 'utf-8'));
    this.readDirectory = options.readDirectory ?? ((dir) => readdir(dir, { withFileTypes: true }));
  }

  get generation(): number {
    return this.generationValue;
  }

  isReady(): boolean {
    return this.readyValue;
  }

  markUnavailable(): void {
    if (this.readyValue) this.freshnessEpoch++;
    this.readyValue = false;
  }

  get freshnessToken(): string {
    return `${this.generationValue}:${this.freshnessEpoch}`;
  }

  getAssessments(documentPath: string): readonly LocalTargetAssessment[] {
    return projectableAssessments(this.sourceAssessments.get(documentPath) ?? []);
  }

  getAssessmentsForSources(sourceNames?: readonly string[]): LocalTargetSourceAssessments[] {
    const filter = sourceNames && sourceNames.length > 0 ? new Set(sourceNames) : null;
    const out: LocalTargetSourceAssessments[] = [];
    for (const [source, stored] of this.sourceAssessments) {
      if (filter && !filter.has(source)) continue;
      const assessments = projectableAssessments(stored);
      if (assessments.length > 0) out.push({ source, assessments });
    }
    return out;
  }

  getDocumentDependents(documentPath: string): string[] {
    const sources = new Set(this.reverseByDoc.get(documentKey(documentPath)) ?? []);
    for (const key of documentMutationKeys(documentPath)) {
      for (const source of this.reverseByTolerant.get(key) ?? []) sources.add(source);
    }
    return [...sources].sort((a, b) => a.localeCompare(b));
  }

  getFileDependents(relativePath: string): string[] {
    return [...(this.reverseByFile.get(identityKey('file', relativePath)) ?? [])].sort((a, b) =>
      a.localeCompare(b),
    );
  }

  getStats(): LocalTargetIndexStats {
    let sources = 0;
    let occurrences = 0;
    const documentTargets = new Set<IdentityKey<'document'>>();
    const fileTargets = new Set<IdentityKey<'file'>>();
    for (const [source, stored] of this.sourceAssessments) {
      const assessments = projectableAssessments(stored);
      if (assessments.length === 0) continue;
      sources++;
      occurrences += assessments.length;
      for (const assessment of assessments) {
        const { docs, files } = assessmentTargetDeps(assessment, source);
        for (const doc of docs) documentTargets.add(documentKey(doc));
        for (const file of files) fileTargets.add(identityKey('file', file));
      }
    }
    return {
      sources,
      occurrences,
      documentTargets: documentTargets.size,
      fileTargets: fileTargets.size,
    };
  }

  close(): void {
    this.closed = true;
  }

  setSource(documentPath: string, markdown: string): boolean {
    if (isLinkIndexExcludedDoc(documentPath)) return false;
    const update = instrumentIndexUpdate(
      'local-target',
      'source',
      () => {
        const previous = this.sourceAssessments.get(documentPath) ?? [];
        const becameDocument = !this.documents.has(documentPath);
        this.documents.add(documentPath);
        if (becameDocument) this.refreshTolerantDocumentIndexes();

        const occurrences = extractLocalTargetOccurrences(markdown);
        const assessments = maintainedAssessments(
          assessLocalTargetOccurrences(occurrences, documentPath, this.inventory),
        );
        if (!assessmentsEqual(previous, assessments)) {
          this.applySourceAssessments(documentPath, assessments);
        }
        const projectable = projectableAssessments(assessments);
        const sourceChanged = !assessmentsEqual(projectableAssessments(previous), projectable);

        const healed = becameDocument ? this.reassessDocumentDependents(documentPath) : 0;
        const changed = sourceChanged || healed > 0;
        if (changed) this.generationValue++;
        return {
          changed,
          occurrences: projectable.length,
          affectedSources: healed + (sourceChanged ? 1 : 0),
        };
      },
      (result) => ({
        'index.occurrences': result.occurrences,
        'index.affected_sources': result.affectedSources,
      }),
    );
    return update.changed;
  }

  removeSource(documentPath: string): boolean {
    if (isLinkIndexExcludedDoc(documentPath)) return false;
    const update = instrumentIndexUpdate(
      'local-target',
      'document-target',
      () => {
        const occurrences = projectableAssessments(
          this.sourceAssessments.get(documentPath) ?? [],
        ).length;
        const hadOccurrences = occurrences > 0;
        const wasDocument = this.documents.delete(documentPath);
        if (wasDocument) this.refreshTolerantDocumentIndexes();
        this.applySourceAssessments(documentPath, []);
        const broke = wasDocument ? this.reassessDocumentDependents(documentPath) : 0;
        const changed = hadOccurrences || broke > 0;
        if (changed) this.generationValue++;
        return {
          changed,
          occurrences,
          affectedSources: broke + (hadOccurrences ? 1 : 0),
        };
      },
      (result) => ({
        'index.occurrences': result.occurrences,
        'index.affected_sources': result.affectedSources,
      }),
    );
    return update.changed;
  }

  renameSource(oldDocumentPath: string, newDocumentPath: string, markdown: string): boolean {
    const removed = this.removeSource(oldDocumentPath);
    const set = this.setSource(newDocumentPath, markdown);
    return removed || set;
  }

  setFileTarget(relativePath: string, exists: boolean): number {
    if (this.files.has(relativePath) === exists) return 0;
    const update = instrumentIndexUpdate(
      'local-target',
      'file-target',
      () => {
        if (exists) {
          this.files.add(relativePath);
          this.fileBasenames.add(relativePath);
        } else {
          this.files.delete(relativePath);
          this.fileBasenames.remove(relativePath);
        }
        this.wikiFileResolver = null;
        const occurrences = this.countFileOccurrences(relativePath);
        const affected = this.reassessFileDependents(relativePath);
        if (affected > 0) this.generationValue++;
        return { affected, occurrences };
      },
      (result) => ({
        'index.occurrences': result.occurrences,
        'index.affected_sources': result.affected,
      }),
    );
    return update.affected;
  }

  reconcileDocumentTargets(documentTargets: Iterable<string>): number {
    const next = createTargetNamespace('document', documentTargets);
    const changedIdentities = new Set<string>();
    for (const documentPath of this.documents) {
      if (!next.has(documentPath)) changedIdentities.add(documentPath);
    }
    for (const documentPath of next) {
      if (!this.documents.has(documentPath)) changedIdentities.add(documentPath);
    }
    if (changedIdentities.size === 0) return 0;

    const affected = new Set<string>();
    for (const documentPath of changedIdentities) {
      for (const source of this.reverseByDoc.get(documentKey(documentPath)) ?? []) {
        affected.add(source);
      }
      for (const key of documentMutationKeys(documentPath)) {
        for (const source of this.reverseByTolerant.get(key) ?? []) affected.add(source);
      }
    }
    this.documents = next;
    this.refreshTolerantDocumentIndexes();
    let reassessed = 0;
    for (const source of affected) {
      if (this.reassessSource(source)) reassessed++;
    }
    if (reassessed > 0) this.generationValue++;
    return reassessed;
  }

  reconcileFolderTargets(folderTargets: Iterable<string>): number {
    const next = createTargetNamespace('folder', folderTargets);
    const changedFolders = new Set<string>();
    for (const folderPath of this.injectedFolderPaths) {
      if (!next.has(folderPath)) changedFolders.add(folderPath);
    }
    for (const folderPath of next) {
      if (!this.injectedFolderPaths.has(folderPath)) changedFolders.add(folderPath);
    }
    if (changedFolders.size === 0) return 0;

    const affected = new Set<string>();
    for (const folderPath of changedFolders) {
      for (const source of this.reverseByTolerant.get(folderDependencyKey(folderPath)) ?? []) {
        affected.add(source);
      }
    }
    this.injectedFolderPaths = next;
    let reassessed = 0;
    for (const source of affected) {
      if (this.reassessSource(source)) reassessed++;
    }
    if (reassessed > 0) this.generationValue++;
    return reassessed;
  }

  reconcileFileTargets(fileTargets: Iterable<string>): number {
    const next = createTargetNamespace('file', fileTargets);
    const changedIdentities = new Set<string>();
    for (const relativePath of this.files) {
      if (!next.has(relativePath)) changedIdentities.add(relativePath);
    }
    for (const relativePath of next) {
      if (!this.files.has(relativePath)) changedIdentities.add(relativePath);
    }
    if (changedIdentities.size === 0) return 0;

    return instrumentIndexUpdate(
      'local-target',
      'file-target',
      () => {
        const affected = new Set<string>();
        let occurrences = 0;
        for (const relativePath of changedIdentities) {
          occurrences += this.countFileOccurrences(relativePath);
          for (const source of this.fileDependents(relativePath)) affected.add(source);
        }
        this.files = next;
        this.fileBasenames = basenameIndexOf(next);
        this.wikiFileResolver = null;
        let reassessed = 0;
        for (const source of affected) {
          if (this.reassessSource(source)) reassessed++;
        }
        if (reassessed > 0) this.generationValue++;
        return { affected: reassessed, occurrences };
      },
      (result) => ({
        'index.occurrences': result.occurrences,
        'index.affected_sources': result.affected,
      }),
    ).affected;
  }

  async reconcileDependentFileTargetsFromDisk(
    onChange?: (relativePath: string, exists: boolean) => void,
  ): Promise<number> {
    const requested = new Set<string>();
    for (const paths of this.sourceFileDeps.values()) {
      for (const relativePath of paths) requested.add(relativePath);
    }
    const targets = [...requested];
    const existence = await Promise.all(
      targets.map((relativePath) => this.isAdmittedFileOnDisk(relativePath)),
    );
    let affected = 0;
    for (const [index, relativePath] of targets.entries()) {
      const exists = existence[index] ?? false;
      const targetAffected = this.setFileTarget(relativePath, exists);
      if (targetAffected > 0) onChange?.(relativePath, exists);
      affected += targetAffected;
    }
    return affected;
  }

  private async isAdmittedFileOnDisk(relativePath: string): Promise<boolean> {
    if (this.contentFilter?.isPathIgnored(relativePath)) return false;
    try {
      const canonicalPath = await realpath(join(this.contentDir, relativePath));
      const canonicalRelative = relative(this.canonicalContentDir, canonicalPath);
      if (
        canonicalRelative === '' ||
        canonicalRelative === '..' ||
        canonicalRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
        isAbsolute(canonicalRelative)
      ) {
        return false;
      }
      return (await stat(canonicalPath)).isFile();
    } catch {
      return false;
    }
  }

  private countFileOccurrences(relativePath: string): number {
    const key = identityKey('file', relativePath);
    let occurrences = 0;
    for (const source of this.reverseByFile.get(key) ?? []) {
      for (const assessment of projectableAssessments(this.sourceAssessments.get(source) ?? [])) {
        const { files } = assessmentTargetDeps(assessment, source);
        if (files.some((file) => identityKey('file', file) === key)) occurrences++;
      }
    }
    return occurrences;
  }

  rebuildFromDisk(inventory: LocalTargetRebuildInventory): Promise<LocalTargetRebuildResult> {
    return instrumentIndexRebuild(
      'local-target',
      'full',
      () => this.rebuildOnce(inventory),
      (result) => ({
        'index.sources': result.sources,
        'index.occurrences': result.occurrences,
        'index.affected_sources': result.sources,
      }),
    );
  }

  private async rebuildOnce(
    inventory: LocalTargetRebuildInventory,
  ): Promise<LocalTargetRebuildResult> {
    const hadContent = this.hasProjectableRows();
    this.freshnessEpoch++;
    this.readyValue = false;
    const staged = new LocalTargetIndex({
      contentDir: this.contentDir,
      contentFilter: this.contentFilter,
      readDocument: this.readDocument,
      readDirectory: this.readDirectory,
    });
    const result = await staged.populateFromDisk(inventory);

    this.sourceAssessments = staged.sourceAssessments;
    this.sourceDocKeys = staged.sourceDocKeys;
    this.sourceFileDeps = staged.sourceFileDeps;
    this.sourceFileKeys = staged.sourceFileKeys;
    this.reverseByDoc = staged.reverseByDoc;
    this.reverseByFile = staged.reverseByFile;
    this.reverseByTolerant = staged.reverseByTolerant;
    this.sourceTolerantDeps = staged.sourceTolerantDeps;
    this.documents = staged.documents;
    this.tolerantDocumentResolver = staged.tolerantDocumentResolver;
    this.folderPaths = staged.folderPaths;
    this.injectedFolderPaths = staged.injectedFolderPaths;
    this.files = staged.files;
    this.fileBasenames = staged.fileBasenames;
    this.wikiFileResolver = null;
    this.readyValue = true;
    if (hadContent || this.hasProjectableRows()) this.generationValue++;
    return result;
  }

  private hasProjectableRows(): boolean {
    for (const stored of this.sourceAssessments.values()) {
      if (stored.some((assessment) => isProjectableToLocalTargetSurfaces(assessment))) return true;
    }
    return false;
  }

  private async populateFromDisk(
    inventory: LocalTargetRebuildInventory,
  ): Promise<LocalTargetRebuildResult> {
    for (const documentPath of inventory.documentTargets) this.documents.add(documentPath);
    for (const relativePath of inventory.fileTargets) {
      this.files.add(relativePath);
      this.fileBasenames.add(relativePath);
    }
    for (const folderPath of inventory.folderTargets ?? []) {
      this.injectedFolderPaths.add(folderPath);
    }
    this.refreshTolerantDocumentIndexes();

    if (!existsSync(this.contentDir)) {
      this.readyValue = true;
      return { sources: 0, occurrences: 0 };
    }

    const docs = await this.listDocsWithPaths();
    for (const { documentPath } of docs) this.documents.add(documentPath);
    this.refreshTolerantDocumentIndexes();

    let sourceCount = 0;
    let occurrenceCount = 0;
    const BATCH_SIZE = 50;
    for (let i = 0; i < docs.length && !this.closed; i += BATCH_SIZE) {
      const batch = docs.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async ({ documentPath, filePath }) => ({
          documentPath,
          markdown: await this.readDocument(filePath),
        })),
      );
      for (const result of results) {
        if (isLinkIndexExcludedDoc(result.documentPath)) continue;
        const occurrences = extractLocalTargetOccurrences(result.markdown);
        const assessments = maintainedAssessments(
          assessLocalTargetOccurrences(occurrences, result.documentPath, this.inventory),
        );
        this.applySourceAssessments(result.documentPath, assessments);
        const projectable = projectableAssessments(assessments).length;
        if (projectable > 0) sourceCount++;
        occurrenceCount += projectable;
      }
    }

    this.readyValue = true;
    return { sources: sourceCount, occurrences: occurrenceCount };
  }

  private applySourceAssessments(documentPath: string, assessments: LocalTargetAssessment[]): void {
    const nextDocKeys = new Set<IdentityKey<'document'>>();
    const nextFileDeps = new Set<string>();
    const nextFileKeys = new Set<IdentityKey<'file'>>();
    const nextTolerantDeps = new Set<string>();
    for (const assessment of assessments) {
      const { docs, files } = assessmentTargetDeps(assessment, documentPath);
      for (const doc of docs) nextDocKeys.add(documentKey(doc));
      for (const file of files) {
        nextFileDeps.add(file);
        nextFileKeys.add(identityKey('file', file));
      }
      if (
        assessment.targetKind === 'document' &&
        assessment.resolvedTarget !== null &&
        (assessment.status !== 'exact' || !this.documents.has(assessment.resolvedTarget))
      ) {
        for (const key of tolerantDependencyKeys(assessment.resolvedTarget)) {
          nextTolerantDeps.add(key);
        }
      }
      for (const key of wikiAssetDependencyKeys(assessment)) nextTolerantDeps.add(key);
    }

    syncReverseEdges(
      this.reverseByDoc,
      this.sourceDocKeys.get(documentPath),
      nextDocKeys,
      documentPath,
    );
    syncReverseEdges(
      this.reverseByFile,
      this.sourceFileKeys.get(documentPath),
      nextFileKeys,
      documentPath,
    );
    syncReverseEdges(
      this.reverseByTolerant,
      this.sourceTolerantDeps.get(documentPath),
      nextTolerantDeps,
      documentPath,
    );

    if (assessments.length === 0) {
      this.sourceAssessments.delete(documentPath);
      this.sourceDocKeys.delete(documentPath);
      this.sourceFileDeps.delete(documentPath);
      this.sourceFileKeys.delete(documentPath);
      this.sourceTolerantDeps.delete(documentPath);
      return;
    }
    this.sourceAssessments.set(documentPath, assessments);
    this.sourceDocKeys.set(documentPath, nextDocKeys);
    this.sourceFileDeps.set(documentPath, nextFileDeps);
    this.sourceFileKeys.set(documentPath, nextFileKeys);
    this.sourceTolerantDeps.set(documentPath, nextTolerantDeps);
  }

  private reassessSource(documentPath: string): boolean {
    const assessments = this.sourceAssessments.get(documentPath);
    if (!assessments) return false;
    const occurrences = assessments.map((assessment) => assessment.occurrence);
    const next = assessLocalTargetOccurrences(occurrences, documentPath, this.inventory);
    if (assessmentsEqual(assessments, next)) return false;
    this.applySourceAssessments(documentPath, next);
    return !assessmentsEqual(projectableAssessments(assessments), projectableAssessments(next));
  }

  private reassessDocumentDependents(documentPath: string): number {
    const affected = new Set(this.reverseByDoc.get(documentKey(documentPath)) ?? []);
    for (const key of documentMutationKeys(documentPath)) {
      for (const source of this.reverseByTolerant.get(key) ?? []) affected.add(source);
    }
    let changed = 0;
    for (const source of affected) {
      if (this.reassessSource(source)) changed += 1;
    }
    return changed;
  }

  private fileDependents(relativePath: string): Set<string> {
    const sources = new Set(this.reverseByFile.get(identityKey('file', relativePath)) ?? []);
    const byBasename = this.reverseByTolerant.get(fileBasenameDependencyKey(relativePath));
    for (const source of byBasename ?? []) sources.add(source);
    const byWikiFold = this.reverseByTolerant.get(wikiFileFoldDependencyKey(relativePath));
    for (const source of byWikiFold ?? []) sources.add(source);
    return sources;
  }

  private reassessFileDependents(relativePath: string): number {
    let changed = 0;
    for (const source of this.fileDependents(relativePath)) {
      if (this.reassessSource(source)) changed += 1;
    }
    return changed;
  }

  private refreshTolerantDocumentIndexes(): void {
    this.tolerantDocumentResolver = createTolerantDocumentResolver(this.documents);
    this.folderPaths = addDocumentFolders(createTargetNamespace('folder'), this.documents);
  }

  private async listDocsWithPaths(): Promise<Array<{ documentPath: string; filePath: string }>> {
    const out: Array<{ documentPath: string; filePath: string }> = [];
    await this.walkContentDir(this.contentDir, out);
    const stems = new Map(
      out.map(({ documentPath }) => [documentPath, wikiLinkStem(documentPath)]),
    );
    const stemOf = (path: string) => stems.get(path) ?? path;
    out.sort((a, b) =>
      stemOf(a.documentPath) === stemOf(b.documentPath)
        ? b.filePath.localeCompare(a.filePath)
        : stemOf(a.documentPath).localeCompare(stemOf(b.documentPath)),
    );
    const seen = new Set<string>();
    return out.filter(({ documentPath }) => {
      const stem = stemOf(documentPath);
      if (seen.has(stem)) return false;
      seen.add(stem);
      return true;
    });
  }

  private async walkContentDir(
    dir: string,
    out: Array<{ documentPath: string; filePath: string }>,
  ): Promise<void> {
    const entries = await this.readDirectory(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        const relDir = toPosix(relative(this.contentDir, fullPath));
        if (this.contentFilter && relDir && this.contentFilter.isDirExcluded(relDir)) continue;
        await this.walkContentDir(fullPath, out);
        continue;
      }
      if (!entry.isFile() || !isSupportedDocFile(entry.name)) continue;
      const relPath = toPosix(relative(this.contentDir, fullPath));
      if (this.contentFilter?.isExcluded(relPath)) continue;
      out.push({ documentPath: relPath, filePath: fullPath });
    }
  }
}
