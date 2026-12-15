import { rewriteEmbedUrl } from '@inkeep/openknowledge-core/utils/embed-url-rewrite';
import { isLoomUrl } from '@inkeep/openknowledge-core/utils/loom-embed';
import { parseYouTubeUrl } from '@inkeep/openknowledge-core/utils/youtube-embed';
import { useEffect, useRef } from 'react';
import { useEditorTakesEdits } from '../document-access';
import { authoredText } from '../utils/authored-text.ts';
import { cssSizeValue, validateCssLength } from '../utils/validate-css-length';
import { useJsxComponentHost } from './jsx-host-context.tsx';
import { ResizeHandles } from './ResizeHandles.tsx';

interface EmbedProps {
  src?: string;
  title?: string;
  width?: unknown;
  height?: unknown;
  align?: 'left' | 'center' | 'right';
}

const DEFAULT_HEIGHT = '26rem';
const DEFAULT_TITLE = 'Embedded content';

const HTTP_SCHEME_RE = /^https?:\/\//i;

function appliedSize(authored: unknown): string | undefined {
  const value = authoredText(authored);
  return validateCssLength(value).valid ? cssSizeValue(value) : undefined;
}

function isCrossOriginUrl(src: string): boolean {
  try {
    return new URL(src).origin !== window.location.origin;
  } catch {
    return false;
  }
}

function isEmbedSrcSafe(src: string | undefined): boolean {
  if (typeof src !== 'string') return false;
  if (!HTTP_SCHEME_RE.test(src)) return false;
  if (!isCrossOriginUrl(src)) return false;
  return true;
}

function playerUrl(src: string): URL | null {
  try {
    return new URL(rewriteEmbedUrl(src) ?? '');
  } catch {
    return null;
  }
}

function isVideoUrl(src: string | undefined): boolean {
  if (typeof src !== 'string') return false;
  if (parseYouTubeUrl(src) !== null || isLoomUrl(src)) return true;
  const player = playerUrl(src);
  if (player === null || player.protocol !== 'https:') return false;
  const { host, pathname } = player;
  if (host === 'player.vimeo.com') return /^\/video\/\d/.test(pathname);
  return (
    (host === 'vimeo.com' || host === 'www.vimeo.com') &&
    /^\/event\/\d+\/embed(?:\/|$)/.test(pathname)
  );
}

export function Embed({ src, title, width, height }: EmbedProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const host = useJsxComponentHost();
  const takesEdits = useEditorTakesEdits(host?.editor);

  const cssWidth = appliedSize(width);
  const authoredHeight = appliedSize(height);
  const isDefaultSizeVideo = authoredHeight === undefined && isVideoUrl(src);
  const cssHeight = isDefaultSizeVideo ? undefined : (authoredHeight ?? DEFAULT_HEIGHT);
  const initialStyle = { width: cssWidth, height: cssHeight };

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    el.style.width = cssWidth ?? '';
    el.style.height = cssHeight ?? '';
  }, [cssWidth, cssHeight]);

  if (!isEmbedSrcSafe(src)) {
    let message = 'Embed a URL';
    if (typeof src === 'string' && src.length > 0) {
      message = HTTP_SCHEME_RE.test(src)
        ? 'Embed only supports cross-origin URLs'
        : 'URL must start with http:// or https://';
    }
    return (
      <div className="ok-embed ok-embed--placeholder" contentEditable={false}>
        <span>{message}</span>
      </div>
    );
  }

  const writeSize = (next: { width: number; height: number }) => {
    if (!host) return;
    const { editor, getPos } = host;
    const pos = getPos();
    if (typeof pos !== 'number') return;
    try {
      const node = editor.state.doc.nodeAt(pos);
      if (node?.type.name !== 'jsxComponent') return;
      const props = (node.attrs.props as Record<string, unknown>) ?? {};
      const nextProps = {
        ...props,
        width: `${Math.round(next.width)}px`,
        height: `${Math.round(next.height)}px`,
      };
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(pos, null, {
          ...node.attrs,
          props: nextProps,
          sourceDirty: true,
        }),
      );
    } catch (err) {
      if (err instanceof RangeError) return;
      throw err;
    }
  };

  const iframeSrc = rewriteEmbedUrl(src);
  const referrerPolicy = iframeSrc !== src ? 'strict-origin-when-cross-origin' : 'no-referrer';

  return (
    <div
      className="ok-embed"
      data-video-player={isDefaultSizeVideo ? '' : undefined}
      style={initialStyle}
      ref={wrapperRef}
      contentEditable={false}
    >
      <iframe
        title={title || DEFAULT_TITLE}
        src={iframeSrc}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation"
        referrerPolicy={referrerPolicy}
        loading="lazy"
        className="ok-embed-frame"
      />
      {takesEdits ? (
        <ResizeHandles
          targetRef={wrapperRef}
          bounds={{
            minWidth: 192,
            maxWidth: 2000,
            minHeight: 128,
            maxHeight: Math.round(window.innerHeight * 0.9),
          }}
          onResize={(size) => {
            const el = wrapperRef.current;
            if (!el) return;
            el.style.width = `${size.width}px`;
            el.style.height = `${size.height}px`;
          }}
          onResizeEnd={writeSize}
        />
      ) : null}
    </div>
  );
}
