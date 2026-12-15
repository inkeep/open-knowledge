import { isShownBrainAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { AssetLinkSource } from '@/lib/asset-link';
import { getControlPlane } from '@/lib/brain-capabilities';
import {
  classifyLinkedMediaSignal,
  classifyMediaSignal,
  isTimeBuffered,
  MEDIA_RECOVERY_SIGNALS,
} from '@/lib/media-recovery';
import { msUntil } from '@/lib/time';

type MediaRecoveryStatus = 'active' | 'gave-up';

interface ResumePoint {
  readonly time: number;
  readonly paused: boolean;
}

function resumeOnceLoaded(
  element: HTMLMediaElement,
  at: ResumePoint,
  listeners: AbortSignal,
): void {
  element.addEventListener(
    'loadedmetadata',
    () => {
      element.currentTime = at.time;
      if (at.paused) element.pause();
      else void element.play().catch(() => undefined);
    },
    { once: true, signal: listeners },
  );
}

function reloadInPlace(element: HTMLMediaElement, listeners: AbortSignal): void {
  resumeOnceLoaded(element, { time: element.currentTime, paused: element.paused }, listeners);
  element.load();
}

function tearDown(element: HTMLMediaElement): void {
  element.removeAttribute('src');
  for (const source of element.querySelectorAll('source')) source.remove();
  element.load();
}

function isCloudAssetSource(src: string): boolean {
  return getControlPlane().kind === 'cloud' && isShownBrainAssetHref(src);
}

export function useMediaRecovery<E extends HTMLMediaElement>(
  src: string | undefined,
  controls = true,
  link: AssetLinkSource | null = null,
) {
  const mediaRef = useRef<E>(null);
  const focusAfterRetry = useRef<symbol | null>(null);
  const resumeAfterReadAgain = useRef<ResumePoint | null>(null);
  const [retried, setRetried] = useState(false);
  const [gaveUpOn, setGaveUpOn] = useState<string | undefined>(undefined);
  const status: MediaRecoveryStatus = src !== undefined && gaveUpOn === src ? 'gave-up' : 'active';
  const linked = link !== null;
  const linkAttempt = link?.attempt;
  const linkLoaded = useEffectEvent((loadedSrc: string) => link?.loaded(loadedSrc));
  const linkLoadFailed = useEffectEvent((failedSrc: string) => link?.loadFailed(failedSrc));
  const linkExpired = useEffectEvent(() => {
    const left = msUntil(link?.expiresAt, Date.now());
    return left !== null && left <= 0;
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: linkAttempt re-attaches the listeners to the element a read-again remounts.
  useEffect(() => {
    const element = mediaRef.current;
    if (element === null || src === undefined || status === 'gave-up') return;
    if (focusAfterRetry.current) {
      focusAfterRetry.current = null;
      element.focus();
    }
    const listeners = new AbortController();
    if (linked) {
      const resume = resumeAfterReadAgain.current;
      resumeAfterReadAgain.current = null;
      if (resume !== null) resumeOnceLoaded(element, resume, listeners.signal);
      element.addEventListener('loadeddata', () => linkLoaded(element.src), {
        signal: listeners.signal,
      });
      for (const signal of MEDIA_RECOVERY_SIGNALS) {
        element.addEventListener(
          signal,
          () => {
            const verdict = classifyLinkedMediaSignal({
              signal,
              seeking: element.seeking,
              readyState: element.readyState,
              currentTimeBuffered: isTimeBuffered(element.buffered, element.currentTime),
              linkExpired: linkExpired(),
            });
            if (verdict === 'ignore') return;
            resumeAfterReadAgain.current = { time: element.currentTime, paused: element.paused };
            linkLoadFailed(element.src);
          },
          { signal: listeners.signal },
        );
      }
      return () => listeners.abort();
    }
    if (!isCloudAssetSource(src)) return;
    let loadedAt = Date.now();
    element.addEventListener(
      'loadstart',
      () => {
        loadedAt = Date.now();
      },
      { signal: listeners.signal },
    );
    for (const signal of MEDIA_RECOVERY_SIGNALS) {
      element.addEventListener(
        signal,
        () => {
          const verdict = classifyMediaSignal({
            signal,
            sourceAgeMs: Date.now() - loadedAt,
            seeking: element.seeking,
            readyState: element.readyState,
            currentTimeBuffered: isTimeBuffered(element.buffered, element.currentTime),
          });
          if (verdict === 'reload') reloadInPlace(element, listeners.signal);
          if (verdict === 'give-up') {
            tearDown(element);
            setGaveUpOn(src);
          }
        },
        { signal: listeners.signal },
      );
    }
    return () => listeners.abort();
  }, [src, status, linked, linkAttempt]);

  return {
    mediaRef,
    status,
    tabIndex: retried && !controls ? -1 : undefined,
    retry: () => {
      const intent = Symbol();
      focusAfterRetry.current = intent;
      setRetried(true);
      setGaveUpOn(undefined);
      return () => {
        if (focusAfterRetry.current === intent) focusAfterRetry.current = null;
      };
    },
  };
}
