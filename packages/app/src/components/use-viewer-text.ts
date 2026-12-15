import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { OUT_OF_SCOPE_FILE_MESSAGE } from '@/lib/asset-read-refusal-copy';
import { type AssetTextRefusal, loadAssetText } from '@/lib/asset-text-client';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { cloudUnavailableOfflineCopy } from '@/lib/cloud-connection-copy';
import { cloudLoadErrorMessage, isCloudNetworkError } from '@/lib/cloud-network-error';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import type { LiveDocumentFollower } from './live-viewer-reads';
import { followServerDocument } from './server-document-follower';
import { hostOpensFilesInOtherApps } from './viewer-open-file';

type TextViewerLoadResult =
  | { ok: true; text: string }
  | { ok: false; status?: number; message?: string; refusal?: AssetTextRefusal };

export type ViewerTextSource =
  | {
      assetPath: string;
      assetVersion?: string;
      liveDocName?: string;
      loadText?: never;
    }
  | {
      assetPath?: never;
      assetVersion?: never;
      liveDocName?: never;
      loadText: (signal: AbortSignal) => Promise<TextViewerLoadResult>;
    };

export type FetchState =
  | { status: 'loading' }
  | {
      status: 'error';
      message: string;
      httpStatus?: number;
      refusal?: AssetTextRefusal;
      retry?: () => void;
    }
  | { status: 'loaded'; content: string };

export function useViewerText(props: ViewerTextSource): FetchState {
  const { t } = useLingui();
  const { assetPath, assetVersion, liveDocName, loadText } = props;
  const messageForStatus = (
    status: number | undefined,
    refusal: AssetTextRefusal | undefined,
  ): string => {
    if (refusal === 'too_large' || status === 413) {
      const limit = formatLocalizedFileSize(ASSET_TEXT_MAX_BYTES);
      return assetPath !== undefined && hostOpensFilesInOtherApps()
        ? t`This file is too large to open in the built-in text editor (${limit} limit). Use Open file below to open it in another app.`
        : t`This file is too large to open in the built-in text editor (${limit} limit).`;
    }
    if (refusal === 'not_text' || status === 415) {
      return t`This file holds binary data or text in an encoding other than UTF-8, so it can't be shown as text.`;
    }
    if (status === 404) {
      return t`This file could not be found.`;
    }
    if (status === 400) {
      return t`This file can't be opened in the text editor.`;
    }
    if (refusal === 'out_of_scope') {
      return t(OUT_OF_SCOPE_FILE_MESSAGE);
    }
    if (refusal === 'link_expired') {
      return t`The link to this file expired before it finished loading.`;
    }
    if (typeof status === 'number') {
      return t`Something went wrong opening this file (HTTP ${status}).`;
    }
    return t`Failed to load file`;
  };
  const loadFnRef = useRef(loadText);
  const messageForStatusRef = useRef(messageForStatus);
  useEffect(() => {
    loadFnRef.current = loadText;
    messageForStatusRef.current = messageForStatus;
  });
  const [state, setState] = useState<FetchState>({ status: 'loading' });
  const [readGeneration, setReadGeneration] = useState(0);
  const retry = () => setReadGeneration((generation) => generation + 1);
  useCloudOfflineRetry(state.status === 'error' ? state.message : null, retry);
  const followerRef = useRef<LiveDocumentFollower | null>(null);
  useEffect(() => {
    if (liveDocName === undefined) return;
    const follower = followServerDocument(liveDocName, () =>
      setReadGeneration((generation) => generation + 1),
    );
    followerRef.current = follower;
    return () => {
      followerRef.current = null;
      follower.dispose();
    };
  }, [liveDocName]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: assetVersion and readGeneration restart the load after the file changes or a connectivity retry.
  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    const follower = followerRef.current;
    follower?.readStarted();
    setState((previous) =>
      liveDocName !== undefined && previous.status === 'loaded' ? previous : { status: 'loading' },
    );

    const customLoad = loadFnRef.current;
    const loadFn: (signal: AbortSignal) => Promise<TextViewerLoadResult> =
      customLoad ??
      ((signal: AbortSignal) => loadAssetText(assetPath ?? '', signal, { version: assetVersion }));
    const failureMessage = (err: unknown): string => {
      const fallback = t`Failed to load file`;
      if (customLoad === undefined) return cloudLoadErrorMessage(err, fallback);
      return isCloudNetworkError(err) ? cloudUnavailableOfflineCopy() : fallback;
    };
    loadFn(ctrl.signal)
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setState({ status: 'loaded', content: result.text });
          return;
        }
        setState({
          status: 'error',
          message: result.message ?? messageForStatusRef.current(result.status, result.refusal),
          httpStatus: result.status,
          ...(result.refusal === undefined ? {} : { refusal: result.refusal }),
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setState({
          status: 'error',
          message: failureMessage(err),
        });
      })
      .finally(() => {
        if (!cancelled) follower?.readSettled();
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [assetPath, assetVersion, liveDocName, t, readGeneration]);
  if (state.status !== 'error' || !retriesHelp(state)) return state;
  return { ...state, retry };
}

function retriesHelp(state: Extract<FetchState, { status: 'error' }>): boolean {
  if (
    state.refusal === 'too_large' ||
    state.refusal === 'not_text' ||
    state.refusal === 'out_of_scope'
  )
    return false;
  return !(
    state.httpStatus === 400 ||
    state.httpStatus === 404 ||
    state.httpStatus === 413 ||
    state.httpStatus === 415
  );
}
