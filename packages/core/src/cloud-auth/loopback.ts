import { createServer, type Server } from 'node:http';
import { CLOUD_AUTH_ERROR, CLOUD_AUTHORIZATION_ERROR_PARAMETER } from '../cloud-request-headers.ts';
import { authorizationReceivedPage, type SignInApp, signInFailedPage } from './callback-page.ts';
import { CloudAuthError } from './errors.ts';

const BROWSER_LEG_TIMEOUT_MS = 5 * 60 * 1000;

export interface LoopbackCallback {
  readonly port: number;
  readonly redirectUri: string;
  waitForCode(): Promise<string>;
  close(): void;
}

export interface LoopbackListenerOptions {
  readonly state: string;
  readonly issuer: string;
  readonly issParameterSupported: boolean;
  readonly timeoutMs?: number;
  readonly app?: SignInApp;
  readonly now?: () => number;
}

/** STOP: RFC 9207 - a code from another authorization server must never be exchanged, so this runs before `error` and `code` are read, and `options.issuer` must be the issuer the authorization server declared, because the RFC forbids normalizing either side of this comparison. */
function rejectIssuer(iss: string | null, options: LoopbackListenerOptions): string | null {
  if (iss === null)
    return options.issParameterSupported
      ? `The sign-in response carried no issuer, but ${options.issuer} advertises one.`
      : null;
  return iss === options.issuer
    ? null
    : `The sign-in response was issued by ${iss}, not ${options.issuer}.`;
}

function sendPage(
  response: {
    writeHead: (status: number, headers: Record<string, string>) => void;
    end: (body?: string) => void;
  },
  status: number,
  body: string,
): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(body);
}

export function startLoopbackListener(options: LoopbackListenerOptions): Promise<LoopbackCallback> {
  return new Promise<LoopbackCallback>((resolveListener, rejectListener) => {
    let settled = false;
    const {
      promise: codePromise,
      resolve: resolveCode,
      reject: rejectCode,
    } = Promise.withResolvers<string>();
    codePromise.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | null = null;

    const server: Server = createServer((request, response) => {
      const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (requestUrl.pathname !== '/callback') {
        sendPage(response, 404, '<!doctype html><title>Not found</title>');
        return;
      }

      if (requestUrl.searchParams.get('state') !== options.state) {
        sendPage(response, 400, '<!doctype html><title>Invalid request</title>');
        return;
      }

      const issuerRejection = rejectIssuer(requestUrl.searchParams.get('iss'), options);
      if (issuerRejection) {
        sendPage(response, 400, '<!doctype html><title>Invalid request</title>');
        finish(new CloudAuthError('sign-in-failed', issuerRejection));
        return;
      }

      const error = requestUrl.searchParams.get('error');
      if (error) {
        const description = requestUrl.searchParams.get('error_description') ?? error;
        const accountDeactivated =
          requestUrl.searchParams.get(CLOUD_AUTHORIZATION_ERROR_PARAMETER) ===
          CLOUD_AUTH_ERROR.accountDeactivated;
        sendPage(response, 400, signInFailedPage(description, options.app));
        finish(
          new CloudAuthError(
            accountDeactivated ? 'account-deactivated' : 'sign-in-failed',
            description,
          ),
        );
        return;
      }

      const code = requestUrl.searchParams.get('code');
      if (!code) {
        sendPage(response, 400, '<!doctype html><title>Invalid request</title>');
        return;
      }

      sendPage(response, 200, authorizationReceivedPage(options.app));
      finish(null, code);
    });

    const teardown = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
      server.closeAllConnections();
      server.close();
    };

    function finish(err: Error | null, code?: string): void {
      if (settled) return;
      settled = true;
      teardown();
      if (err) rejectCode(err);
      else resolveCode(code ?? '');
    }

    server.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      teardown();
      rejectListener(
        new CloudAuthError('sign-in-failed', `Loopback listener failed: ${err.message}`),
      );
      rejectCode(new CloudAuthError('sign-in-failed', err.message));
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        settled = true;
        teardown();
        rejectListener(
          new CloudAuthError('sign-in-failed', 'Loopback listener did not bind a port.'),
        );
        return;
      }

      timer = setTimeout(() => {
        finish(
          new CloudAuthError('sign-in-timeout', 'The browser sign-in was not completed in time.'),
        );
      }, options.timeoutMs ?? BROWSER_LEG_TIMEOUT_MS);
      timer.unref?.();

      resolveListener({
        port: address.port,
        redirectUri: `http://127.0.0.1:${address.port}/callback`,
        waitForCode: () => codePromise,
        close: () => finish(new CloudAuthError('sign-in-cancelled', 'Sign-in was cancelled.')),
      });
    });
  });
}
