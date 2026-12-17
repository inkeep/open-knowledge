import { createHash } from 'node:crypto';
import { lstatSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ALL_EDITOR_IDS,
  currentDesktopProduct,
  EDITOR_USER_SKILL_ROOT,
  type EditorId,
  isOpenKnowledgeWrittenSkillMd,
  isPreStampCloudSkillMd,
  RENAMED_BUILTIN_SKILLS,
  RESERVED_PROJECT_SKILL_NAME,
  skillRootsReadBy,
} from '@inkeep/openknowledge-core';
import {
  assertSkillTargetContained,
  cloudSkillRootDir,
  cloudUserSkillRootBase,
  readRegularSkillMd,
} from './cloud-skill-roots.ts';
import {
  holdsFilesBesideSkillMd,
  recordedDiscoveryBaseHashMatches,
} from './discovery-skill-index.ts';

type Env = Readonly<Record<string, string | undefined>>;

export type RetiredSkillCopyState = 'absent' | 'ours' | 'changed' | 'foreign' | 'unreadable';

export function isRetiredBuiltinSkillName(name: string): boolean {
  return RENAMED_BUILTIN_SKILLS[name] !== undefined;
}

export function retiredSkillCopyState(dir: string): RetiredSkillCopyState {
  let text: string | null;
  try {
    text = readRegularSkillMd(join(dir, 'SKILL.md'));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  if (text === null || !isOpenKnowledgeWrittenSkillMd(text, digest)) return 'foreign';
  const unedited =
    isPreStampCloudSkillMd(text, digest) || recordedDiscoveryBaseHashMatches(text) === true;
  if (!unedited) return 'changed';
  try {
    return holdsFilesBesideSkillMd(dir) ? 'changed' : 'ours';
  } catch {
    return 'unreadable';
  }
}

function digest(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex');
}

function loadableSuccessorBeside(copy: RetiredSkillCopy): boolean {
  const dir = join(dirname(copy.path), copy.successor);
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const text = readRegularSkillMd(join(dir, 'SKILL.md'));
    return text !== null && isOpenKnowledgeWrittenSkillMd(text, digest);
  } catch {
    return false;
  }
}

export interface RetiredSkillCopy {
  readonly path: string;
  readonly containWithin: string;
  readonly retiredName: string;
  readonly successor: string;
  readonly state: Exclude<RetiredSkillCopyState, 'absent'>;
}

export interface RetiredSkillCopyOutcome {
  readonly path: string;
  readonly retiredName: string;
  readonly successor: string;
  readonly action: 'removed' | 'kept-changed' | 'kept-foreign' | 'failed';
  readonly error?: string;
}

export interface RetiredSkillCopyOptions {
  readonly home: string;
  readonly env?: Env;
  readonly editors?: readonly EditorId[];
}

export function findRetiredBuiltinSkillCopies(
  options: RetiredSkillCopyOptions,
): RetiredSkillCopy[] {
  if (currentDesktopProduct().discoverySkillDirName !== RESERVED_PROJECT_SKILL_NAME) return [];
  const env = options.env ?? process.env;
  const roots = new Map<string, string>();
  for (const editor of options.editors ?? ALL_EDITOR_IDS)
    for (const root of [...skillRootsReadBy(editor, 'user'), EDITOR_USER_SKILL_ROOT[editor]]) {
      if (root === null) continue;
      roots.set(
        cloudSkillRootDir('user', options.home, root, env),
        cloudUserSkillRootBase(options.home, root, env),
      );
    }
  const copies: RetiredSkillCopy[] = [];
  for (const [rootDir, containWithin] of roots)
    for (const [retiredName, successor] of Object.entries(RENAMED_BUILTIN_SKILLS)) {
      const path = join(rootDir, retiredName);
      const state = retiredSkillCopyState(path);
      if (state !== 'absent') copies.push({ path, containWithin, retiredName, successor, state });
    }
  return copies;
}

export interface SweepRetiredSkillCopiesOptions extends RetiredSkillCopyOptions {
  readonly keepSuccessors?: ReadonlySet<string>;
}

const KEPT_ACTION = {
  changed: 'kept-changed',
  foreign: 'kept-foreign',
} as const satisfies Partial<Record<RetiredSkillCopyState, RetiredSkillCopyOutcome['action']>>;

export function sweepRetiredBuiltinSkillCopies(
  options: SweepRetiredSkillCopiesOptions,
): RetiredSkillCopyOutcome[] {
  return findRetiredBuiltinSkillCopies(options)
    .filter((copy) => options.keepSuccessors?.has(copy.successor) !== true)
    .filter((copy) => copy.state !== 'ours' || loadableSuccessorBeside(copy))
    .map(({ path, containWithin, retiredName, successor, state }): RetiredSkillCopyOutcome => {
      const named = { path, retiredName, successor };
      if (state === 'unreadable')
        return { ...named, action: 'failed', error: `Could not read ${join(path, 'SKILL.md')}.` };
      if (state !== 'ours') return { ...named, action: KEPT_ACTION[state] };
      try {
        assertSkillTargetContained(path, containWithin);
        rmSync(path, { recursive: true, force: true });
        return { ...named, action: 'removed' };
      } catch (err) {
        return {
          ...named,
          action: 'failed',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
}
