import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BundleId } from './skill-bundles.ts';

export type { BundleId };

export interface ResolveBundledSkillDirOptions {
  home?: string;
  platform?: NodeJS.Platform;
  checkDesktop?: boolean;
}

const DESKTOP_SKILLS_REL = 'OpenKnowledge.app/Contents/Resources/cli/dist/assets/skills';

function runsFromSource(moduleUrl: string): boolean {
  return new URL(moduleUrl).pathname.endsWith('.ts');
}

function bundledSkillCandidates(
  which: string,
  moduleUrl: string,
  opts: ResolveBundledSkillDirOptions,
): string[] {
  const platform = opts.platform ?? process.platform;
  const checkDesktop = opts.checkDesktop ?? false;
  const home = opts.home ?? homedir();

  const candidates: string[] = [];
  const pinned = process.env.OK_BUNDLED_SKILLS_DIR;
  if (pinned) candidates.push(join(pinned, which));
  const underTest = process.env.NODE_ENV === 'test';
  if (checkDesktop && platform === 'darwin') {
    if (!underTest) candidates.push(join('/Applications', DESKTOP_SKILLS_REL, which));
    if (!underTest || opts.home !== undefined) {
      candidates.push(join(home, 'Applications', DESKTOP_SKILLS_REL, which));
    }
  }
  if (runsFromSource(moduleUrl)) {
    candidates.push(fileURLToPath(new URL(`../assets/skills/${which}`, moduleUrl)));
    return candidates;
  }
  candidates.push(fileURLToPath(new URL(`../dist/assets/skills/${which}`, moduleUrl)));
  candidates.push(fileURLToPath(new URL(`../assets/skills/${which}`, moduleUrl)));
  candidates.push(fileURLToPath(new URL(`./assets/skills/${which}`, moduleUrl)));
  return candidates;
}

function missingBundleMessage(which: string, moduleUrl: string, candidates: string[]): string {
  const remedy = runsFromSource(moduleUrl)
    ? 'Running from source, only the source assets are read, so the bundle name is unknown or its directory under packages/server/assets/skills is missing.'
    : 'This usually means the package build did not copy packages/server/assets into dist/assets. Run `pnpm run build` in the package that ships the skills before publishing.';
  return `Bundled skill asset directory not found for bundle '${which}'. Tried: ${candidates.join(', ')}. ${remedy}`;
}

export function resolveBundledSkillDir(
  which: BundleId | (string & {}),
  opts: ResolveBundledSkillDirOptions = {},
): string {
  const candidates = bundledSkillCandidates(which, import.meta.url, opts);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(missingBundleMessage(which, import.meta.url, candidates));
}

export const __testing = {
  bundledSkillCandidates,
  missingBundleMessage,
};
