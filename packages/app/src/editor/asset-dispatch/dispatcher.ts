import { assetOpenRefusalRevealsInstead } from '@inkeep/openknowledge-core/desktop-bridge';
import { syncedFileAt } from '@/editor/listed-file-targets';
import { getPageListCache } from '@/editor/page-list-cache';
import { routeHref } from '@/lib/app-route';
import { attachmentHref, downloadsInsteadOfOpening, triggerDownload } from '@/lib/asset-download';
import { assetFileName } from '@/lib/asset-file-name';
import { brainCapabilities, hasLocalFs } from '@/lib/brain-capabilities';
import { openSyncedFileOrReveal, syncedFolderActive } from '@/lib/synced-folder';
import { type AssetViewerRegistry, assetViewerRegistry } from './registry.ts';
import type { AssetClickContext } from './types.ts';

interface DispatchAssetClickDeps {
  readonly registry?: AssetViewerRegistry;
  readonly desktopBridge?: typeof window.okDesktop;
  readonly openUrl?: (url: string) => void;
  readonly localFs?: boolean;
  readonly assetByteLength?: (brainRelPath: string) => number | undefined;
  readonly download?: (url: string, fileName: string, brainRelPath: string) => void;
  readonly syncedFolder?: boolean;
}

function defaultOpenAssetTab(url: string): void {
  globalThis.window?.open(url, '_blank', 'noopener,noreferrer');
}

function listedAssetByteLength(brainRelPath: string): number | undefined {
  return getPageListCache()?.assetSizes?.get(brainRelPath);
}

function downloadAttachment(url: string, fileName: string, brainRelPath: string): void {
  triggerDownload(attachmentHref(url), fileName, brainRelPath);
}

function opensInAppRoute(url: string): boolean {
  return url.startsWith('#');
}

function desktopBridgeOf(deps: DispatchAssetClickDeps): typeof window.okDesktop {
  return 'desktopBridge' in deps ? deps.desktopBridge : globalThis.window?.okDesktop;
}

function osHandoffBridge(deps: DispatchAssetClickDeps): typeof window.okDesktop {
  const desktopBridge = desktopBridgeOf(deps);
  // WARN: localFs gate mirrors resolveContextMenuRoute in editor/plugins/asset-context-menu.ts (right-click) and fileLinkOpener in editor/file-url-link-click.ts (file: links).
  const localFs =
    deps.localFs ?? (desktopBridge !== undefined && hasLocalFs({ okDesktop: desktopBridge }));
  return localFs ? desktopBridge : undefined;
}

function opensSyncedCopies(deps: DispatchAssetClickDeps): boolean {
  return deps.syncedFolder ?? syncedFolderActive();
}

function hostSavesDownloads(deps: DispatchAssetClickDeps): boolean {
  const desktopBridge = desktopBridgeOf(deps);
  return (
    desktopBridge !== undefined &&
    brainCapabilities({ okDesktop: desktopBridge }).hostSavesDownloads
  );
}

function delegationDownloads(
  ctx: Pick<AssetClickContext, 'url' | 'brainRelPath' | 'ext'>,
  deps: DispatchAssetClickDeps,
): boolean {
  if (opensInAppRoute(ctx.url)) return false;
  if (hostSavesDownloads(deps)) return true;
  const byteLength = (deps.assetByteLength ?? listedAssetByteLength)(ctx.brainRelPath);
  return downloadsInsteadOfOpening(ctx.ext, byteLength);
}

export function openAssetWithItsApp(
  brainRelPath: string,
  deps: Pick<DispatchAssetClickDeps, 'desktopBridge' | 'localFs'> = {},
): boolean {
  const desktopBridge = osHandoffBridge(deps);
  if (desktopBridge === undefined) return false;
  void desktopBridge.shell.openAsset(brainRelPath).then(
    (result) => {
      if (!result.ok) {
        console.warn('[asset-dispatch] openAsset refused:', result.reason, {
          brainRelPath,
        });
      }
    },
    (err: unknown) => {
      console.warn('[asset-dispatch] openAsset failed:', err, { brainRelPath });
    },
  );
  return true;
}

export function assetClickHandsOffToOs(deps: DispatchAssetClickDeps = {}): boolean {
  return osHandoffBridge(deps) !== undefined || opensSyncedCopies(deps);
}

export function delegatedAssetClickDownloads(
  ctx: Pick<AssetClickContext, 'url' | 'brainRelPath' | 'ext'>,
  deps: DispatchAssetClickDeps = {},
): boolean {
  return !assetClickHandsOffToOs(deps) && delegationDownloads(ctx, deps);
}

export async function dispatchAssetClick(
  ctx: AssetClickContext,
  deps: DispatchAssetClickDeps = {},
): Promise<void> {
  const registry = deps.registry ?? assetViewerRegistry;
  const openUrl = deps.openUrl ?? defaultOpenAssetTab;

  if (!ctx.forceOsDelegation) {
    const lookup = registry.lookup(ctx.ext);
    if (lookup.ok) {
      lookup.viewer.render(ctx);
      return;
    }
  }

  const desktopBridge = osHandoffBridge(deps);
  if (desktopBridge) {
    const result = await desktopBridge.shell.openAsset(ctx.brainRelPath);
    if (!result.ok) {
      if (assetOpenRefusalRevealsInstead(result.reason)) {
        const revealed = await desktopBridge.shell.revealAsset(ctx.brainRelPath);
        if (!revealed.ok) {
          console.warn('[asset-dispatch] revealAsset failed:', revealed.reason, {
            brainRelPath: ctx.brainRelPath,
            ext: ctx.ext,
          });
        }
        return;
      }
      console.warn('[asset-dispatch] openAsset refused:', result.reason, {
        brainRelPath: ctx.brainRelPath,
        ext: ctx.ext,
      });
    }
    return;
  }

  const downloadOrOpenUrl = () => {
    if (delegationDownloads(ctx, deps)) {
      (deps.download ?? downloadAttachment)(
        ctx.url,
        assetFileName(ctx.brainRelPath),
        ctx.brainRelPath,
      );
      return;
    }
    openUrl(opensInAppRoute(ctx.url) ? routeHref(ctx.url) : ctx.url);
  };
  if (!ctx.keepInApp && opensSyncedCopies(deps)) {
    await openSyncedFileOrReveal(syncedFileAt(ctx.brainRelPath), {
      whenNotSynced: downloadOrOpenUrl,
    });
    return;
  }
  downloadOrOpenUrl();
}
