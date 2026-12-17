import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  ALL_EDITOR_IDS,
  CLOUD_SKILL_ROOTS,
  currentDesktopProduct,
  type EditorId,
  pickCloudSkillRoots,
} from '@inkeep/openknowledge-core';
import {
  assertSkillTargetContained,
  cloudSkillCopyRoots,
  cloudSkillDirAtRoot,
  cloudSkillFolderState,
  cloudUserSkillRootBase,
  isCloudUserSkillHostPresent,
} from './cloud-skill-roots.ts';
import { displayPath } from './registry-probes.ts';
import { sweepRetiredBuiltinSkillCopies } from './retired-skill-copies.ts';
import { BrainPathSafetyError } from './write-brain-skill.ts';
import { removeUserSkill, removeUserSkillAt, writeUserSkill } from './write-user-skill.ts';

type SkippedRoot = { root: string; reason: 'folder-linked' | 'name-taken' };

function resolvedPath(path: string): string {
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  return join(realpathSync(existing), relative(existing, path));
}

function planUserSkillSetup(home: string) {
  const name = currentDesktopProduct().discoverySkillDirName;
  const present = new Map<string, EditorId>();
  const candidates: EditorId[] = [];
  const linked = new Map<string, SkippedRoot>();
  const skipped = new Map<string, SkippedRoot>();
  const targets = new Map<string, EditorId>();
  const directory = (root: string) => cloudSkillDirAtRoot('user', home, root, name);
  const folder = (root: string) => resolvedPath(dirname(directory(root)));
  const claimed = new Set<string>();
  const claim = <T>(roots: Map<string, T>, root: string, value: T) => {
    const key = folder(root);
    if (claimed.has(key)) return;
    claimed.add(key);
    roots.set(root, value);
  };

  for (const editor of ALL_EDITOR_IDS) {
    if (!isCloudUserSkillHostPresent(editor, home)) continue;
    const own = CLOUD_SKILL_ROOTS.user[editor];
    if (own === null) continue;
    const copies = cloudSkillCopyRoots('user', editor, home, name);
    for (const root of new Set([own, ...copies])) {
      const key = folder(root);
      if (claimed.has(key)) continue;
      const dir = directory(root);
      const displayRoot = displayPath(dirname(dir), home);
      try {
        assertSkillTargetContained(dir, cloudUserSkillRootBase(home, root));
      } catch (error) {
        if (!(error instanceof BrainPathSafetyError)) claim(targets, root, editor);
        else if (!linked.has(key)) linked.set(key, { root: displayRoot, reason: 'folder-linked' });
        continue;
      }
      if (copies.includes(root)) {
        claim(present, root, editor);
        continue;
      }
      const state = cloudSkillFolderState(dir);
      const entry = statSync(dir, { throwIfNoEntry: false });
      if (
        state === 'foreign' ||
        (entry !== undefined && (state === 'absent' || !entry.isDirectory()))
      )
        claim(skipped, root, { root: displayRoot, reason: 'name-taken' });
      else if (copies.length === 0) {
        if (state === 'unreadable') claim(targets, root, editor);
        else candidates.push(editor);
      }
    }
  }

  for (const { editor, root } of pickCloudSkillRoots(
    candidates,
    'user',
    [...present.keys()],
    folder,
  ))
    claim(targets, root, editor);
  for (const [key, skip] of linked) if (!claimed.has(key)) skipped.set(key, skip);
  return {
    name,
    present,
    skipped,
    targets,
    disclosed: new Map([...present, ...targets]),
    directory,
  };
}

export function prepareUserSkillSetup(home: string) {
  const { name, present, skipped, disclosed, directory } = planUserSkillSetup(home);
  const paths = [...disclosed.keys()].map((root) => displayPath(directory(root), home));

  return {
    name,
    paths,
    installed: present.size > 0,
    skipped: [...skipped.values()],
    apply(enabled: boolean) {
      const current = planUserSkillSetup(home);
      const results = enabled
        ? [...current.targets.values()].map((editor) => writeUserSkill(editor, home))
        : [...current.disclosed].map(([root, reader]) => {
            const owner = ALL_EDITOR_IDS.find((id) => CLOUD_SKILL_ROOTS.user[id] === root);
            return owner === undefined
              ? removeUserSkillAt(
                  reader,
                  current.directory(root),
                  cloudUserSkillRootBase(home, root),
                )
              : removeUserSkill(owner, home);
          });
      if (enabled && current.present.size > 0) sweepRetiredBuiltinSkillCopies({ home });
      const failures: string[] = [];
      const kept: string[] = [];
      for (const result of results) {
        if (result.action === 'failed') failures.push(result.error ?? result.path);
        if (result.action === 'kept-changed') kept.push(displayPath(dirname(result.path), home));
      }
      return failures.length === 0
        ? { ok: true as const, kept }
        : { ok: false as const, error: failures.join('; ') };
    },
  };
}
