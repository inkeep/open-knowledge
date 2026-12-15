import type {
  CloudSignOutPending,
  CloudSignOutPendingChoice,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  IDLE_SIGN_OUT_PROMPT,
  isSignOutPromptOpen,
  type SignOutPromptEvent,
  type SignOutPromptState,
  stepSignOutPrompt,
} from './sign-out-pending-uploads-state';

export const SIGN_OUT_WAIT_POLL_MS = 1_000;

export const SIGN_OUT_COUNT_NOTICE_MS = 400;

const STACKED_FOOTER = 'flex-col sm:flex-col';

export type PendingUploadsQuery = () => Promise<CloudSignOutPending>;

type Proceed = (choice: CloudSignOutPendingChoice) => void;

export function useSignOutPendingUploads(query: PendingUploadsQuery | null): {
  readonly confirm: (proceed: Proceed) => void;
  readonly dialog: ReactNode;
} {
  const [prompt, setPrompt] = useState<SignOutPromptState>(IDLE_SIGN_OUT_PROMPT);
  const current = useRef<SignOutPromptState>(IDLE_SIGN_OUT_PROMPT);
  const proceedOnce = useRef<Proceed | null>(null);
  const requests = useRef(0);

  const send = (event: SignOutPromptEvent): SignOutPromptState => {
    const step = stepSignOutPrompt(current.current, event);
    current.current = step.state;
    setPrompt(step.state);
    if (step.state.kind !== 'idle') return step.state;
    const proceed = proceedOnce.current;
    proceedOnce.current = null;
    if (step.proceed !== null) proceed?.(step.proceed);
    return step.state;
  };

  const ask = (
    count: PendingUploadsQuery,
    answered: (pending: CloudSignOutPending) => SignOutPromptEvent,
    failed: SignOutPromptEvent,
  ) => {
    void count().then(
      (pending) => send(answered(pending)),
      (error: unknown) => {
        console.warn('[sign-out] pending uploads could not be counted', error);
        send(failed);
      },
    );
  };

  const confirm = (proceed: Proceed) => {
    if (query === null) {
      proceed('keep');
      return;
    }
    if (current.current.kind !== 'idle') return;
    requests.current += 1;
    const request = requests.current;
    proceedOnce.current = proceed;
    send({ kind: 'sign-out-asked', request });
    ask(query, (pending) => ({ kind: 'counted', request, pending }), {
      kind: 'count-failed',
      request,
    });
  };

  const noticeSlowCount = useEffectEvent((request: number) => {
    send({ kind: 'count-slow', request });
  });

  const unnoticedCount = prompt.kind === 'counting' && !prompt.shown ? prompt.request : null;
  useEffect(() => {
    if (unnoticedCount === null) return;
    const timer = setTimeout(() => noticeSlowCount(unnoticedCount), SIGN_OUT_COUNT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [unnoticedCount]);

  const poll = useEffectEvent(() => {
    if (query === null) return;
    requests.current += 1;
    const request = requests.current;
    const started = send({ kind: 'poll-started', request });
    if (started.kind !== 'waiting' || started.polling !== request) return;
    ask(query, (pending) => ({ kind: 'polled', request, pending }), {
      kind: 'poll-failed',
      request,
    });
  });

  const waiting = prompt.kind === 'waiting';
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => poll(), SIGN_OUT_WAIT_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  return {
    confirm,
    dialog: <SignOutPendingUploadsDialog prompt={prompt} send={send} />,
  };
}

function SignOutPendingUploadsDialog({
  prompt,
  send,
}: {
  readonly prompt: SignOutPromptState;
  readonly send: (event: SignOutPromptEvent) => void;
}) {
  const { t } = useLingui();
  const keep = useRef<HTMLButtonElement>(null);
  const stay = useRef<HTMLButtonElement>(null);
  const open = isSignOutPromptOpen(prompt);
  const [closing, setClosing] = useState<SignOutPromptState>(prompt);
  if (open && closing !== prompt) setClosing(prompt);
  const view = open ? prompt : closing;
  const pending = view.kind === 'choose' || view.kind === 'waiting' ? view.pending : null;
  const online = pending?.online === true;
  const count = pending?.pending ?? 0;
  const uploading = pending?.uploading ?? 0;
  const phase = view.kind === 'idle' ? undefined : view.kind;
  const [countedAfterChecking, setCountedAfterChecking] = useState(false);
  if (open && phase === 'counting' && !countedAfterChecking) setCountedAfterChecking(true);
  if (!open && countedAfterChecking) setCountedAfterChecking(false);
  const stillUploading = t`${plural(uploading, { one: '# file is still uploading.', other: '# files are still uploading.' })}`;
  const unfinished = t`${plural(count, { one: "# file from this account hasn't finished uploading.", other: "# files from this account haven't finished uploading." })}`;
  const offlineWhileWaiting = t`You're offline, so they can't finish until you reconnect. Sign out now to keep them for next time.`;
  const onKeep = () => send({ kind: 'keep-chosen' });
  const shown = ((): {
    readonly title: string;
    readonly description: ReactNode;
    readonly actions: 'sign-out-now' | 'choose';
    readonly announced: string | null;
  } | null => {
    switch (view.kind) {
      case 'idle':
        return null;
      case 'counting':
        return {
          title: t`Checking for unfinished uploads`,
          description: t`Checking whether files from this account are still uploading. If you sign out now, any that haven't finished stay on this device and upload the next time you sign in with this account.`,
          actions: 'sign-out-now',
          announced: null,
        };
      case 'waiting':
        return {
          title: t`Waiting for uploads to finish`,
          description: (
            <>
              {stillUploading}{' '}
              {online ? t`You'll be signed out once uploads finish.` : offlineWhileWaiting}
            </>
          ),
          actions: 'sign-out-now',
          announced: online ? stillUploading : `${stillUploading} ${offlineWhileWaiting}`,
        };
      case 'choose':
        return {
          title: t`Some files haven't finished uploading`,
          description: (
            <>
              {unfinished}{' '}
              {t`If you keep them, they stay on this device and upload the next time you sign in with this account.`}{' '}
              {online
                ? t`Discarding removes them from this device and from the pages they were added to.`
                : t`You're offline, so they can only be kept for next time.`}
            </>
          ),
          actions: 'choose',
          announced: countedAfterChecking ? unfinished : null,
        };
      default:
        return view satisfies never;
    }
  })();

  useEffect(() => {
    if ((phase === 'choose' || phase === 'waiting') && document.activeElement !== stay.current)
      keep.current?.focus();
  }, [phase]);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) send({ kind: 'stay-chosen' });
      }}
    >
      <AlertDialogContent
        data-testid="sign-out-pending-uploads"
        data-phase={phase}
        initialFocus={keep}
      >
        <span role="status" className="sr-only">
          {shown?.announced ?? null}
        </span>
        {shown === null ? null : (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{shown.title}</AlertDialogTitle>
              <AlertDialogDescription>{shown.description}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className={STACKED_FOOTER}>
              {shown.actions === 'choose' ? (
                <>
                  <Button ref={keep} onClick={onKeep}>
                    {t`Keep for next time`}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!online}
                    onClick={() => send({ kind: 'wait-chosen' })}
                  >
                    {t`Wait for uploads`}
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={!online}
                    onClick={() => send({ kind: 'discard-chosen' })}
                  >
                    {t`Discard files`}
                  </Button>
                </>
              ) : (
                <Button ref={keep} onClick={onKeep}>
                  {t`Sign out now`}
                </Button>
              )}
              <AlertDialogCancel ref={stay}>{t`Stay signed in`}</AlertDialogCancel>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
