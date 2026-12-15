// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { mediaKindForSidebarAssetExtension } from '@inkeep/openknowledge-core/constants/upload';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { File, Film, FolderOpen, ImageIcon, Volume2 } from 'lucide-react';
import { getFileExtension } from '@/components/file-tree-rename-validation';
import excalidrawFileIconSource from '@/components/icons/excalidraw-file.svg?raw';
import ExcalidrawFileIcon from '@/components/icons/excalidraw-file.svg?react';
import markdownFileIconSource from '@/components/icons/markdown-file.svg?raw';
import MarkdownFileIcon from '@/components/icons/markdown-file.svg?react';
import { lucideIconToSvgString } from '@/editor/registry/lucide-svg';
import { cn } from '@/lib/utils.ts';

function svgFileParts(source: string): { viewBox: string; body: string } {
  const match = /^\s*<svg\b[^>]*\bviewBox="([^"]+)"[^>]*>([\s\S]*)<\/svg>\s*$/.exec(source);
  const viewBox = match?.[1];
  const body = match?.[2];
  if (viewBox === undefined || body === undefined) {
    throw new Error('An icon file must hold one <svg> root with a viewBox.');
  }
  return { viewBox, body: body.trim() };
}

const markdownFileIcon = svgFileParts(markdownFileIconSource);
const excalidrawFileIcon = svgFileParts(excalidrawFileIconSource);

export const MARKDOWN_FILE_ICON_VIEWBOX = markdownFileIcon.viewBox;
export const MARKDOWN_FILE_ICON_BODY = markdownFileIcon.body;
export const EXCALIDRAW_FILE_ICON_VIEWBOX = excalidrawFileIcon.viewBox;
export const EXCALIDRAW_FILE_ICON_BODY = excalidrawFileIcon.body;

function isMarkdownExt(ext: string): boolean {
  return ext === 'md' || ext === 'mdx';
}

function iconSvgForExt(ext: string): string {
  switch (mediaKindForSidebarAssetExtension(ext)) {
    case 'image':
      return lucideIconToSvgString(ImageIcon);
    case 'video':
      return lucideIconToSvgString(Film);
    case 'audio':
      return lucideIconToSvgString(Volume2);
    case 'excalidraw':
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${EXCALIDRAW_FILE_ICON_VIEWBOX}" fill="currentColor" aria-hidden="true">${EXCALIDRAW_FILE_ICON_BODY}</svg>`;
    default:
      return lucideIconToSvgString(File);
  }
}

function fileEntryIconFieldsForPath(path: string): {
  kind: 'file' | 'folder';
  path: string;
  bodyIndexed?: boolean;
} {
  if (!getFileExtension(path)) return { kind: 'folder', path };
  if (isMarkdownExt(extensionOf(path))) return { kind: 'file', path };
  return { kind: 'file', path, bodyIndexed: false };
}

export function FileEntryPathIcon({
  path,
  className,
  showExtensionBadge,
}: {
  path: string;
  className?: string;
  showExtensionBadge?: boolean;
}) {
  return (
    <FileEntryIcon
      {...fileEntryIconFieldsForPath(path)}
      className={className}
      showExtensionBadge={showExtensionBadge}
    />
  );
}

export function fileEntryPathIconToSvgString(path: string): string {
  const { kind, bodyIndexed } = fileEntryIconFieldsForPath(path);
  if (kind === 'folder') return lucideIconToSvgString(FolderOpen);

  const ext = bodyIndexed === false ? extensionOf(path) : extensionOf(path) || 'md';
  if (isMarkdownExt(ext)) {
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="0.75rem" height="0.75rem"' +
      ` viewBox="${MARKDOWN_FILE_ICON_VIEWBOX}" fill="currentColor" aria-hidden="true">` +
      `${MARKDOWN_FILE_ICON_BODY}</svg>`
    );
  }
  return iconSvgForExt(ext);
}

const MAX_EXTENSION_BADGE_LENGTH = 4;

export function FileEntryIcon({
  kind,
  path,
  docExt,
  bodyIndexed,
  className,
  showExtensionBadge = true,
}: {
  kind: 'file' | 'folder';
  path: string;
  docExt?: string;
  bodyIndexed?: boolean;
  className?: string;
  showExtensionBadge?: boolean;
}) {
  if (kind === 'folder') {
    return (
      <FolderOpen
        aria-hidden="true"
        className={cn('shrink-0', className)}
        data-file-entry-icon="folder"
      />
    );
  }

  const ext =
    bodyIndexed === false
      ? extensionOf(path)
      : (docExt?.replace(/^\./, '').toLowerCase() ?? (extensionOf(path) || 'md'));
  const mediaKind = mediaKindForSidebarAssetExtension(ext);
  const badge = showExtensionBadge && ext && ext !== 'md' ? ext.toUpperCase() : null;
  const iconClassName = cn(className, mediaKind === 'image' && 'text-chart-5');

  return (
    <span className="relative inline-flex shrink-0" data-file-entry-icon={ext ? `.${ext}` : 'file'}>
      {isMarkdownExt(ext) ? (
        <MarkdownFileIcon className={iconClassName} data-testid="file-entry-icon-markdown" />
      ) : mediaKind === 'image' ? (
        <ImageIcon
          aria-hidden="true"
          className={iconClassName}
          data-testid="file-entry-icon-image"
        />
      ) : mediaKind === 'video' ? (
        <Film aria-hidden="true" className={iconClassName} data-testid="file-entry-icon-video" />
      ) : mediaKind === 'audio' ? (
        <Volume2 aria-hidden="true" className={iconClassName} data-testid="file-entry-icon-audio" />
      ) : mediaKind === 'excalidraw' ? (
        <ExcalidrawFileIcon className={iconClassName} data-testid="file-entry-icon-excalidraw" />
      ) : (
        <File aria-hidden="true" className={iconClassName} data-testid="file-entry-icon-file" />
      )}
      {badge && badge.length <= MAX_EXTENSION_BADGE_LENGTH ? (
        <span
          aria-hidden="true"
          className="-right-1 -bottom-1 absolute rounded-sm bg-background px-0.5 font-medium text-[0.5rem] text-muted-foreground leading-none"
          data-testid="file-entry-extension-badge"
        >
          {badge}
        </span>
      ) : null}
    </span>
  );
}
