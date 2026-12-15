import {
  ATTACHMENT_FOLDER_PATH_VARIABLES,
  type AttachmentFolderPathInputIssue,
  attachmentFolderPathInputIssue,
  canonicalAttachmentFolderPath,
  normalizeAttachmentFolderPath,
} from '@inkeep/openknowledge-core/asset-naming';
import {
  OPENKNOWLEDGE_DIR,
  RETIRED_CONFIG_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH } from '@inkeep/openknowledge-core/constants/upload';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { isolatePath } from '@/lib/path-utils';

export type AttachmentPlacementMode =
  | 'same-folder'
  | 'content-root'
  | 'current-folder-subfolder'
  | 'content-root-folder';

export const ATTACHMENT_FALLBACK_FOLDER = 'attachments';

export function isAttachmentPlacementMode(value: string): value is AttachmentPlacementMode {
  return (
    value === 'same-folder' ||
    value === 'content-root' ||
    value === 'current-folder-subfolder' ||
    value === 'content-root-folder'
  );
}

export function attachmentModeTakesFolder(mode: AttachmentPlacementMode): boolean {
  return mode === 'current-folder-subfolder' || mode === 'content-root-folder';
}

export function attachmentModeFromPath(path: string): AttachmentPlacementMode {
  const normalized = normalizeAttachmentFolderPath(path);
  if (normalized === BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH) return 'same-folder';
  if (normalized === '/') return 'content-root';
  if (normalized.startsWith('./')) return 'current-folder-subfolder';
  return 'content-root-folder';
}

export function attachmentFolderTextFromPath(path: string): string {
  const normalized = normalizeAttachmentFolderPath(path);
  if (normalized === '/') return ATTACHMENT_FALLBACK_FOLDER;
  if (normalized.startsWith('./')) {
    return normalized.slice(2) || ATTACHMENT_FALLBACK_FOLDER;
  }
  return normalized;
}

function normalizeAttachmentFolderInput(value: string): string {
  return value
    .trim()
    .replace(/^(?:\.?\/)+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/g, '');
}

function attachmentPathFromMode(mode: AttachmentPlacementMode, folderText: string): string {
  const folder = normalizeAttachmentFolderInput(folderText) || ATTACHMENT_FALLBACK_FOLDER;
  if (mode === 'same-folder') return BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH;
  if (mode === 'content-root') return '/';
  if (mode === 'current-folder-subfolder') return `./${folder}`;
  return folder;
}

export function editedAttachmentPath(
  stored: string,
  mode: AttachmentPlacementMode,
  folderText: string,
): string {
  const unchanged =
    mode === attachmentModeFromPath(stored) &&
    (!attachmentModeTakesFolder(mode) || folderText === attachmentFolderTextFromPath(stored));
  return unchanged ? stored : attachmentPathFromMode(mode, folderText);
}

export function editedAttachmentFolderPathProblem(
  path: string,
): AttachmentFolderPathInputIssue | null {
  const folder = path.replace(/^\.?\//, '');
  if (folder !== folder.trim()) return { kind: 'surrounding-space' };
  return attachmentFolderPathInputIssue(canonicalAttachmentFolderPath(path));
}

function attachmentFolderProblemMessage(
  problem: AttachmentFolderPathInputIssue,
): MessageDescriptor {
  const filenameVariable = '{{filename}}';
  switch (problem.kind) {
    case 'outside-project':
      return msg`Path cannot contain ".."`;
    case 'empty':
    case 'missing-prefix': {
      const documentPrefix = './';
      const rootPrefix = '/';
      const parentFolder = '..';
      return msg`Folder path must start with ${documentPrefix} or ${rootPrefix} and cannot contain ${parentFolder}`;
    }
    case 'reserved-character': {
      const reserved = '< > : " \\ | ? *';
      return msg`Folder names cannot contain ${reserved}.`;
    }
    case 'reserved-folder': {
      const appFolder = OPENKNOWLEDGE_DIR;
      const gitFolder = '.git';
      const retiredFolder = RETIRED_CONFIG_DIR;
      return msg`Folder path cannot be inside ${appFolder}, ${gitFolder} or ${retiredFolder}.`;
    }
    case 'surrounding-space':
      return msg`Remove the spaces at the start or end of the path.`;
    case 'empty-folder-name':
      return msg`Use one slash between folder names.`;
    case 'trailing-slash':
      return msg`Remove the slash at the end of the path.`;
    case 'single-brace':
      return msg`A variable needs two braces on each side, such as ${filenameVariable}.`;
    case 'unknown-variable': {
      const unknownList = problem.variables.join(', ');
      const supportedVariables = ATTACHMENT_FOLDER_PATH_VARIABLES.map((name) => `{{${name}}}`).join(
        ', ',
      );
      return msg`Unknown variable ${unknownList}. Available variables: ${supportedVariables}.`;
    }
    case 'unclosed-braces': {
      const open = '{{';
      const close = '}}';
      return msg`Each ${open} needs a matching ${close}.`;
    }
    case 'repeated-variable':
      return msg`Use ${filenameVariable} at most once in each folder name.`;
  }
}

function attachmentProblemFragments<T>(
  message: MessageDescriptor,
  isolate: (fragment: string) => T,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(message.values ?? {}).map(([name, fragment]) => [
      name,
      isolate(String(fragment)),
    ]),
  );
}

export function attachmentFolderProblemText(problem: AttachmentFolderPathInputIssue): string {
  const message = attachmentFolderProblemMessage(problem);
  return i18n._({ ...message, values: attachmentProblemFragments(message, isolatePath) });
}
