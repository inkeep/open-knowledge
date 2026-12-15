import type { OkOpenExternalOptions } from '@inkeep/openknowledge-core/desktop-bridge';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';

export type OpenExternal = (url: string, options?: OkOpenExternalOptions) => Promise<void>;

interface ClickGesture {
  readonly button?: number;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
}

interface ExternalLinkClick extends ClickGesture {
  preventDefault(): void;
}

export function asksForNewWindow({ button, metaKey, ctrlKey, shiftKey }: ClickGesture): boolean {
  return button === 1 || metaKey === true || ctrlKey === true || shiftKey === true;
}

export function openInDesktop(
  openExternal: OpenExternal,
  url: string,
  newWindow: boolean,
): Promise<void> {
  return newWindow ? openExternal(url, { newWindow }) : openExternal(url);
}

export function handToDesktop(
  openExternal: OpenExternal,
  url: string,
  newWindow: boolean,
): Promise<boolean> {
  return openInDesktop(openExternal, url, newWindow).then(
    () => true,
    (err: unknown) => {
      console.warn(
        `[external-link] openExternal failed (${err instanceof Error ? err.name : typeof err})`,
      );
      return false;
    },
  );
}

export function dispatchExternalLinkClick(
  e: ExternalLinkClick,
  url: string,
  newWindow = asksForNewWindow(e),
): Promise<boolean> | undefined {
  const openExternal = window.okDesktop?.shell?.openExternal;
  if (!openExternal) return;
  e.preventDefault();
  return handToDesktop(openExternal, url, newWindow);
}

interface OpenExternalUrlDeps {
  readonly okDesktop?: { shell?: { openExternal?: OpenExternal } };
  readonly openWindow?: (url: string, target: string, features: string) => unknown;
  readonly newWindow?: boolean;
}

export function openExternalUrl(url: string, deps: OpenExternalUrlDeps = {}): void {
  if (!isSafeNavigationUrl(url)) {
    console.warn('[external-link] blocked non-safe scheme', url);
    return;
  }
  const globalBridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const okDesktop = 'okDesktop' in deps ? deps.okDesktop : globalBridge;
  const openExternal = okDesktop?.shell?.openExternal;
  if (openExternal) {
    handToDesktop(openExternal, url, deps.newWindow === true);
    return;
  }
  const globalOpen = typeof window !== 'undefined' ? window.open.bind(window) : undefined;
  const openWindow = deps.openWindow ?? globalOpen;
  openWindow?.(url, '_blank', 'noopener,noreferrer');
}
