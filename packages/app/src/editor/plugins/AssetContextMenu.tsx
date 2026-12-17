import type { CloudSyncedFile } from '@inkeep/openknowledge-core/desktop-bridge';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { extractAssetPathExtension } from '@inkeep/openknowledge-core/utils/link-targets';
import { Trans, useLingui } from '@lingui/react/macro';
import { AppWindow, Copy, ExternalLink, FolderOpen, Link, PanelLeft } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { requestFilesSectionReveal } from '@/components/files-section-reveal-store';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/base-dropdown-menu';
import { copyLinkWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import { hashFromAssetPath, navigateToHash } from '@/lib/doc-hash';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { isNoteWindow } from '@/lib/note-window-mode';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { useSingleFileMode } from '@/lib/single-file-mode';
import {
  openSyncedFileOrReveal,
  revealSyncedItem,
  useSyncedFolderActive,
} from '@/lib/synced-folder';
import { openAssetLinkInNewTab } from '../internal-link-helpers';
import { syncedFileAt } from '../listed-file-targets';
import type { ContextMenuTarget } from './asset-context-menu';

export interface AssetContextMenuRequest {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly target: ContextMenuTarget;
  readonly restoreFocus: () => void;
}

export interface AssetContextMenuProps {
  readonly request: AssetContextMenuRequest | null;
  readonly onClose: (id: number) => void;
}

function syncedFileOf(target: ContextMenuTarget): CloudSyncedFile | null {
  if (target.kind !== 'wiki-link') return syncedFileAt(target.relPath);
  return target.documentPath === null
    ? null
    : { kind: 'document', documentPath: target.documentPath };
}

export function AssetContextMenu({ request, onClose }: AssetContextMenuProps) {
  const { t } = useLingui();
  const singleFile = useSingleFileMode();
  const opensInNewTab = useLocalSingleFileHost() !== 'browser';
  const brainWideLinks = useFileAccess() === null;
  const syncedFolderActive = useSyncedFolderActive();
  const restoreFocusOnClose = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const syncedFile = request !== null && syncedFolderActive ? syncedFileOf(request.target) : null;
  const offersSyncedEntries = syncedFile !== null;
  const offeredSyncedEntries = useRef(offersSyncedEntries);

  useEffect(() => {
    const dropped = offeredSyncedEntries.current && !offersSyncedEntries;
    offeredSyncedEntries.current = offersSyncedEntries;
    if (!dropped || document.activeElement !== document.body) return;
    const popup = contentRef.current;
    (popup?.querySelector<HTMLElement>('[role="menuitem"]') ?? popup)?.focus();
  }, [offersSyncedEntries]);

  if (request === null) return null;

  const { id, target, restoreFocus } = request;
  const servedUrl = new URL(assetHref(target.relPath), window.location.href).href;
  const fileSidebar = !singleFile && !isNoteWindow();
  const assetItems = target.kind !== 'wiki-link';

  function revealSyncedCopy(file: CloudSyncedFile) {
    restoreFocusOnClose.current = true;
    void revealSyncedItem(file);
  }

  function openSyncedCopy(file: CloudSyncedFile) {
    restoreFocusOnClose.current = true;
    void openSyncedFileOrReveal(file);
  }

  function openInNewTab() {
    restoreFocusOnClose.current = false;
    openAssetLinkInNewTab({
      url: servedUrl,
      brainRelPath: target.relPath,
      ext: extractAssetPathExtension(target.relPath) ?? '',
      title: target.title,
    });
  }

  function copyLink() {
    restoreFocusOnClose.current = true;
    copyLinkWithToast(servedUrl);
  }

  function copyRelativePath() {
    restoreFocusOnClose.current = true;
    copyRelativePathWithToast(target.relPath);
  }

  function showInSidebar() {
    restoreFocusOnClose.current = false;
    requestFilesSectionReveal();
    navigateToHash(hashFromAssetPath(target.relPath));
  }

  function finalFocus() {
    if (restoreFocusOnClose.current) restoreFocus();
    return false;
  }

  return (
    <DropdownMenu
      key={id}
      open
      modal={false}
      onOpenChange={(open, details) => {
        if (open) return;
        if (details.reason === 'escape-key') restoreFocusOnClose.current = true;
        if (details.reason === 'outside-press' || details.reason === 'focus-out') {
          restoreFocusOnClose.current = false;
        }
        onClose(id);
      }}
    >
      <span
        ref={anchorRef}
        aria-hidden
        className="pointer-events-none fixed size-0"
        style={{ left: request.x, top: request.y }}
      />
      <DropdownMenuContent
        ref={contentRef}
        anchor={anchorRef}
        align="start"
        sideOffset={0}
        className="w-auto max-h-80"
        aria-label={target.title}
        finalFocus={finalFocus}
      >
        {assetItems ? (
          <>
            {brainWideLinks ? (
              <>
                {opensInNewTab ? (
                  <DropdownMenuItem onClick={openInNewTab}>
                    <ExternalLink aria-hidden />
                    <Trans>Open in new tab</Trans>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onClick={copyLink}>
                  <Link aria-hidden />
                  <Trans>Copy link</Trans>
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuItem onClick={copyRelativePath}>
              <Copy aria-hidden />
              <Trans>Copy relative path</Trans>
            </DropdownMenuItem>
            {fileSidebar ? (
              <DropdownMenuItem onClick={showInSidebar}>
                <PanelLeft aria-hidden />
                <Trans>Show in sidebar</Trans>
              </DropdownMenuItem>
            ) : null}
          </>
        ) : null}
        {syncedFile !== null ? (
          <>
            {assetItems ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem onClick={() => revealSyncedCopy(syncedFile)}>
              <FolderOpen aria-hidden />
              {revealInFileManagerLabel(window.okDesktop?.platform, t)}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => openSyncedCopy(syncedFile)}>
              <AppWindow aria-hidden />
              <Trans>Open in default app</Trans>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
