import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { DesktopLogger } from './desktop-logger.ts';

interface LogCall {
  readonly level: keyof DesktopLogger;
  readonly args: readonly unknown[];
}

const { logCalls, recordAt } = vi.hoisted(() => {
  const logCalls: LogCall[] = [];
  const recordAt =
    (level: keyof DesktopLogger) =>
    (...args: unknown[]): void => {
      logCalls.push({ level, args });
    };
  return { logCalls, recordAt };
});

vi.mock('./desktop-logger.ts', () => ({
  getLogger: (): DesktopLogger => ({
    info: recordAt('info'),
    warn: recordAt('warn'),
    error: recordAt('error'),
    debug: recordAt('debug'),
  }),
}));

import { type AppSchemeHandler, createAppSchemeHandler } from './app-scheme.ts';

const MAIN_PAGE =
  '<!doctype html><html><head><script src="./assets/app-prepaint.js"></script>' +
  '<script type="module" src="./assets/app.js"></script></head><body></body></html>';
const UNINSTALL_PAGE =
  '<!doctype html><html><head><script src="./assets/uninstall-prepaint.js"></script></head></html>';
const PREVIEW_FRAME =
  '<!doctype html><html><body><script>window.okPreview = 1;</script></body></html>';
const APP_SCRIPT = 'export const app = 1;\n';
const OUTSIDE_SECRET = 'not part of the bundle';

interface Served {
  readonly type: ResponseType;
  readonly status: number;
  readonly contentType: string | null;
  readonly policy: string | null;
  readonly body: string;
}

interface Rig {
  readonly bundle: string;
  readonly handler: AppSchemeHandler;
}

let scratch: string;
let rig: Rig;

beforeEach(() => {
  logCalls.length = 0;
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-app-scheme-')));
  const bundle = join(scratch, 'bundle');
  mkdirSync(join(bundle, 'assets'), { recursive: true });
  writeFileSync(join(bundle, 'index.html'), MAIN_PAGE);
  writeFileSync(join(bundle, 'uninstall.html'), UNINSTALL_PAGE);
  writeFileSync(join(bundle, 'assets', 'preview-frame.html'), PREVIEW_FRAME);
  writeFileSync(join(bundle, 'assets', 'app.js'), APP_SCRIPT);
  mkdirSync(join(scratch, 'outside'));
  writeFileSync(join(scratch, 'outside', 'secret.txt'), OUTSIDE_SECRET);
  rig = { bundle, handler: createAppSchemeHandler(bundle) };
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function serve(
  url: string,
  options: { readonly method?: string; readonly initiatorOrigin?: string } = {},
): Promise<Served> {
  const response = await rig.handler({
    url,
    method: options.method ?? 'GET',
    ...(options.initiatorOrigin === undefined ? {} : { initiatorOrigin: options.initiatorOrigin }),
  });
  return {
    type: response.type,
    status: response.status,
    contentType: response.headers.get('content-type'),
    policy: response.headers.get('content-security-policy'),
    body: await response.text(),
  };
}

describe('the app scheme handler answers from the bundle only', () => {
  test('a route with no file extension gets the main page', async () => {
    const served = await serve('ok-app://localhost/acme/handbook?view=1');

    expect(served).toMatchObject({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: MAIN_PAGE,
    });
  });

  test.each(['ok-app://localhost/api-team/handbook', 'ok-app://localhost/v1-notes/today'])(
    '%s, whose first segment only starts like an API path, gets the main page',
    async (url) => {
      expect(await serve(url)).toMatchObject({ status: 200, body: MAIN_PAGE });
    },
  );

  test('a route whose address carries a malformed escape still gets the main page', async () => {
    expect((await serve('ok-app://localhost/acme/%E0%A4')).body).toBe(MAIN_PAGE);
  });

  test('a bundle file is served as itself with its content type', async () => {
    const served = await serve('ok-app://localhost/assets/app.js', {
      initiatorOrigin: 'ok-app://localhost',
    });

    expect(served).toMatchObject({
      status: 200,
      contentType: 'text/javascript',
      body: APP_SCRIPT,
    });
  });

  test.each([
    ['a missing file with an extension', 'GET', 'ok-app://localhost/assets/missing.js'],
    ['a nested main-page name', 'GET', 'ok-app://localhost/assets/INDEX.HTML'],
    ['an API path', 'GET', 'ok-app://localhost/api/files'],
    ['the API root', 'GET', 'ok-app://localhost/api'],
    ['a public API path', 'GET', 'ok-app://localhost/v1/brains/b1'],
    ['a route asked for with POST', 'POST', 'ok-app://localhost/acme/handbook'],
    ['another host of the scheme', 'GET', 'ok-app://elsewhere/index.html'],
    ['a file outside the bundle', 'GET', 'ok-app://localhost/..%2Foutside%2Fsecret.txt'],
  ])('%s gets not found', async (_case, method, url) => {
    expect(await serve(url, { method })).toMatchObject({ type: 'default', status: 404 });
  });
});

describe('the app scheme handler answers a page only to the app itself', () => {
  const documents = [
    ['the main page for a route', 'ok-app://localhost/acme/handbook', MAIN_PAGE],
    ['a bundle page by name', 'ok-app://localhost/uninstall.html', UNINSTALL_PAGE],
    ['the case-insensitive main page', 'ok-app://localhost/INDEX.HTML', MAIN_PAGE],
    ['the preview frame', 'ok-app://localhost/assets/preview-frame.html', PREVIEW_FRAME],
  ] as const;

  test.each(documents)('%s is served when no requester is named', async (_case, url, page) => {
    expect(await serve(url)).toMatchObject({ status: 200, body: page });
  });

  test.each(documents)('%s is served to the app itself', async (_case, url, page) => {
    expect(await serve(url, { initiatorOrigin: 'ok-app://localhost' })).toMatchObject({
      status: 200,
      body: page,
    });
  });

  test.each(
    documents.flatMap(([page, url]) =>
      ['https://www.example.com', 'http://127.0.0.1:4317', 'null'].map(
        (requester) => [page, requester, url] as const,
      ),
    ),
  )('%s requested by %s gets a network error, not not found', async (_case, requester, url) => {
    expect(await serve(url, { initiatorOrigin: requester })).toMatchObject({
      type: 'error',
      status: 0,
      body: '',
    });
  });

  test.each(documents)(
    '%s refused to another requester reaches the log once by that origin and never by its address',
    async (_case, url) => {
      await serve(url, { initiatorOrigin: 'https://www.example.com' });
      await serve(url, { initiatorOrigin: 'https://www.example.com' });
      await serve(url, { initiatorOrigin: 'null' });

      expect(logCalls).toStrictEqual([
        {
          level: 'warn',
          args: [{ initiatorOrigin: 'https://www.example.com' }, expect.any(String)],
        },
        { level: 'warn', args: [{ initiatorOrigin: 'null' }, expect.any(String)] },
      ]);
      const messages = logCalls.map(({ args }) => String(args[1]));
      expect(messages.filter((message) => message.includes(new URL(url).pathname))).toEqual([]);
      expect(messages.filter((message) => message.includes(rig.bundle))).toEqual([]);
    },
  );

  test.each(documents)('%s served to an admitted requester logs nothing', async (_case, url) => {
    await serve(url);
    await serve(url, { initiatorOrigin: 'ok-app://localhost' });

    expect(logCalls).toStrictEqual([]);
  });
});

describe('the app scheme handler sets the page policy', () => {
  test('every app page runs only its own files, the preview frame is sandboxed and other files carry no policy', async () => {
    const shellPolicy =
      "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' vscode-webview: vscode-file://vscode-app";
    expect((await serve('ok-app://localhost/acme/handbook')).policy).toBe(shellPolicy);
    expect((await serve('ok-app://localhost/index.html')).policy).toBe(shellPolicy);
    expect((await serve('ok-app://localhost/INDEX.HTML')).policy).toBe(shellPolicy);
    expect((await serve('ok-app://localhost/%49nDeX.HtMl')).policy).toBe(shellPolicy);
    expect((await serve('ok-app://localhost/uninstall.html')).policy).toBe(shellPolicy);
    expect((await serve('ok-app://localhost/assets/preview-frame.html')).policy).toBe(
      "sandbox allow-scripts; frame-ancestors 'self'",
    );
    expect((await serve('ok-app://localhost/assets/app.js')).policy).toBeNull();
  });
});
