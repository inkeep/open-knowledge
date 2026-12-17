import { readdirSync, readFileSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  DESKTOP_PRODUCTS,
  openKnowledgeSkillTextFor,
  RESERVED_PROJECT_SKILL_NAME,
  type SkillProductNames,
} from '@inkeep/openknowledge-core';
import { tracedMkdirSync, tracedWriteFileSync } from '../fs-traced.ts';
import type { PinoLogger } from '../logger.ts';
import { stagedInstall } from './staged-install.ts';

const BRAIN_SKILL_STAGE_PARENT = 'agent-skill';
const BRAIN_SKILL_STAGE_NAME = RESERVED_PROJECT_SKILL_NAME;
export const BRAIN_SKILL_ENTRY = 'SKILL.md';

const MISSING_OR_WRONG_KIND = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

export function brainSkillStageDir(localDir: string, product?: SkillProductNames): string {
  return join(
    localDir,
    BRAIN_SKILL_STAGE_PARENT,
    product?.cliCommandName === DESKTOP_PRODUCTS.oss.cliCommandName
      ? DESKTOP_PRODUCTS.oss.discoverySkillDirName
      : BRAIN_SKILL_STAGE_NAME,
  );
}

function renderedText(src: string, product: SkillProductNames): string {
  return openKnowledgeSkillTextFor(readFileSync(src, 'utf8'), product);
}

function copyRendered(sourceDir: string, destDir: string, product: SkillProductNames): void {
  tracedMkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(sourceDir)) {
    const src = join(sourceDir, entry);
    const dest = join(destDir, entry);
    if (statSync(src).isDirectory()) copyRendered(src, dest, product);
    else tracedWriteFileSync(dest, renderedText(src, product));
  }
}

function fileMatches(src: string, dest: string, product: SkillProductNames): boolean {
  let destBytes: Buffer;
  try {
    destBytes = readFileSync(dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== undefined && MISSING_OR_WRONG_KIND.has(code)) return false;
    throw err;
  }
  return Buffer.from(renderedText(src, product), 'utf8').equals(destBytes);
}

export function stagedBundleMatches(
  sourceDir: string,
  stagedDir: string,
  product: SkillProductNames,
): boolean {
  const sourceEntries = readdirSync(sourceDir);
  let stagedEntries: Set<string>;
  try {
    stagedEntries = new Set(readdirSync(stagedDir));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== undefined && MISSING_OR_WRONG_KIND.has(code)) return false;
    throw err;
  }
  if (sourceEntries.length !== stagedEntries.size) return false;
  for (const entry of sourceEntries) {
    if (!stagedEntries.has(entry)) return false;
    const src = join(sourceDir, entry);
    const dest = join(stagedDir, entry);
    if (statSync(src).isDirectory()) {
      let destIsDir: boolean;
      try {
        destIsDir = statSync(dest).isDirectory();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== undefined && MISSING_OR_WRONG_KIND.has(code)) return false;
        throw err;
      }
      if (!destIsDir || !stagedBundleMatches(src, dest, product)) return false;
    } else if (!fileMatches(src, dest, product)) {
      return false;
    }
  }
  return true;
}

export class BrainSkillSymlinkError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`refusing to stage the project skill through a symlink at ${path}`);
    this.name = 'ProjectSkillSymlinkError';
    this.path = path;
  }
}

async function assertNotSymlink(path: string): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) throw new BrainSkillSymlinkError(path);
}

export interface StageBrainSkillOptions {
  localDir: string;
  sourceDir: string;
  product: SkillProductNames;
  log: PinoLogger;
  logContext?: Record<string, unknown>;
}

export async function stageBrainSkill(opts: StageBrainSkillOptions): Promise<string> {
  const stageDir = brainSkillStageDir(opts.localDir, opts.product);
  const parentDir = dirname(stageDir);
  const guardDestination = async (): Promise<void> => {
    await assertNotSymlink(parentDir);
    await assertNotSymlink(stageDir);
  };
  return stagedInstall<string>({
    versionDir: stageDir,
    stagingLabel: BRAIN_SKILL_STAGE_NAME,
    findInstalled: async () => {
      await guardDestination();
      return stagedBundleMatches(opts.sourceDir, stageDir, opts.product) ? stageDir : null;
    },
    prepare: async (stagingDir) => {
      copyRendered(opts.sourceDir, stagingDir, opts.product);
      return stagingDir;
    },
    log: opts.log,
    logPrefix: '[acp-threads]',
    logContext: opts.logContext ?? {},
    installedMessage: 'project skill staged',
    missingAfterCommitMessage: 'project skill missing after the staging commit',
  });
}
