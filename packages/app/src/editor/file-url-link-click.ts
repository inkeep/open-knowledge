import type { LoneFileLinkOutcome } from '@inkeep/openknowledge-core/shell-bridge';
import type { Editor } from '@tiptap/core';
import { hasLocalFs } from '@/lib/brain-capabilities';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { showFileLinkOpening } from './single-file-link-click';

type OpenFileLink = (url: string) => Promise<LoneFileLinkOutcome>;

export function isFileUrlHref(href: string): boolean {
  return fileUrlOf(href) !== null;
}

function fileUrlOf(href: string): URL | null {
  const text = href.trim();
  if (readLocalSingleFileHost() === 'desktop' && !/^file:/i.test(text)) return null;
  const url = URL.parse(text);
  return url?.protocol === 'file:' ? url : null;
}

function fileLinkOpener(): OpenFileLink | null {
  const okDesktop = window.okDesktop;
  if (okDesktop === undefined || !hasLocalFs({ okDesktop })) return null;
  return okDesktop.shell.openFileLink;
}

export function editorOpensFileUrlLinks(editor: Editor): boolean {
  const link = editor.extensionManager.extensions.find((extension) => extension.name === 'link');
  return link?.options.opensFileUrlLinks !== false;
}

export function opensFileUrlLink(href: string): boolean {
  return fileUrlOf(href) !== null && fileLinkOpener() !== null;
}

function fileNameOf(url: URL): string {
  const leaf = url.pathname.split('/').findLast((segment) => segment !== '') ?? url.href;
  try {
    return decodeURIComponent(leaf);
  } catch {
    return leaf;
  }
}

async function openFileUrl(openFileLink: OpenFileLink, url: URL): Promise<void> {
  await showFileLinkOpening(fileNameOf(url), () =>
    openFileLink(url.href).catch((): LoneFileLinkOutcome => 'failed'),
  );
}

export function claimFileUrlLinkClick(
  href: string,
  gesture: { readonly repeat: boolean },
): boolean | null {
  const url = fileUrlOf(href);
  if (url === null) return null;
  const openFileLink = fileLinkOpener();
  if (openFileLink === null) return false;
  if (!gesture.repeat) void openFileUrl(openFileLink, url);
  return true;
}
