import { useLingui } from '@lingui/react/macro';
import { ExternalLink, X } from 'lucide-react';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { ManualCopyInstruction } from '@/components/copy/copy-trigger';
import { useCopyAction } from '@/components/copy/use-copy';
import { Button } from '@/components/ui/base-button';
import { getShownBrain } from '@/lib/brain-scope';
import { openExternalUrl } from '@/lib/external-link';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import {
  canPressPreviewLink,
  type ExternalPreviewLink,
  PREVIEW_LINK_DWELL_MS,
  parseExternalPreviewLink,
} from './preview-external-link';
import { parsePreviewLinkMessage } from './preview-iframe-header';

export function usePreviewLinks() {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [link, setLink] = useState<ExternalPreviewLink | null>(null);
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (!event.source || event.source !== frameRef.current?.contentWindow) return;
      const href = parsePreviewLinkMessage(event.data);
      if (href === null) return;
      const shown = getShownBrain();
      setLink(
        parseExternalPreviewLink(
          href,
          window.location.hostname,
          shown?.kind === 'cloud' ? shown.brain.account.server : undefined,
        ),
      );
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  const reset = () => setLink(null);
  const bar = link ? (
    <PreviewLinkBar key={link.href} link={link} frameRef={frameRef} onDismiss={reset} />
  ) : null;
  return { frameRef, reset, bar };
}

interface PreviewLinkBarProps {
  link: ExternalPreviewLink;
  frameRef: RefObject<HTMLIFrameElement | null>;
  onDismiss: () => void;
}

function PreviewLinkBar({ link, frameRef, onDismiss }: PreviewLinkBarProps) {
  const { t } = useLingui();
  const copy = useCopyAction(link.href);
  const onScreen = useEditorPaneOnScreen();
  const visibleSince = useRef<number | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const pressed = useRef<boolean | null>(null);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const element = bar.current;
    const host = frameRef.current?.parentElement;
    return () => {
      if (element?.contains(document.activeElement)) host?.focus({ preventScroll: true });
    };
  }, [frameRef]);

  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    if (onScreen && document.activeElement === frameRef.current)
      element.scrollIntoView({ block: 'nearest' });
    let timer: number | undefined;
    let inView = false;
    function reset() {
      window.clearTimeout(timer);
      if (pressed.current !== null) pressed.current = false;
      setReady(false);
      visibleSince.current =
        onScreen && inView && document.visibilityState === 'visible' ? performance.now() : null;
      if (visibleSince.current !== null) {
        timer = window.setTimeout(() => setReady(true), PREVIEW_LINK_DWELL_MS);
      }
    }
    reset();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          inView = entry.intersectionRatio >= 0.99;
          reset();
        }
      },
      { threshold: 0.99 },
    );
    observer.observe(element);
    document.addEventListener('visibilitychange', reset);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', reset);
    };
  }, [frameRef, onScreen]);

  function eligible(timeStamp: number) {
    return (
      ready &&
      onScreen &&
      document.visibilityState === 'visible' &&
      canPressPreviewLink(visibleSince.current, timeStamp)
    );
  }

  return (
    <div
      role="status"
      contentEditable={false}
      className="mt-1.5 rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
    >
      <div ref={bar} className="flex flex-wrap items-center gap-2">
        <span>{t`External link`}</span>
        <span className="flex min-w-0 flex-[1_1_9rem] items-baseline" title={link.href} dir="ltr">
          <strong className="max-w-full shrink-0 truncate text-foreground" dir="rtl">
            <bdi dir="ltr">{link.host.length > 64 ? `…${link.host.slice(-63)}` : link.host}</bdi>
          </strong>
          <span className="min-w-0 truncate">{link.pathPreview}</span>
        </span>
        <div className="ms-auto flex max-w-full flex-wrap items-center gap-1">
          <CopyLabelButton action={copy} label={t`Copy`} variant="ghost" size="xs" />
          <Button
            size="xs"
            variant="outline"
            aria-disabled={!ready}
            className="aria-disabled:opacity-50"
            onPointerDown={(event) => {
              pressed.current = eligible(event.timeStamp);
            }}
            onPointerCancel={() => {
              pressed.current = null;
            }}
            onBlur={() => {
              pressed.current = null;
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              if (event.repeat) {
                event.preventDefault();
                if (pressed.current === null) pressed.current = false;
              } else pressed.current = eligible(event.timeStamp);
            }}
            onClick={(event) => {
              const started = pressed.current;
              pressed.current = null;
              if (!(started ?? event.detail === 0) || !eligible(event.timeStamp)) return;
              openExternalUrl(link.href, { newWindow: true });
              onDismiss();
            }}
          >
            {t`Open`} <ExternalLink aria-hidden="true" />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={t`Dismiss`} onClick={onDismiss}>
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
      {copy.state.phase === 'failed' ? (
        <span className="w-full break-all">
          <ManualCopyInstruction />{' '}
          <bdi dir="ltr" className="select-all">
            {link.href}
          </bdi>
        </span>
      ) : null}
    </div>
  );
}
