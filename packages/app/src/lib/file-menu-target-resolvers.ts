import type { CloudSyncedItem } from '@inkeep/openknowledge-core/desktop-bridge';
import type { HandoffDispatchInput } from '@/components/handoff/useHandoffDispatch';
import {
  buildBrainScopedHandoffInput,
  buildFolderHandoffInput,
  buildHandoffInput,
  buildSkillHandoffInput,
} from '@/components/handoff/useHandoffDispatch';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { type Brain, docNameToRelativePath, joinBrainPath } from './brain-paths';

export function resolveActiveTargetAbsPath(
  activeTarget: ResolvedNavigationTarget | null,
  workspace: Brain,
): string {
  if (activeTarget?.kind === 'doc') {
    return joinBrainPath(
      workspace.contentDir,
      docNameToRelativePath(activeTarget.docName),
      workspace.pathSeparator,
    );
  }
  if (activeTarget?.kind === 'folder-index') {
    return joinBrainPath(
      workspace.contentDir,
      docNameToRelativePath(activeTarget.docName),
      workspace.pathSeparator,
    );
  }
  if (activeTarget?.kind === 'folder') {
    return joinBrainPath(workspace.contentDir, activeTarget.folderPath, workspace.pathSeparator);
  }
  if (activeTarget?.kind === 'asset') {
    return joinBrainPath(workspace.contentDir, activeTarget.assetPath, workspace.pathSeparator);
  }
  return workspace.contentDir;
}

export function resolveActiveTargetSyncedItem(
  activeTarget: ResolvedNavigationTarget | null,
): CloudSyncedItem {
  if (activeTarget === null) return { kind: 'root' };
  switch (activeTarget.kind) {
    case 'doc':
    case 'folder-index':
      return { kind: 'document', docName: activeTarget.docName };
    case 'folder':
      return { kind: 'folder', relPath: activeTarget.folderPath };
    case 'asset':
      return { kind: 'asset', relPath: activeTarget.assetPath };
    case 'large-file':
    case 'skill-file':
    case 'skills':
    case 'skill-preview':
    case 'missing':
      return { kind: 'root' };
  }
}

export function resolveActiveTargetRelativePath(
  activeTarget: ResolvedNavigationTarget | null,
): string {
  if (activeTarget?.kind === 'doc' || activeTarget?.kind === 'folder-index') {
    return docNameToRelativePath(activeTarget.docName);
  }
  if (activeTarget?.kind === 'folder') {
    return activeTarget.folderPath;
  }
  if (activeTarget?.kind === 'asset') {
    return activeTarget.assetPath;
  }
  return '';
}

export function buildSendToAiInputForActiveTarget(
  activeTarget: ResolvedNavigationTarget | null,
  workspace: Brain | null,
): HandoffDispatchInput | null {
  if (activeTarget === null) {
    return buildBrainScopedHandoffInput({ workspace });
  }
  if (activeTarget.kind === 'folder') {
    if (!workspace) return null;
    return buildFolderHandoffInput({
      folderRelativePath: activeTarget.folderPath,
      workspace,
    });
  }
  if (activeTarget.kind === 'doc' || activeTarget.kind === 'folder-index') {
    return buildHandoffInput({ docName: activeTarget.docName, workspace });
  }
  if (activeTarget.kind === 'skill-preview') {
    return buildSkillHandoffInput({
      skillName: activeTarget.name,
      scope: activeTarget.level ?? 'project',
      workspace,
    });
  }
  if (activeTarget.kind === 'skill-file') {
    return buildSkillHandoffInput({
      skillName: activeTarget.name,
      scope: activeTarget.scope,
      workspace,
    });
  }
  return null;
}
