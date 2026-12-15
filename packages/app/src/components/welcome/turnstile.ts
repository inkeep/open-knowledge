const TURNSTILE_SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileOptions {
  readonly sitekey: string;
  readonly action: string;
  readonly appearance: 'interaction-only';
  readonly size: 'compact';
  readonly retry: 'never';
  readonly 'refresh-timeout': 'never';
  readonly 'response-field': false;
  readonly callback: (token: string) => void;
  readonly 'expired-callback': () => void;
  readonly 'error-callback': (code: unknown) => void;
  readonly 'timeout-callback': () => void;
  readonly 'unsupported-callback': () => void;
}

export interface Turnstile {
  render(container: HTMLElement, options: TurnstileOptions): string | undefined;
  remove(widgetId: string): void;
  reset(widgetId: string): void;
}

// precedent #project-scope-as-one-unit app-wide: the script is shared by the page and holds no project data.
let loadingTurnstile: Promise<Turnstile> | undefined;

export function loadTurnstile(): Promise<Turnstile> {
  loadingTurnstile ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    const scriptEvents = new AbortController();
    const fail = (reason: 'script-error' | 'script-timeout' | 'missing-api') => {
      clearTimeout(deadline);
      scriptEvents.abort();
      script.remove();
      console.warn('[welcome] Turnstile script failed', { reason });
      reject(new Error('Turnstile script is unavailable'));
    };
    const deadline = setTimeout(() => fail('script-timeout'), 10_000);
    script.addEventListener(
      'load',
      () => {
        const api = (window as Window & { turnstile?: Turnstile }).turnstile;
        if (api === undefined) {
          fail('missing-api');
          return;
        }
        clearTimeout(deadline);
        scriptEvents.abort();
        resolve(api);
      },
      { signal: scriptEvents.signal },
    );
    script.addEventListener('error', () => fail('script-error'), {
      signal: scriptEvents.signal,
    });
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    document.head.append(script);
  }).catch((error: unknown) => {
    loadingTurnstile = undefined;
    throw error;
  });
  return loadingTurnstile;
}
