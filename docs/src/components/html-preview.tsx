'use client';

import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';
import { PREVIEW_HEIGHT_MESSAGE, PREVIEW_THEME_MESSAGE } from '@/lib/html-preview-protocol';
import {
  DEFAULT_PREVIEW_RESERVE_PX,
  MAX_PREVIEW_HEIGHT_PX,
  recallPreviewHeight,
  rememberPreviewHeight,
  restorePreviewHeights,
} from './preview-height-memory';

export function isPreviewHeightMessage(
  event: Pick<MessageEvent<unknown>, 'data' | 'origin' | 'source'>,
  frame: Window | null | undefined,
): event is MessageEvent<{ type: typeof PREVIEW_HEIGHT_MESSAGE; height?: unknown }> {
  return (
    frame != null &&
    event.origin === 'null' &&
    event.source === frame &&
    typeof event.data === 'object' &&
    event.data !== null &&
    'type' in event.data &&
    event.data.type === PREVIEW_HEIGHT_MESSAGE
  );
}

export function HtmlPreview({ id }: { id: string }) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid HTML preview id');
  return <PreviewFrame key={id} id={id} />;
}

function PreviewFrame({ id }: { id: string }) {
  const { resolvedTheme } = useTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(() => recallPreviewHeight(id) ?? DEFAULT_PREVIEW_RESERVE_PX);
  const [frameLoaded, setFrameLoaded] = useState(false);

  useEffect(() => {
    restorePreviewHeights();
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!isPreviewHeightMessage(event, frameRef.current?.contentWindow)) return;
      const { data } = event;
      setFrameLoaded(true);
      if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
        const measured = Math.min(Math.ceil(data.height), MAX_PREVIEW_HEIGHT_PX);
        setHeight(measured);
        rememberPreviewHeight(id, measured);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [id]);

  useEffect(() => {
    if (!frameLoaded) return;
    frameRef.current?.contentWindow?.postMessage(
      { type: PREVIEW_THEME_MESSAGE, theme: resolvedTheme },
      '*',
    );
  }, [frameLoaded, resolvedTheme]);

  return (
    <iframe
      ref={frameRef}
      title="Interactive preview"
      sandbox="allow-scripts"
      className="not-prose my-5 w-full rounded-2xl border border-fd-border bg-fd-card shadow-sm"
      style={{ height }}
      src={`/html-preview/${id}`}
      onLoad={() => setFrameLoaded(true)}
    />
  );
}
