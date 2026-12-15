import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { msg } from '@lingui/core/macro';
import type { ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { OUT_OF_SCOPE_FILE_MESSAGE } from '@/lib/asset-read-refusal-copy';
import { type AssetTextRefusal, loadAssetText } from '@/lib/asset-text-client';
import { hasLocalFs } from '@/lib/brain-capabilities';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';

export interface ViewerOpenFileTarget {
  readonly brainRelPath: string;
  readonly ext: string;
  readonly title: string;
  readonly url: string;
  readonly openUrl?: () => void;
}

interface ResolveViewerOpenFileArgs {
  readonly assetPath: string | undefined;
  readonly fileName: string;
  readonly extension: string;
  readonly httpStatus: number | undefined;
  readonly refusal?: AssetTextRefusal;
}

export interface TextTabDeps {
  readonly openTab: () => Window | null;
  readonly loadText: typeof loadAssetText;
  readonly createObjectUrl: (blob: Blob) => string;
  readonly revokeObjectUrl: (url: string) => void;
  readonly scheduleRevoke: (revoke: () => void) => void;
  readonly notifyFailure: (message: ReactNode) => void;
}

const TEXT_TAB_LOAD_TIMEOUT_MS = 30_000;
const TEXT_TAB_REVOKE_DELAY_MS = 60_000;

const defaultTextTabDeps: TextTabDeps = {
  openTab: () => globalThis.window?.open('about:blank', '_blank') ?? null,
  loadText: loadAssetText,
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
  scheduleRevoke: (revoke) => {
    setTimeout(revoke, TEXT_TAB_REVOKE_DELAY_MS);
  },
  notifyFailure: (message) => {
    toast.show({ title: message, tone: 'error' });
  },
};

function fileNameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function refusedReadMessage(
  fileName: ReactNode,
  result: { status?: number; refusal?: AssetTextRefusal },
) {
  if (result.refusal === 'too_large') {
    return renderLocalizedMessage(
      msg({ message: '{fileName} is too large to open as text in a new tab.' }),
      { fileName: fileName },
    );
  }
  if (result.refusal === 'not_text') {
    return renderLocalizedMessage(
      msg({
        message:
          "{fileName} holds binary data or text in an encoding other than UTF-8, so it can't open as text in a new tab.",
      }),
      { fileName: fileName },
    );
  }
  if (result.refusal === 'out_of_scope') {
    return renderLocalizedMessage(OUT_OF_SCOPE_FILE_MESSAGE);
  }
  if (result.status === 404)
    return renderLocalizedMessage(msg({ message: '{fileName} could not be found.' }), {
      fileName: fileName,
    });
  return renderLocalizedMessage(
    msg({ message: "Couldn't open {fileName}. Try again in a moment." }),
    { fileName: fileName },
  );
}

export async function openTextInNewTab(
  path: string,
  deps: TextTabDeps = defaultTextTabDeps,
): Promise<void> {
  const fileName = renderEntityName(fileNameOf(path));
  const tab = deps.openTab();
  if (tab === null) {
    deps.notifyFailure(
      renderLocalizedMessage(
        msg({
          message:
            'Your browser blocked the new tab for {fileName}. Allow pop-ups for this site, then try again.',
        }),
        { fileName: fileName },
      ),
    );
    return;
  }
  tab.opener = null;
  try {
    const result = await deps.loadText(path, AbortSignal.timeout(TEXT_TAB_LOAD_TIMEOUT_MS));
    if (!result.ok) {
      console.warn('[viewer-open-file] text read refused:', result.status, { path });
      tab.close();
      deps.notifyFailure(refusedReadMessage(fileName, result));
      return;
    }
    const url = deps.createObjectUrl(new Blob([result.text], { type: 'text/plain;charset=utf-8' }));
    tab.location.href = url;
    deps.scheduleRevoke(() => deps.revokeObjectUrl(url));
  } catch (error) {
    console.warn('[viewer-open-file] text read failed:', error, { path });
    tab.close();
    deps.notifyFailure(
      renderLocalizedMessage(
        msg({
          message:
            "Couldn't open {fileName}. Check your connection to OpenKnowledge and try again.",
        }),
        { fileName: fileName },
      ),
    );
  }
}

export function hostOpensFilesInOtherApps(): boolean {
  const bridge = globalThis.window?.okDesktop;
  return bridge !== undefined && hasLocalFs({ okDesktop: bridge });
}

export function resolveViewerOpenFile({
  assetPath,
  fileName,
  extension,
  httpStatus,
  refusal,
}: ResolveViewerOpenFileArgs): ViewerOpenFileTarget | undefined {
  if (!assetPath) return undefined;
  if (httpStatus === 404 || refusal === 'out_of_scope') return undefined;
  const ext = extension.toLowerCase();
  const target = { brainRelPath: assetPath, ext, title: fileName, url: assetHref(assetPath) };
  if (ASSET_EXTENSIONS.has(ext)) return target;
  if (refusal === 'too_large' && !hostOpensFilesInOtherApps()) return undefined;
  return { ...target, openUrl: () => void openTextInNewTab(assetPath) };
}
