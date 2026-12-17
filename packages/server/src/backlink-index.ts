import { classifyPageLinks } from './link-resolution.ts';

export {
  type BacklinkEntry,
  type HubEntry,
  isOrphanMode,
  ORPHAN_MODES,
  type OrphanMode,
} from './link-graph-index.ts';
export {
  type BrokenOutboundLink,
  computeBrokenOutboundLinks,
  type ExtractedWikiLink,
  extractJsxSrcRefsFromMarkdown,
  extractMarkdownLinksFromMarkdown,
  extractWikiLinksFromMarkdown,
  resolveMarkdownHref,
} from './markdown-link-analysis.ts';

import { type Dirent, existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  parseGlobalSkillBundleDoc,
  skillFileLivePath,
  skillLivePath,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { atomicWriteFile } from '@inkeep/openknowledge-core/server';
import { getLocalDir } from './config/paths.ts';
import type { ContentFilter } from './content-filter.ts';
import { isSupportedDocFile, wikiLinkStem } from './doc-extensions.ts';
import { tracedAtomicFs, tracedMkdir, tracedRm } from './fs-traced.ts';
import { instrumentIndexRebuild } from './index-telemetry.ts';
import {
  createEmptyState,
  deserializeState,
  LinkGraphIndex,
  type LinkGraphIndexOptions,
  mergeLinkMeta,
  type SerializedBranchGraphState,
  SNAPSHOT_VERSION,
  serializeState,
} from './link-graph-index.ts';
import { getLogger } from './logger.ts';
import { toPosix } from './path-utils.ts';

const log = getLogger('backlinks');

interface BacklinkIndexOptions extends LinkGraphIndexOptions {
  projectDir: string;
  contentDir: string;
  contentFilter?: ContentFilter;
}

export class BacklinkIndex extends LinkGraphIndex {
  private readonly projectDir: string;
  private readonly contentDir: string;
  private readonly contentFilter?: ContentFilter;

  constructor(options: BacklinkIndexOptions) {
    super(options);
    this.projectDir = options.projectDir;
    this.contentDir = options.contentDir;
    this.contentFilter = options.contentFilter;
  }

  private cachePath(branch = this.activeBranch): string {
    return resolve(getLocalDir(this.projectDir), 'cache', branch, 'backlinks.json');
  }

  async saveToDisk(branch = this.activeBranch): Promise<void> {
    const filePath = this.cachePath(branch);
    await tracedMkdir(dirname(filePath), { recursive: true });
    const state = this.getState(branch);
    const mtimes = this.mtimesByBranch.get(branch);
    const data: SerializedBranchGraphState = {
      version: SNAPSHOT_VERSION,
      ...serializeState(state),
      ...(mtimes ? { mtimes: Object.fromEntries(mtimes) } : {}),
    };
    await atomicWriteFile(filePath, JSON.stringify(data), { fs: tracedAtomicFs });
  }

  async loadFromDisk(branch = this.activeBranch): Promise<boolean> {
    const filePath = this.cachePath(branch);
    if (!existsSync(filePath)) return false;
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (err) {
      log.warn({ branch, err }, `Failed to load cache for ${branch}`);
      return false;
    }
    try {
      const parsed = JSON.parse(raw) as SerializedBranchGraphState;
      if (parsed.version !== SNAPSHOT_VERSION) return false;
      if (
        !parsed.sourceLinks ||
        Object.entries(parsed.forward ?? {}).some(([source, targets]) => {
          const links = parsed.sourceLinks?.[source];
          return !Array.isArray(links) || (targets.length > 0 && links.length === 0);
        })
      ) {
        log.warn(
          { branch },
          `Incomplete backlink cache snapshot for ${branch}; rebuilding from disk`,
        );
        await this.discardCorruptSnapshot(filePath, branch, 'incomplete');
        return false;
      }
      this.states.set(branch, deserializeState(parsed));
      if (parsed.mtimes) {
        this.mtimesByBranch.set(branch, new Map(Object.entries(parsed.mtimes)));
      } else {
        this.mtimesByBranch.delete(branch);
      }
      return true;
    } catch (err) {
      log.warn(
        { branch, err },
        `Corrupt backlink cache snapshot for ${branch}; rebuilding from disk`,
      );
      await this.discardCorruptSnapshot(filePath, branch, 'malformed');
      return false;
    }
  }

  private async discardCorruptSnapshot(
    filePath: string,
    branch: string,
    reason: 'incomplete' | 'malformed',
  ): Promise<void> {
    try {
      await tracedRm(filePath, { force: true });
    } catch (err) {
      log.warn({ branch, reason, err }, 'Failed to discard corrupt backlink cache snapshot');
    }
  }

  clear(branch = this.activeBranch): void {
    this.states.set(branch, createEmptyState());
    this.mtimesByBranch.delete(branch);
  }

  async rebuildFromDisk(branch = this.activeBranch): Promise<void> {
    return instrumentIndexRebuild('backlink', 'full', () => this.rebuildFromDiskUnspanned(branch));
  }

  private async rebuildFromDiskUnspanned(branch: string): Promise<void> {
    const state = createEmptyState();
    const mtimes = new Map<string, number>();
    const rawDocs: Array<{ documentPath: string; filePath: string }> = [];
    await this.walkForPaths(this.contentDir, rawDocs);

    const seen = new Set<string>();
    const allDocs = rawDocs.filter(({ documentPath }) => {
      const stem = wikiLinkStem(documentPath);
      if (seen.has(stem)) return false;
      seen.add(stem);
      return true;
    });

    const BATCH_SIZE = 50;
    for (let i = 0; i < allDocs.length; i += BATCH_SIZE) {
      const batch = allDocs.slice(i, i + BATCH_SIZE);
      const settled = await Promise.allSettled(
        batch.map(async ({ documentPath, filePath }) => {
          const [fileStat, markdown] = await Promise.all([
            stat(filePath),
            readFile(filePath, 'utf-8'),
          ]);
          return { documentPath, mtimeMs: fileStat.mtimeMs, markdown };
        }),
      );

      for (const result of settled) {
        if (result.status === 'rejected') {
          log.warn({ err: result.reason }, 'Failed to rebuild entry');
          continue;
        }
        const { documentPath, mtimeMs, markdown } = result.value;
        mtimes.set(documentPath, mtimeMs);
        const classified = classifyPageLinks(markdown, documentPath, this.getFileOracle());
        const { body, linksByTarget: links, externals: externalLinks } = classified;
        const targets = new Set<string>();
        const externalTargets = new Map<string, { label: string | null; snippet: string | null }>();
        this.recordSkillRefsInto(state, documentPath, body);
        state.forward.set(documentPath, targets);
        state.sourceLinks.set(documentPath, classified.links);
        state.externalForward.set(documentPath, externalTargets);
        for (const link of links) {
          if (!link.target) continue;
          targets.add(link.target);
          let sources = state.backward.get(link.target);
          if (!sources) {
            sources = new Map();
            state.backward.set(link.target, sources);
          }
          sources.set(
            documentPath,
            mergeLinkMeta(sources.get(documentPath), {
              anchor: link.anchor,
              snippet: link.snippet,
              sourceForm: link.sourceForm,
              line: link.line,
              column: link.column,
              rawWikiTarget: link.rawWikiTarget === true,
              textDocumentTarget: link.textDocumentTarget === true,
            }),
          );
        }
        for (const link of externalLinks) {
          if (!link.url) continue;
          externalTargets.set(link.url, { label: link.label, snippet: link.snippet });
          let sources = state.externalBackward.get(link.url);
          if (!sources) {
            sources = new Map();
            state.externalBackward.set(link.url, sources);
          }
          sources.set(documentPath, { label: link.label, snippet: link.snippet });
        }
      }
    }

    this.states.set(branch, state);
    this.mtimesByBranch.set(branch, mtimes);
  }

  private async walkForPaths(
    dir: string,
    results: Array<{ documentPath: string; filePath: string }>,
  ): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      log.warn({ dir, err }, `Failed to read directory ${dir}`);
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        const relDir = toPosix(relative(this.contentDir, fullPath));
        if (this.contentFilter && relDir && this.contentFilter.isDirExcluded(relDir)) continue;
        await this.walkForPaths(fullPath, results);
      } else if (entry.isFile() && isSupportedDocFile(entry.name)) {
        const relPath = toPosix(relative(this.contentDir, fullPath));
        if (this.contentFilter?.isExcluded(relPath)) continue;
        results.push({ documentPath: relPath, filePath: fullPath });
      }
    }
  }

  async reconcileWithDisk(branch = this.activeBranch): Promise<{
    added: number;
    updated: number;
    deleted: number;
    changedDocs: Array<{ documentPath: string; filePath: string }>;
    deletedPaths: string[];
  }> {
    return instrumentIndexRebuild(
      'backlink',
      'reconcile',
      () => this.reconcileWithDiskUnspanned(branch),
      (diff) => ({
        'index.added': diff.added,
        'index.updated': diff.updated,
        'index.deleted': diff.deleted,
      }),
    );
  }

  private async reconcileWithDiskUnspanned(branch: string): Promise<{
    added: number;
    updated: number;
    deleted: number;
    deletedPaths: string[];
    changedDocs: Array<{ documentPath: string; filePath: string }>;
  }> {
    if (!existsSync(this.contentDir))
      return {
        added: 0,
        updated: 0,
        deleted: 0,
        deletedPaths: [],
        changedDocs: [],
      };

    const storedMtimes = this.mtimesByBranch.get(branch) ?? new Map<string, number>();
    const rawDocs: Array<{ documentPath: string; filePath: string }> = [];
    await this.walkForPaths(this.contentDir, rawDocs);

    const seen = new Set<string>();
    const docs = rawDocs.filter(({ documentPath }) => {
      const stem = wikiLinkStem(documentPath);
      if (seen.has(stem)) return false;
      seen.add(stem);
      return true;
    });

    const currentDocSet = new Set(docs.map((d) => d.documentPath));
    const newMtimes = new Map<string, number>();
    let added = 0;
    let updated = 0;

    const toProcess: Array<{
      documentPath: string;
      filePath: string;
      mtimeMs: number;
      isNew: boolean;
    }> = [];
    const statResults = await Promise.allSettled(
      docs.map(async ({ documentPath, filePath }) => ({
        documentPath,
        filePath,
        mtimeMs: (await stat(filePath)).mtimeMs,
      })),
    );
    for (const result of statResults) {
      if (result.status === 'rejected') continue;
      const { documentPath, filePath, mtimeMs } = result.value;
      const storedMtime = storedMtimes.get(documentPath);
      const unchanged = storedMtime !== undefined && storedMtime === mtimeMs;
      if (unchanged) {
        newMtimes.set(documentPath, mtimeMs);
        continue;
      }
      toProcess.push({
        documentPath,
        filePath,
        mtimeMs,
        isNew: storedMtime === undefined,
      });
    }

    const BATCH_SIZE = 50;
    for (let i = 0; i < toProcess.length; i += BATCH_SIZE) {
      const batch = toProcess.slice(i, i + BATCH_SIZE);
      const settled = await Promise.allSettled(
        batch.map(async ({ documentPath, filePath, mtimeMs, isNew }) => ({
          documentPath,
          mtimeMs,
          isNew,
          markdown: await readFile(filePath, 'utf-8'),
        })),
      );
      for (const result of settled) {
        if (result.status === 'rejected') {
          log.warn({ err: result.reason }, 'Failed to reconcile file');
          continue;
        }
        const { documentPath, mtimeMs, isNew, markdown } = result.value;
        this.updateDocumentFromMarkdown(documentPath, markdown, branch);
        newMtimes.set(documentPath, mtimeMs);
        if (isNew) added++;
        else updated++;
      }
    }

    let deleted = 0;
    const deletedPaths: string[] = [];
    const allKnownDocs = new Set([...storedMtimes.keys(), ...this.getState(branch).forward.keys()]);
    for (const documentPath of allKnownDocs) {
      if (parseGlobalSkillBundleDoc(documentPath)) continue;
      if (!currentDocSet.has(documentPath)) {
        this.deleteDocument(documentPath, branch);
        deleted++;
        deletedPaths.push(documentPath);
      }
    }

    this.mtimesByBranch.set(branch, newMtimes);
    return {
      added,
      updated,
      deleted,
      deletedPaths,
      changedDocs: toProcess.map(({ documentPath, filePath }) => ({ documentPath, filePath })),
    };
  }

  async ingestGlobalSkillBundles(
    roots: ReadonlyArray<string>,
    branch = this.activeBranch,
  ): Promise<void> {
    const live = new Set<string>();
    for (const root of roots) {
      if (!existsSync(root)) continue;
      let skillDirs: Dirent[];
      try {
        skillDirs = await readdir(root, { withFileTypes: true });
      } catch (err) {
        log.warn({ root, err }, `Failed to read global skills root ${root}`);
        continue;
      }
      for (const skillDir of skillDirs) {
        if (!skillDir.isDirectory()) continue;
        const name = skillDir.name;
        const dir = join(root, name);
        const skillPath = skillLivePath('global', name);
        if (existsSync(join(dir, 'SKILL.md'))) {
          if (parseGlobalSkillBundleDoc(skillPath)) {
            this.registerNodeOnly(skillPath, branch);
            live.add(skillPath);
            try {
              const raw = await readFile(join(dir, 'SKILL.md'), 'utf-8');
              this.recordSkillRefs(skillPath, stripFrontmatter(raw).body, branch);
            } catch (err) {
              log.warn({ dir, err }, 'global skill ref-scan failed; edges skipped');
            }
          }
        }
        const refs: Array<{ documentPath: string }> = [];
        await this.walkGlobalSkillReferences(join(dir, 'references'), name, '', refs);
        for (const { documentPath } of refs) {
          this.registerNodeOnly(documentPath, branch);
          live.add(documentPath);
        }
      }
    }
    const stale: string[] = [];
    for (const documentPath of this.getState(branch).forward.keys()) {
      if (parseGlobalSkillBundleDoc(documentPath) && !live.has(documentPath))
        stale.push(documentPath);
    }
    for (const documentPath of stale) this.deleteDocument(documentPath, branch);
  }

  private async walkGlobalSkillReferences(
    dir: string,
    skillName: string,
    prefix: string,
    results: Array<{ documentPath: string }>,
  ): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log.warn({ dir, err }, `Failed to read skill references dir ${dir}`);
      }
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await this.walkGlobalSkillReferences(join(dir, entry.name), skillName, rel, results);
      } else if (entry.isFile() && isSupportedDocFile(entry.name)) {
        results.push({
          documentPath: skillFileLivePath('global', skillName, `references/${rel}`),
        });
      }
    }
  }
}
