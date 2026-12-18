import { useLingui } from '@lingui/react/macro';
import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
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
  onFrameReset?: () => void;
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
  onFrameReset,
}: PreviewFrameProps) {
  const { t } = useLingui();
  const fingerprint = previewRunFingerprint(authoredContent);
  const [state, setState] = useState<'held' | 'stopped' | 'run'>(() => {
    if (windowPreviewRunGuard().stoppedBefore(fingerprint)) return 'held';
    return previewKeyboardStops.has(fingerprint) ? 'stopped' : 'run';
  });
  const runButton = useRef<HTMLButtonElement>(null);
  const runningWindow = useRef<Window | null>(null);
  const pressPort = useRef<MessagePort | null>(null);
  const focusOnMount = useRef(false);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [engaged, setEngaged] = useState(false);
  const engagedNow = useRef(false);
  const clearFrame = useEffectEvent(() => onFrameReset?.());
  const awaitingDocumentLoad = useRef(false);

  useLayoutEffect(() => {
    if (!frame) return;
    return () => {
      pressPort.current?.close();
      clearFrame();
    };
  }, [frame]);

  const setEngagement = (next: boolean) => {
    engagedNow.current = next;
    setEngaged(next);
  };

  useEffect(() => {
    if (!frame) return;
    return guardFrameFocus(frame, {
      pressPort: () => pressPort.current,
      isEngaged: () => engagedNow.current,
      onEngage: () => {
        engagedNow.current = true;
        setEngaged(true);
      },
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
    <div
      tabIndex={-1}
      className="relative size-full outline-none focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-[-2px]"
    >
      {engaged ? null : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="sr-only focus:not-sr-only focus:absolute focus:start-2 focus:top-2 focus:z-10"
          onClick={() => {
            setEngagement(true);
            frame?.focus();
          }}
        >
          {t`Use preview`}
        </Button>
      )}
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
        data-engaged={engaged || undefined}
        onLoad={(event) => {
          const element = event.currentTarget;
          const contentWindow = element.contentWindow;
          if (previewKeyboardStops.has(fingerprint)) {
            setState('stopped');
            return;
          }
          if (contentWindow && runningWindow.current !== contentWindow) {
            onFrameReset?.();
            awaitingDocumentLoad.current = true;
            runningWindow.current = contentWindow;
            windowPreviewRunGuard().begin(fingerprint, () => element.isConnected);
            pressPort.current?.close();
            const { port1, port2 } = new MessageChannel();
            pressPort.current = port1;
            contentWindow.postMessage(buildPreviewDocumentMessage(header + content), '*', [port2]);
          } else if (awaitingDocumentLoad.current) {
            awaitingDocumentLoad.current = false;
          } else {
            onFrameReset?.();
          }
          onLoad?.();
        }}
      />
    </div>
  );
}
