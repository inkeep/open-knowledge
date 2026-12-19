import { parseCloudPageLink } from '@inkeep/openknowledge-core/cloud-desktop-link';
import type {
  OkAssetOpenOptions,
  OkAssetOpenResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainFileAtAddress } from '@inkeep/openknowledge-core/utils/brain-file-address';
import { getShownBrain } from '@/lib/brain-scope';
import {
  asksForNewWindow,
  handToDesktop,
  isAllowedExternalLink,
  type OpenExternal,
} from '@/lib/external-link';

const ADDRESSES_THE_PAGE_KEEPS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'blob:',
  'data:',
  'about:',
  'javascript:',
]);

interface HandOffShell {
  readonly openExternal?: OpenExternal;
  readonly openAsset?: OpenAsset;
}

type OpenAsset = (relPath: string, options?: OkAssetOpenOptions) => Promise<OkAssetOpenResult>;

export interface OwnLinkHandOffDeps {
  readonly shell: () => HandOffShell | undefined;
  readonly localServerOrigin: () => string | null;
  readonly ownProtocol: () => string;
  readonly fileNotOpened: () => void;
}

function pageKeeps(href: string, ownProtocol: string): boolean {
  const protocol = URL.parse(href)?.protocol;
  if (protocol === undefined || protocol === ownProtocol) return true;
  return ADDRESSES_THE_PAGE_KEEPS.has(protocol) && parseCloudPageLink(href) === null;
}

function activatedLink(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented) return null;
  const opens = event.type === 'click' ? event.button === 0 : event.button === 1;
  if (!opens || !(event.target instanceof Element)) return null;
  const anchor = event.target.closest('a[href]');
  return anchor instanceof HTMLAnchorElement && !anchor.hasAttribute('download') ? anchor : null;
}

function openBrainFile(
  openAsset: OpenAsset,
  file: { readonly relPath: string; readonly server: string },
  fileNotOpened: () => void,
): void {
  void openAsset(file.relPath, { revealIfRefused: true, server: file.server }).then(
    (result) => {
      if (result.ok || result.reveal === 'dispatched') return;
      console.warn(`[own-link] openAsset refused: ${result.reason}`);
      fileNotOpened();
    },
    (err: unknown) => {
      console.warn(`[own-link] openAsset failed (${err instanceof Error ? err.name : typeof err})`);
      fileNotOpened();
    },
  );
}

export function installOwnLinkHandOff(page: Document, deps: OwnLinkHandOffDeps): () => void {
  const handOff = (event: MouseEvent): void => {
    const anchor = activatedLink(event);
    if (anchor === null) return;
    const shell = deps.shell();
    const server = deps.localServerOrigin();
    const relPath = brainFileAtAddress(server, anchor.href);
    if (relPath !== null && server !== null) {
      const openAsset = shell?.openAsset;
      if (openAsset === undefined) return;
      event.preventDefault();
      openBrainFile(openAsset, { relPath, server }, deps.fileNotOpened);
      return;
    }
    if (pageKeeps(anchor.href, deps.ownProtocol())) return;
    const openExternal = shell?.openExternal;
    if (openExternal === undefined) return;
    event.preventDefault();
    if (!isAllowedExternalLink(anchor.href)) return;
    handToDesktop(openExternal, anchor.href, asksForNewWindow(event));
  };
  page.addEventListener('click', handOff);
  page.addEventListener('auxclick', handOff);
  return () => {
    page.removeEventListener('click', handOff);
    page.removeEventListener('auxclick', handOff);
  };
}

function shownLocalServerOrigin(): string | null {
  const shown = getShownBrain();
  if (shown?.kind !== 'local' && shown?.kind !== 'lone-file') return null;
  return URL.parse(shown.server)?.origin ?? null;
}

export function isShownBrainFileAddress(url: string): boolean {
  return brainFileAtAddress(shownLocalServerOrigin(), url) !== null;
}

export function openShownBrainFile(url: string, fileNotOpened: () => void): boolean {
  const server = shownLocalServerOrigin();
  const relPath = brainFileAtAddress(server, url);
  const openAsset = window.okDesktop?.shell?.openAsset;
  if (relPath === null || server === null || openAsset === undefined) return false;
  openBrainFile(openAsset, { relPath, server }, fileNotOpened);
  return true;
}

export function installOwnLinkHandOffInThisPage(fileNotOpened: () => void): () => void {
  return installOwnLinkHandOff(document, {
    shell: () => window.okDesktop?.shell,
    localServerOrigin: shownLocalServerOrigin,
    ownProtocol: () => window.location.protocol,
    fileNotOpened,
  });
}
