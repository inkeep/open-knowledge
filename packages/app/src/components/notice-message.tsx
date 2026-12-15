import { useLingui } from '@lingui/react/macro';
import {
  type ReactElement,
  type ReactNode,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
} from 'react';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { useCopyAction } from '@/components/copy/use-copy';

export function DialogFailureMessage({
  children,
  copyable = true,
}: {
  readonly children: ReactElement;
  readonly copyable?: boolean;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start">
      <NoticeMessage copyable={copyable}>{children}</NoticeMessage>
    </div>
  );
}

export function NoticeMessage({
  children,
  copyable,
  close,
  controlsInert,
}: {
  readonly children: ReactNode;
  readonly copyable: boolean;
  readonly close?: ReactNode;
  readonly controlsInert?: boolean;
}) {
  const { t } = useLingui();
  const valueId = useId();
  const messageRef = useRef<HTMLDivElement>(null);
  const readMessage = () => {
    const message = messageRef.current;
    if (!message) throw new Error('Notice message is no longer available');
    return Array.from(message.querySelectorAll<HTMLElement>(':scope > *'))
      .map((part) => part.innerText)
      .filter((part) => part.length > 0)
      .join('\n');
  };
  const copy = useCopyAction(readMessage, { valueId });
  const invalidateCopy = useEffectEvent(copy.reset);
  useLayoutEffect(() => {
    const message = messageRef.current;
    if (!message) return;
    const observer = new MutationObserver(() => invalidateCopy());
    observer.observe(message, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <div
        ref={messageRef}
        id={valueId}
        className="contents"
        onCopy={(event) => {
          if (copy.state.phase !== 'failed') return;
          const selection = document.getSelection();
          if (!selection?.rangeCount) return;
          const range = selection.getRangeAt(0);
          if (!event.currentTarget.contains(range.commonAncestorContainer)) return;
          if (range.toString() !== event.currentTarget.textContent) return;
          event.clipboardData.setData('text/plain', readMessage());
          event.preventDefault();
        }}
      >
        {children}
      </div>
      {(copyable || close) && (
        <div
          inert={controlsInert}
          className="col-end-[-1] row-start-1 -mb-1 ms-2 flex items-start gap-1"
        >
          {copyable && <CopyButton label={t`Copy message`} action={copy} />}
          {close}
        </div>
      )}
      {copyable && copy.state.phase === 'failed' && (
        <div className="col-span-full">
          <CopyFailureLine action={copy} />
        </div>
      )}
    </>
  );
}
