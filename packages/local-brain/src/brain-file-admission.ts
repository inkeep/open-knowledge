import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import {
  createContentFilter,
  isRelativePathOutsideRoot,
  type LiveContentFilter,
  scanInPlaceSkillDirs,
  skillRootPathsFor,
} from '@inkeep/openknowledge-server';

const IN_PLACE_COPIES = { includeCopies: true } as const;
const REGULAR_FILE = { regularFile: true } as const;

async function ignorePolicyRoot(brainDir: string, contentDir: string): Promise<string> {
  const canonical = await realpath(brainDir);
  return isRelativePathOutsideRoot(relative(canonical, contentDir), 'native')
    ? contentDir
    : canonical;
}

export async function createBrainContentFilter(options: {
  readonly projectDir: string;
  readonly contentDir: string;
  readonly singleDocRelPath?: string;
  readonly includeIgnoreRules?: boolean;
}): Promise<LiveContentFilter> {
  const { contentDir } = options;
  return createContentFilter({
    projectDir: await ignorePolicyRoot(options.projectDir, contentDir),
    contentDir,
    ...(options.includeIgnoreRules === undefined
      ? {}
      : { includeIgnoreRules: options.includeIgnoreRules }),
    ...(options.singleDocRelPath === undefined
      ? {}
      : { singleDocRelPath: options.singleDocRelPath }),
    includeAssets: false,
    liveIgnoreFiles: true,
    skipUnreadableIgnoreFiles: true,
    normalizeIgnorePaths: true,
    textOnlyDocuments: true,
    inPlaceSkillDirs: scanInPlaceSkillDirs(contentDir, IN_PLACE_COPIES),
    rescanInPlaceSkillDirs: () => scanInPlaceSkillDirs(contentDir, IN_PLACE_COPIES),
    skillRootPaths: skillRootPathsFor(contentDir),
  });
}

export type BrainFileExclusion = 'git-rule' | 'built-in';

export type BrainFileAdmission =
  | { readonly kind: 'not-ignored' }
  | { readonly kind: 'ignored'; readonly by: BrainFileExclusion }
  | { readonly kind: 'undecided'; readonly cause: unknown };

function ignoredIn(filter: LiveContentFilter, parts: readonly string[]): boolean {
  for (let depth = 1; depth < parts.length; depth++)
    if (filter.isDirExcluded(parts.slice(0, depth).join('/'))) return true;
  return filter.isExcluded(parts.join('/'), REGULAR_FILE);
}

export async function judgeBrainFile(
  brainFolder: string,
  file: string,
): Promise<BrainFileAdmission> {
  try {
    const folder = await realpath(brainFolder);
    const parts = relative(folder, file).split(sep);
    const withoutGitRules = await createBrainContentFilter({
      projectDir: brainFolder,
      contentDir: folder,
      includeIgnoreRules: false,
    });
    if (ignoredIn(withoutGitRules, parts)) return { kind: 'ignored', by: 'built-in' };
    const filter = await createBrainContentFilter({ projectDir: brainFolder, contentDir: folder });
    return ignoredIn(filter, parts) ? { kind: 'ignored', by: 'git-rule' } : { kind: 'not-ignored' };
  } catch (cause) {
    return { kind: 'undecided', cause };
  }
}
