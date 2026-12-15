import {
  CLOUD_EMAIL_CODE_LENGTH,
  type CloudSocialProvider,
} from '@inkeep/openknowledge-core/cloud-constants';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
} from 'react';
import { useFailureToast } from '@/components/failure-toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { Label } from '@/components/ui/base-label';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { formatAlternativeList } from '@/lib/tool-list-format';
import {
  CODE_POSITIONS,
  EMPTY_DIGITS,
  type EmailCodeProblem,
  emailCodeProblem,
  emailCodeSubmission,
  resumedEmailCodeState,
  transitionEmailCode,
  verifyEndsCode,
} from './email-code-state';
import {
  forgetPendingEmailCode,
  readPendingEmailCode,
  rememberPendingEmailCode,
} from './pending-email-code';
import type { ConsumeSignInChallenge } from './SignInChallenge';
import { SOCIAL_PROVIDER_NAMES, sendEmailCode, verifyEmailCode } from './welcome';

const ERROR_ID = 'welcome-email-error-message';

function assertNeverEmailCodeFocus(focus: never): never {
  throw new Error(`Unhandled email code focus: ${JSON.stringify(focus)}`);
}

export function EmailCodeSignIn({
  initialEmail,
  socialProviders,
  providerButtons,
  challengePending,
  challengeReady,
  consumeChallenge,
  onOtherOptions,
  onSignedIn,
}: {
  initialEmail: string | null;
  socialProviders: readonly CloudSocialProvider[];
  providerButtons: ReactNode;
  challengePending: boolean;
  challengeReady: boolean;
  consumeChallenge: ConsumeSignInChallenge;
  onOtherOptions: () => void;
  onSignedIn: (href: string) => void;
}) {
  const { t, i18n } = useLingui();
  const [state, dispatch] = useReducer(transitionEmailCode, initialEmail, (email) =>
    resumedEmailCodeState(email, readPendingEmailCode(), Date.now()),
  );
  const emailCodeRequests = useRef<AbortController>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const errorAlert = useRef<HTMLDivElement>(null);
  const boxes = useRef<(HTMLInputElement | null)[]>([]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    emailCodeRequests.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const focus = state.focus;
    if (focus === null) return;
    switch (focus.target) {
      case 'email-address':
        emailInput.current?.focus();
        break;
      case 'digit':
        boxes.current[focus.position]?.focus();
        break;
      case 'problem':
        errorAlert.current?.focus();
        break;
      default:
        assertNeverEmailCodeFocus(focus);
    }
  }, [state.focus]);

  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) dispatch({ kind: 'page-restored' });
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  const errorMessage = (value: EmailCodeProblem): string => {
    switch (value.kind) {
      case 'invalid-email':
        return t`Enter a valid email address.`;
      case 'too-many-codes': {
        const time = new Intl.DateTimeFormat(i18n.locale || undefined, {
          timeStyle: 'short',
        }).format(value.retryAt);
        return t`Too many codes. Try again at ${time}.`;
      }
      case 'send-rate-limited':
        return t`Too many requests. Wait a minute before asking for another code.`;
      case 'code-not-sent':
        return t`We couldn't send a code. Try again.`;
      case 'send-failed':
        return t`We could not send a code right now. Try again in a moment.`;
      case 'wrong-code':
        return t`That code is not correct. Check the email and try again.`;
      case 'expired':
        return t`That code has expired. Resend a new code.`;
      case 'too-many-attempts':
        return t`Too many attempts. Resend a new code.`;
      case 'address-locked': {
        if (socialProviders.length === 0)
          return t`Too many attempts for this email. Try again in about an hour.`;
        const providers = formatAlternativeList(
          socialProviders.map((provider) => SOCIAL_PROVIDER_NAMES[provider]),
          i18n.locale,
        );
        return t`Too many attempts for this email. Try again in about an hour, or continue with ${providers}.`;
      }
      case 'sign-up-closed':
        return t`New accounts are not open yet. If you were invited, sign in with the email address the invitation was sent to. Otherwise, ask a workspace administrator to invite you.`;
      case 'rate-limited':
        return t`Too many requests. Wait a minute, then try again.`;
      case 'challenge-rejected':
        return t`We couldn't verify your browser. Try again or reload the page.`;
      case 'challenge-unavailable':
        return t`Sign-in is unavailable right now. Try again in a moment.`;
      case 'challenge-reload':
        return t`Sign-in settings changed. Reload the page and try again.`;
      case 'failed':
        return t`Sign-in did not finish. Please try again.`;
    }
  };

  const send = async (address: string) => {
    const signal = emailCodeRequests.current?.signal;
    if (signal === undefined) return;
    const verification = consumeChallenge();
    if (verification === null) return;
    dispatch({ kind: 'code-requested', address });
    const sentAt = Date.now();
    const result = await sendEmailCode(address, verification.token, signal);
    if (signal.aborted) return;
    if (result.status === 'sent') rememberPendingEmailCode({ address, sentAt });
    dispatch({ kind: 'code-sent', result });
  };

  const verify = async (email: string, otp: string) => {
    const signal = emailCodeRequests.current?.signal;
    if (signal === undefined) return;
    const verification = consumeChallenge();
    if (verification === null) return;
    dispatch({ kind: 'verify-requested' });
    const result = await verifyEmailCode(email, otp, window.location, verification.token, signal);
    if (signal.aborted) return;
    if (verifyEndsCode(result)) forgetPendingEmailCode();
    dispatch({ kind: 'verify-answered', result });
    if (result.status === 'signed-in') onSignedIn(result.href);
  };

  const submit = (event: SyntheticEvent<HTMLFormElement, SubmitEvent>) => {
    event.preventDefault();
    const submission = emailCodeSubmission(state);
    switch (submission.kind) {
      case 'none':
        return;
      case 'invalid-email':
        dispatch({ kind: 'invalid-email-submitted' });
        return;
      case 'send':
        void send(submission.address);
        return;
      case 'verify':
        void verify(submission.email, submission.otp);
        return;
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    dispatch({ kind: 'digits-pasted', value: event.clipboardData.getData('text') });
  };

  const onKeyDown = (position: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Backspace' && digits[position] === '' && position > 0) {
      event.preventDefault();
      dispatch({ kind: 'digit-erased', position });
    } else if (event.key === 'ArrowLeft') dispatch({ kind: 'caret-moved', position: position - 1 });
    else if (event.key === 'ArrowRight') dispatch({ kind: 'caret-moved', position: position + 1 });
  };

  const problem = emailCodeProblem(state);
  const digits =
    state.kind === 'entering-email' || state.kind === 'sending-code' ? EMPTY_DIGITS : state.digits;

  useFailureToast(
    problem === null || problem.kind === 'invalid-email' || problem.kind === 'wrong-code'
      ? null
      : errorMessage(problem),
  );
  const alert =
    problem === null ? null : (
      <Alert
        variant="destructive"
        role="alert"
        id={ERROR_ID}
        ref={errorAlert}
        tabIndex={-1}
        data-testid="welcome-email-error"
      >
        <AlertDescription>{errorMessage(problem)}</AlertDescription>
      </Alert>
    );

  if (state.kind === 'entering-email' || state.kind === 'sending-code') {
    const sending = state.kind === 'sending-code';
    const readyToSend = emailCodeSubmission(state).kind === 'send';
    const checking = challengePending && readyToSend;
    return (
      <form key="email-step" className="flex w-full flex-col gap-6" onSubmit={submit} noValidate>
        <h1 className="text-center font-medium text-2xl tracking-tight">
          <Trans>What's your email?</Trans>
        </h1>
        <div className="flex flex-col gap-2">
          <Label htmlFor="welcome-email-address">
            <Trans>Email</Trans>
          </Label>
          <Input
            ref={emailInput}
            id="welcome-email-address"
            type="email"
            autoComplete="email"
            inputMode="email"
            className="h-11"
            value={state.email}
            dir="ltr"
            aria-invalid={problem?.kind === 'invalid-email'}
            aria-describedby={problem?.kind === 'invalid-email' ? ERROR_ID : undefined}
            onChange={(event) => dispatch({ kind: 'email-edited', email: event.target.value })}
            data-testid="welcome-email-address"
          />
        </div>
        <Button
          type="submit"
          size="lg"
          className="h-11 w-full aria-busy:disabled:opacity-100"
          disabled={sending || (readyToSend && !challengeReady)}
          aria-busy={sending || checking}
          data-testid="welcome-send-code"
        >
          {sending || checking ? <Spinner className="size-4" aria-hidden={checking} /> : null}
          <span className="min-w-0 whitespace-normal">
            {checking ? <Trans>Checking your browser</Trans> : <Trans>Send code</Trans>}
          </span>
        </Button>
        {alert}
        <Button
          type="button"
          variant="ghost-mono"
          className="self-center"
          onClick={onOtherOptions}
          data-testid="welcome-other-options"
        >
          <Trans>Other ways to continue</Trans>
        </Button>
      </form>
    );
  }

  const email = state.email;
  const verifying = state.kind === 'verifying' || state.kind === 'signed-in';
  const entering = state.kind === 'entering-code';
  const locked = state.kind === 'locked';
  const refusing = locked || (entering && state.code === 'dead');
  const complete = digits.every((digit) => digit !== '');
  const checkingForResend = challengePending && entering;
  const checking = checkingForResend && complete && !refusing;
  const resent = entering && state.notice.kind === 'resent';
  const resendStatus = resent
    ? t`We sent a new code. Codes from earlier emails no longer work.`
    : checkingForResend && !checking
      ? t`Checking your browser`
      : '';
  return (
    <form key="code-step" className="flex w-full flex-col gap-6" onSubmit={submit} noValidate>
      <div className="flex flex-col items-center gap-2 text-center">
        <h1 className="font-medium text-2xl tracking-tight">
          <Trans>Check your email</Trans>
        </h1>
        <p className="text-muted-foreground text-sm" data-testid="welcome-code-sent-to">
          <Trans>
            Enter the code sent to{' '}
            <span dir="ltr" className="font-medium text-foreground">
              {email}
            </span>
          </Trans>
        </p>
      </div>
      <fieldset dir="ltr" className="flex justify-center gap-2" data-testid="welcome-code">
        <legend className="sr-only">
          <Trans>Sign-in code</Trans>
        </legend>
        {CODE_POSITIONS.map((position) => {
          const digitNumber = position + 1;
          const digitCount = CLOUD_EMAIL_CODE_LENGTH;
          return (
            <Input
              key={position}
              ref={(node) => {
                boxes.current[position] = node;
              }}
              type="text"
              inputMode="numeric"
              autoComplete={position === 0 ? 'one-time-code' : 'off'}
              aria-label={t`Digit ${digitNumber} of ${digitCount}`}
              className="h-12 w-11 text-center text-lg md:text-lg"
              value={digits[position]}
              disabled={verifying}
              aria-invalid={problem?.kind === 'wrong-code'}
              aria-describedby={problem === null ? undefined : ERROR_ID}
              onFocus={(event) => event.target.select()}
              onChange={(event) =>
                dispatch({ kind: 'digits-typed', position, value: event.target.value })
              }
              onKeyDown={(event) => onKeyDown(position, event)}
              onPaste={onPaste}
              data-testid={`welcome-code-${position}`}
            />
          );
        })}
      </fieldset>
      <Button
        type="submit"
        size="lg"
        className="h-11 w-full aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-busy:disabled:opacity-100"
        disabled={!refusing && (!complete || !entering || !challengeReady)}
        aria-disabled={refusing || undefined}
        aria-describedby={refusing ? ERROR_ID : undefined}
        aria-busy={verifying || checking}
        data-testid="welcome-verify"
      >
        {verifying || checking ? <Spinner className="size-4" aria-hidden={checking} /> : null}
        <span className="min-w-0 whitespace-normal">
          {checking ? <Trans>Checking your browser</Trans> : <Trans>Verify</Trans>}
        </span>
      </Button>
      {alert}
      <p
        role="status"
        className={resendStatus ? 'text-center text-muted-foreground text-sm' : 'sr-only'}
      >
        {resendStatus}
      </p>
      {locked ? (
        <div className="flex w-full flex-col gap-3" data-testid="welcome-locked-providers">
          {providerButtons}
        </div>
      ) : null}
      <div className="flex flex-col items-center gap-2 text-muted-foreground text-sm">
        {locked ? null : (
          <p>
            <Trans>
              Didn't get it?{' '}
              <Button
                type="button"
                variant="link"
                className="h-auto p-0"
                disabled={!entering || !challengeReady}
                aria-busy={checkingForResend || undefined}
                onClick={() => void send(email)}
                data-testid="welcome-resend-code"
              >
                Resend code
              </Button>
            </Trans>
          </p>
        )}
        <Button
          type="button"
          variant="ghost-mono"
          disabled={!entering && !locked}
          onClick={() => {
            forgetPendingEmailCode();
            dispatch({ kind: 'different-email-chosen' });
          }}
          data-testid="welcome-different-email"
        >
          <Trans>Use a different email</Trans>
        </Button>
      </div>
    </form>
  );
}
