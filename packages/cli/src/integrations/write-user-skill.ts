import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ALL_EDITOR_IDS,
  currentDesktopProduct,
  openKnowledgeSkillTextFor,
} from '@inkeep/openknowledge-core';
import {
  BUNDLE_SKILL_NAME,
  resolveBundledSkillDir,
} from '@inkeep/openknowledge-server/cli-support';
import type { EditorId } from '../commands/editors.ts';
import {
  assertSkillTargetContained,
  cloudSkillDir,
  cloudSkillFolderState,
  cloudUserSkillBase,
  findCloudSkillCopy,
  isCloudUserSkillHostPresent,
} from './cloud-skill-roots.ts';
import {
  cachedDiscoveryCatalog,
  classifyDiscoverySkillCopy,
  refreshDiscoverySkill,
  skillRefreshLog,
} from './discovery-skill-index.ts';
import { replaceBundleDir } from './replace-bundle-dir.ts';
import { sweepRetiredBuiltinSkillCopies } from './retired-skill-copies.ts';

function userSkillPath(editor: EditorId, home: string): string | null {
  const dir = cloudSkillDir('user', editor, home, BUNDLE_SKILL_NAME.discovery);
  return dir === null ? null : join(dir, 'SKILL.md');
}

interface UserSkillResultBase {
  readonly editorId: EditorId;
  readonly label: string;
  readonly path: string;
  readonly error?: string;
}

export interface UserSkillWriteResult extends UserSkillResultBase {
  readonly action:
    | 'written'
    | 'overwritten'
    | 'skipped-unsupported'
    | 'skipped-present'
    | 'skipped-foreign'
    | 'failed';
}

export interface UserSkillRemoveResult extends UserSkillResultBase {
  readonly action:
    | 'removed'
    | 'not-present'
    | 'skipped-unsupported'
    | 'skipped-foreign'
    | 'kept-changed'
    | 'failed';
}

interface OwnershipBlocked extends UserSkillResultBase {
  readonly action: 'failed' | 'skipped-foreign';
}

function ownershipBlock(editor: EditorId, skillPath: string): OwnershipBlocked | null {
  const ownership = cloudSkillFolderState(dirname(skillPath));
  if (ownership === 'unreadable')
    return {
      editorId: editor,
      label: editor,
      action: 'failed',
      path: skillPath,
      error: `Could not read the existing skill at ${skillPath}.`,
    };
  if (ownership === 'foreign')
    return { editorId: editor, label: editor, action: 'skipped-foreign', path: skillPath };
  return null;
}

export function writeUserSkill(editor: EditorId, home: string): UserSkillWriteResult {
  const skillPath = userSkillPath(editor, home);
  if (skillPath === null) {
    return { editorId: editor, label: editor, action: 'skipped-unsupported', path: '' };
  }
  if (!isCloudUserSkillHostPresent(editor, home)) {
    return { editorId: editor, label: editor, action: 'skipped-unsupported', path: skillPath };
  }
  const copy = findCloudSkillCopy('user', editor, home, BUNDLE_SKILL_NAME.discovery);
  if (copy !== null && !copy.own) {
    sweepRetiredBuiltinSkillCopies({ home, editors: [editor] });
    return {
      editorId: editor,
      label: editor,
      action: 'skipped-present',
      path: join(copy.dir, 'SKILL.md'),
    };
  }
  const blocked = ownershipBlock(editor, skillPath);
  if (blocked !== null) return blocked;
  try {
    const sourceDir = resolveBundledSkillDir('discovery', { checkDesktop: true });
    assertSkillTargetContained(dirname(skillPath), cloudUserSkillBase(editor, home));
    const product = currentDesktopProduct();
    const action = replaceBundleDir(sourceDir, skillPath, (text) =>
      openKnowledgeSkillTextFor(text, product),
    );
    const cached = cachedDiscoveryCatalog(home, product);
    if (cached.kind === 'complete') refreshDiscoverySkill(home, skillRefreshLog(home), cached);
    sweepRetiredBuiltinSkillCopies({ home, editors: [editor] });
    return { editorId: editor, label: editor, action, path: skillPath };
  } catch (err) {
    return {
      editorId: editor,
      label: editor,
      action: 'failed',
      path: skillPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function userSkillPresentAnywhere(home: string): boolean {
  const product = currentDesktopProduct();
  return ALL_EDITOR_IDS.some((editor) => {
    const copy = findCloudSkillCopy('user', editor, home, BUNDLE_SKILL_NAME.discovery);
    return copy !== null && classifyDiscoverySkillCopy(copy.dir, product).kind === 'ours';
  });
}

export function removeUserSkill(editor: EditorId, home: string): UserSkillRemoveResult {
  const skillPath = userSkillPath(editor, home);
  if (skillPath === null) {
    return { editorId: editor, label: editor, action: 'skipped-unsupported', path: '' };
  }
  const targetDir = dirname(skillPath);
  try {
    if (!existsSync(skillPath)) {
      return { editorId: editor, label: editor, action: 'not-present', path: skillPath };
    }
    const blocked = ownershipBlock(editor, skillPath);
    if (blocked !== null) return blocked;
    assertSkillTargetContained(targetDir, cloudUserSkillBase(editor, home));
    if (classifyDiscoverySkillCopy(targetDir, currentDesktopProduct()).kind !== 'ours')
      return { editorId: editor, label: editor, action: 'kept-changed', path: skillPath };
    rmSync(targetDir, { recursive: true, force: true });
    return { editorId: editor, label: editor, action: 'removed', path: skillPath };
  } catch (err) {
    return {
      editorId: editor,
      label: editor,
      action: 'failed',
      path: skillPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
