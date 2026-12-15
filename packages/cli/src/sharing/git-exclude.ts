import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  currentDesktopProduct,
  EDITOR_PROJECT_SKILL_ROOT,
  type EditorId,
  INSTALLED_SKILLS_REL,
  OPENKNOWLEDGE_DIR,
  parseInstalledSkills,
  RENAMED_BUILTIN_SKILLS,
  RESERVED_PROJECT_SKILL_NAME,
  RETIRED_HYPHENATED_CONFIG_DIR,
  retiredPiExtensionProjectPaths,
} from '@inkeep/openknowledge-core';
import { discoverGitRepository } from '@inkeep/openknowledge-core/git-repository';
import { ALL_EDITOR_IDS, EDITOR_TARGETS } from '../commands/editors.ts';

const CLAUDE_LAUNCH_JSON = '.claude/launch.json';

interface ExcludeUnavailable {
  kind: 'no-exclude';
  reason: 'no-git' | 'no-info-dir' | 'malformed-pointer' | 'inaccessible';
}

export type ExcludeRemovalResult =
  | { kind: 'updated'; addedExceptions: string[]; removed: string[] }
  | ExcludeUnavailable;

export function getOkArtifactPaths(brainRoot: string): readonly string[] {
  const paths: string[] = [`${OPENKNOWLEDGE_DIR}/`];
  for (const id of ALL_EDITOR_IDS) {
    const target = EDITOR_TARGETS[id];
    if (target.projectConfigPath) {
      paths.push(toBrainRelative(target.projectConfigPath(brainRoot), brainRoot));
    }
  }
  paths.push(...retiredPiExtensionProjectPaths(currentDesktopProduct()));
  paths.push(CLAUDE_LAUNCH_JSON);
  return Array.from(new Set(paths));
}

export function getInstalledSkillProjectionPaths(brainRoot: string): readonly string[] {
  const markerPath = join(brainRoot, ...INSTALLED_SKILLS_REL);
  if (!existsSync(markerPath)) return [];
  try {
    const marker = parseInstalledSkills(readFileSync(markerPath, 'utf-8'));
    if (!marker) return [];
    const paths: string[] = [];
    for (const [name, entry] of Object.entries(marker.skills)) {
      if (name === RESERVED_PROJECT_SKILL_NAME || RENAMED_BUILTIN_SKILLS[name] !== undefined)
        continue;
      for (const host of entry.hosts) {
        const root = EDITOR_PROJECT_SKILL_ROOT[host as EditorId];
        if (root) paths.push(`${root}/${name}/`);
      }
    }
    return Array.from(new Set(paths));
  } catch {
    return [];
  }
}

export function removeOkPathsFromGitExclude(
  brainRoot: string,
  paths: readonly string[],
): ExcludeRemovalResult {
  const resolved = resolveExcludePath(brainRoot);
  if (resolved.kind !== 'ok') return resolved.result;
  if (!existsSync(resolved.path)) {
    return { kind: 'updated', addedExceptions: [], removed: [] };
  }

  const pathsToShare = [...paths];
  const retiredPaths = paths.includes(`${OPENKNOWLEDGE_DIR}/`)
    ? [`${RETIRED_HYPHENATED_CONFIG_DIR}/`]
    : [];
  const variantsByPath = [...pathsToShare, ...retiredPaths].map((path) =>
    buildVariants(scopeExcludePattern(path, resolved.brainSubPath)),
  );
  const allVariants = new Set<string>();
  for (const set of variantsByPath) {
    for (const v of set) allVariants.add(v);
  }
  for (const path of getInstalledSkillProjectionPaths(brainRoot)) {
    pathsToShare.push(path);
    allVariants.add(scopeExcludePattern(path, resolved.brainSubPath));
  }
  let before: string;
  try {
    before = readFileSync(resolved.path, 'utf-8');
  } catch {
    return { kind: 'no-exclude', reason: 'inaccessible' };
  }
  const lines = before.split('\n');
  const removedLines = new Set<string>();
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (allVariants.has(trimmed)) {
      removedLines.add(trimmed);
      continue;
    }
    kept.push(line);
  }

  const removed = [...removedLines];
  const remaining = collectPresentVariants(kept.join('\n'));
  const addedExceptions =
    resolved.brainSubPath === ''
      ? []
      : pathsToShare
          .filter((path) => isPathExcluded(remaining, path, resolved.brainSubPath))
          .map((path) => `!${scopeExcludePattern(path, resolved.brainSubPath)}`);

  if (removedLines.size === 0 && addedExceptions.length === 0) {
    return { kind: 'updated', addedExceptions: [], removed: [] };
  }

  const retained = kept.join('\n');
  const separator = retained.length === 0 || retained.endsWith('\n') ? '' : '\n';
  const after =
    addedExceptions.length === 0
      ? retained
      : `${retained}${separator}${addedExceptions.join('\n')}\n`;
  if (after !== before) {
    try {
      writeFileSync(resolved.path, after, 'utf-8');
    } catch {
      return { kind: 'no-exclude', reason: 'inaccessible' };
    }
  }
  return { kind: 'updated', addedExceptions, removed };
}

type ResolveExcludePathResult =
  | { kind: 'ok'; path: string; brainSubPath: string }
  | { kind: 'no-exclude'; result: ExcludeUnavailable };

function resolveExcludePath(brainRoot: string): ResolveExcludePathResult {
  const inspected = discoverGitRepository(brainRoot);
  switch (inspected.kind) {
    case 'repository': {
      const commonDir = inspected.repository.readCommonDir();
      if (commonDir.kind === 'unreadable') {
        return { kind: 'no-exclude', result: { kind: 'no-exclude', reason: 'inaccessible' } };
      }
      const info = join(commonDir.path, 'info');
      if (!existsSync(info)) {
        return { kind: 'no-exclude', result: { kind: 'no-exclude', reason: 'no-info-dir' } };
      }
      return {
        kind: 'ok',
        path: join(info, 'exclude'),
        brainSubPath: inspected.repository.projectSubPath,
      };
    }
    case 'absent':
      return { kind: 'no-exclude', result: { kind: 'no-exclude', reason: 'no-git' } };
    case 'malformed-pointer':
      return {
        kind: 'no-exclude',
        result: { kind: 'no-exclude', reason: 'malformed-pointer' },
      };
    case 'inaccessible':
      return { kind: 'no-exclude', result: { kind: 'no-exclude', reason: 'inaccessible' } };
  }
}

function buildVariants(path: string): Set<string> {
  const unanchored = path.replace(/^\//, '');
  const noTrail = unanchored.replace(/\/$/, '');
  return new Set([unanchored, noTrail, `/${unanchored}`, `/${noTrail}`]);
}

function escapeIgnoreLiteral(path: string): string {
  return path.replace(/[\\*?[\] ]/g, '\\$&');
}

function scopeExcludePattern(path: string, brainSubPath: string): string {
  if (brainSubPath === '') return path;
  const unanchored = path.replace(/^\//, '');
  const basenameOnly = !path.startsWith('/') && !unanchored.replace(/\/$/, '').includes('/');
  return `/${escapeIgnoreLiteral(toPosix(brainSubPath))}/${basenameOnly ? '**/' : ''}${escapeIgnoreLiteral(unanchored)}`;
}

function isPathExcluded(patterns: readonly string[], path: string, brainSubPath: string): boolean {
  const variants = buildVariants(scopeExcludePattern(path, brainSubPath));
  const basename = path.replace(/\/$/, '');
  if (brainSubPath !== '' && !basename.includes('/')) {
    variants.add(basename);
    variants.add(path);
  }
  let excluded = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (variants.has(negated ? pattern.slice(1) : pattern)) excluded = !negated;
  }
  return excluded;
}

function collectPresentVariants(excludeFileContent: string): string[] {
  const present: string[] = [];
  for (const raw of excludeFileContent.split('\n')) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    present.push(trimmed);
  }
  return present;
}

function toBrainRelative(absPath: string, brainRoot: string): string {
  return toPosix(relative(brainRoot, absPath));
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}
