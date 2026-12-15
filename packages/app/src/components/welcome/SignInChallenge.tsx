import { CLOUD_TURNSTILE_ACTION } from '@inkeep/openknowledge-core/cloud-constants';
import { Trans, useLingui } from '@lingui/react/macro';
import { type Ref, type RefObject, useEffect, useReducer, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { loadTurnstile, type Turnstile } from './turnstile';

export type ConsumeSignInChallenge = () => { readonly token: string | null } | null;

type ChallengeStatus = 'pending' | 'ready' | 'failed';
type ChallengeWidget = { token: string | null; refresh: () => void };

export function useSignInChallenge(
  siteKey: string | undefined,
  containerRef: RefObject<HTMLDivElement | null>,
) {
  const widgetRef = useRef<ChallengeWidget>(null);
  const [attempt, retry] = useReducer((attempt: number) => attempt + 1, 0);
  const [answer, setAnswer] = useState<{ attempt: number; status: ChallengeStatus } | null>(null);
  const status = answer?.attempt === attempt ? answer.status : 'pending';

  useEffect(() => {
    const container = containerRef.current;
    if (siteKey === undefined || container === null) return;
    let turnstile: Turnstile | undefined;
    let widgetId: string | undefined;
    const update = (status: ChallengeStatus, token: string | null = null) => {
      if (widgetRef.current !== widget) return;
      widget.token = token;
      setAnswer({ attempt, status });
    };
    const fail = (
      reason: 'render-error' | 'missing-widget' | 'widget-error' | 'widget-timeout' | 'unsupported',
      code?: unknown,
    ) => {
      if (widgetRef.current !== widget) return;
      console.warn('[welcome] Turnstile widget failed', {
        reason,
        code: typeof code === 'string' && /^\d{6}$/.test(code) ? code : undefined,
      });
      update('failed');
    };
    const widget: ChallengeWidget = {
      token: null,
      refresh: () => {
        if (turnstile === undefined || widgetId === undefined) return;
        update('pending');
        turnstile.reset(widgetId);
      },
    };
    widgetRef.current = widget;
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) widget.refresh();
    };
    window.addEventListener('pageshow', restore);
    void loadTurnstile().then(
      (api) => {
        if (widgetRef.current !== widget) return;
        turnstile = api;
        try {
          widgetId = api.render(container, {
            sitekey: siteKey,
            action: CLOUD_TURNSTILE_ACTION,
            appearance: 'interaction-only',
            size: 'compact',
            retry: 'never',
            'refresh-timeout': 'never',
            'response-field': false,
            callback: (token) => update('ready', token),
            'expired-callback': () => update('pending'),
            'error-callback': (code) => fail('widget-error', code),
            'timeout-callback': () => fail('widget-timeout'),
            'unsupported-callback': () => fail('unsupported'),
          });
        } catch {
          fail('render-error');
          return;
        }
        if (widgetId === undefined) fail('missing-widget');
      },
      () => update('failed'),
    );
    return () => {
      widgetRef.current = null;
      window.removeEventListener('pageshow', restore);
      if (widgetId !== undefined) turnstile?.remove(widgetId);
    };
  }, [siteKey, containerRef, attempt]);

  const consume: ConsumeSignInChallenge = () => {
    if (siteKey === undefined) return { token: null };
    const widget = widgetRef.current;
    if (widget === null || widget.token === null) return null;
    const token = widget.token;
    widget.refresh();
    return { token };
  };

  return {
    status,
    retry,
    consume,
    ready: siteKey === undefined || status === 'ready',
  };
}

export function SignInChallenge({
  ref,
  status,
  onRetry,
}: {
  ref: Ref<HTMLDivElement>;
  status: ChallengeStatus;
  onRetry: () => void;
}) {
  const { t } = useLingui();
  const statusRef = useRef<HTMLParagraphElement>(null);
  return (
    <div className="flex w-full flex-col items-center gap-2">
      <div ref={ref} hidden={status !== 'pending'} />
      <p
        ref={statusRef}
        tabIndex={-1}
        role="status"
        className={cn(
          'text-center text-muted-foreground text-sm',
          status !== 'failed' && 'sr-only focus:not-sr-only',
        )}
      >
        {status === 'pending'
          ? t`Checking your browser`
          : status === 'failed'
            ? t`We couldn't verify your browser. Reload the page, allow challenges.cloudflare.com, or try another browser or network.`
            : t`Browser verified`}
      </p>
      {status === 'failed' ? (
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            statusRef.current?.focus();
            onRetry();
          }}
        >
          <Trans>Try again</Trans>
        </Button>
      ) : null}
    </div>
  );
}
