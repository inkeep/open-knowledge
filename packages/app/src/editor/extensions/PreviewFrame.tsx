import { useLingui } from '@lingui/react/macro';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/base-button';
import { guardFrameFocus } from './preview-frame-focus';
import { buildPreviewDocumentMessage, PREVIEW_FRAME_URL } from './preview-iframe-header';
import {
  previewKeyboardStops,
  previewRunFingerprint,
  windowPreviewRunGuard,
} from './preview-run-guard';

interface PreviewFrameProps {
  header: string;
  content: string;
  authoredContent?: string;
  title: string;
  className?: string;
  frameRef?: RefObject<HTMLIFrameElement | null>;
  onLoad?: () => void;
}

export function PreviewFrame(props: PreviewFrameProps) {
  return <GuardedPreviewFrame key={props.header + props.content} {...props} />;
}

function GuardedPreviewFrame({
  header,
  content,
  authoredContent = content,
  title,
  className,
  frameRef,
  onLoad,
}: PreviewFrameProps) {
  const { t } = useLingui();
  const fingerprint = previewRunFingerprint(authoredContent);
  const [state, setState] = useState<'held' | 'stopped' | 'run'>(() => {
    if (windowPreviewRunGuard().stoppedBefore(fingerprint)) return 'held';
    return previewKeyboardStops.has(fingerprint) ? 'stopped' : 'run';
  });
  const runButton = useRef<HTMLButtonElement>(null);
  const runningWindow = useRef<Window | null>(null);
  const focusOnMount = useRef(false);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [engaged, setEngaged] = useState(false);
  const engagedNow = useRef(false);

  const setEngagement = (next: boolean) => {
    engagedNow.current = next;
    setEngaged(next);
  };

  useEffect(() => {
    if (!frame) return;
    return guardFrameFocus(frame, {
      isEngaged: () => engagedNow.current,
      onLeave: () => {
        engagedNow.current = false;
        setEngaged(false);
      },
      onTakeover: (previousFocus) => {
        flushSync(() => setState('stopped'));
        previewKeyboardStops.add(fingerprint);
        if (!previousFocus) return;
        if (previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
        else runButton.current?.focus({ preventScroll: true });
      },
    });
  }, [frame, fingerprint]);

  useEffect(
    () =>
      previewKeyboardStops.subscribe((stopped) => {
        if (stopped === fingerprint)
          setState((current) => (current === 'run' ? 'stopped' : current));
      }),
    [fingerprint],
  );

  if (state !== 'run') {
    return (
      <div className="flex size-full overflow-auto bg-background text-center text-muted-foreground text-sm">
        <div className="m-auto flex flex-col items-center gap-3 p-4">
          <p>
            {state === 'held'
              ? t`This preview may have frozen the page last time, so it has not started.`
              : t`This preview took the keyboard while it was not in use, so it was stopped.`}
          </p>
          <Button
            ref={runButton}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              windowPreviewRunGuard().allow(fingerprint);
              previewKeyboardStops.remove(fingerprint);
              focusOnMount.current = true;
              setEngagement(true);
              setState('run');
            }}
          >
            {t`Run preview`}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div tabIndex={-1} className="relative size-full outline-none">
      <iframe
        ref={(element) => {
          if (frameRef) frameRef.current = element;
          setFrame(element);
          if (element && focusOnMount.current) {
            focusOnMount.current = false;
            element.focus();
          }
        }}
        title={title}
        src={PREVIEW_FRAME_URL}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        tabIndex={engaged ? undefined : -1}
        className={className}
        onLoad={(event) => {
          const element = event.currentTarget;
          const contentWindow = element.contentWindow;
          if (previewKeyboardStops.has(fingerprint)) {
            setState('stopped');
            return;
          }
          if (contentWindow && runningWindow.current !== contentWindow) {
            runningWindow.current = contentWindow;
            windowPreviewRunGuard().begin(fingerprint, () => element.isConnected);
            contentWindow.postMessage(buildPreviewDocumentMessage(header + content), '*');
          }
          onLoad?.();
        }}
      />
      {engaged ? null : (
        <Button
          type="button"
          variant="ghost"
          className="group/cover absolute inset-0 size-full items-end justify-end rounded-none border-0 bg-white/[0.01] p-2 hover:bg-white/[0.01] dark:hover:bg-white/[0.01] active:not-aria-[haspopup]:translate-y-0"
          onClick={() => {
            setEngagement(true);
            frame?.focus();
          }}
        >
          <span className="rounded-md bg-background/90 px-2 py-1 text-foreground text-xs opacity-0 shadow-sm transition-opacity group-hover/cover:opacity-100 group-focus-visible/cover:opacity-100 [@media(hover:none)]:opacity-100">
            {t`Click to use this preview`}
          </span>
        </Button>
      )}
    </div>
  );
}
