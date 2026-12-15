import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import { documentEditorKind, type ListedDocExt } from '@/components/document-editor-kind';
import {
  docNameForNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { docNameToComposerRelativePath } from '@/lib/brain-paths';

export type BrainFileAttachment = Extract<AttachmentPart, { kind: 'project-file' }>;

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function openDocPath(docName: string, docExt: ListedDocExt): string {
  return documentEditorKind(docName, docExt) === 'markdown'
    ? docNameToComposerRelativePath(docName, typeof docExt === 'string' ? docExt : undefined)
    : docName;
}

export function openFileDocName(target: ResolvedNavigationTarget | null): string | null {
  if (target?.kind === undefined || target.kind === 'missing') return null;
  return docNameForNavigationTarget(target);
}

export function openFileAttachment(
  target: ResolvedNavigationTarget | null,
  docExt: ListedDocExt | undefined,
): BrainFileAttachment | null {
  if (target?.kind === 'asset') {
    const path = target.assetPath.replace(/^\/+/, '');
    return { kind: 'project-file', path, name: lastSegment(path), open: true };
  }
  const docName = openFileDocName(target);
  if (docName === null || docExt === undefined) return null;
  return {
    kind: 'project-file',
    path: openDocPath(docName, docExt),
    name: lastSegment(docName),
    open: true,
  };
}

export function isOpenPage(file: BrainFileAttachment): boolean {
  return fileRouteOfName(file.path) === 'page';
}

export function withOpenFile(
  parts: readonly AttachmentPart[],
  openFile: BrainFileAttachment | null,
): AttachmentPart[] {
  if (openFile === null) return [...parts];
  return [
    openFile,
    ...parts.filter((part) => !(part.kind === 'project-file' && part.path === openFile.path)),
  ];
}
