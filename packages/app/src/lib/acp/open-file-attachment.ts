import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import type { ListedDocExt } from '@/components/document-editor-kind';
import {
  documentPathForNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { pageTitleOf } from '@/lib/listed-entry';

export type BrainFileAttachment = Extract<AttachmentPart, { kind: 'project-file' }>;

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function openFilePath(target: ResolvedNavigationTarget | null): string | null {
  if (target?.kind === undefined || target.kind === 'missing') return null;
  return documentPathForNavigationTarget(target);
}

export function openFileAttachment(
  target: ResolvedNavigationTarget | null,
  docExt: ListedDocExt | undefined,
): BrainFileAttachment | null {
  if (target?.kind === 'asset') {
    const path = target.assetPath.replace(/^\/+/, '');
    return { kind: 'project-file', path, name: lastSegment(path), open: true };
  }
  const documentPath = openFilePath(target);
  if (documentPath === null || docExt === undefined) return null;
  return { kind: 'project-file', path: documentPath, name: pageTitleOf(documentPath), open: true };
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
