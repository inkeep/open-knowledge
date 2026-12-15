import type {
  APIRequestContext,
  Browser,
  BrowserContext,
  Request as BrowserRequest,
  Response as BrowserResponse,
} from '@playwright/test';
import { z } from 'zod';
import type { WorkerContentTracker } from './worker-content-guard.ts';

const CreateBody = z.object({ path: z.string().min(1) });
const MovedPath = z.object({ fromPath: z.string().min(1), toPath: z.string().min(1) });
const ResponsePath = z.object({ path: z.string().min(1) });
const ItemPath = z.object({ path: z.string().min(1) });
const ActionAnswer = z.object({
  document: ItemPath.optional(),
  folder: ItemPath.optional(),
  asset: ItemPath.optional(),
  moved: z.array(z.object({ fromPath: z.string().min(1), file: ItemPath })).optional(),
  created: z.array(ItemPath).optional(),
});
const FILE_ACTION_BY_ID = /^(documents|folders|assets)\/[^/]+\/(move|duplicate)$/;
type MutationKind = 'page' | 'path' | 'move' | 'copy' | 'action';
type Failure = { readonly method: string; readonly url: string; readonly error: unknown };
type CreditWindow = { readonly before: ReadonlySet<string>; readonly after: ReadonlySet<string> };

function json(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function observeWorkerContentRequests({
  baseURL,
  browser,
  tracker,
}: {
  baseURL: string;
  browser: Browser;
  tracker: WorkerContentTracker;
}) {
  const pending: Promise<void>[] = [];
  const failures: Failure[] = [];
  const contexts = new Map<
    BrowserContext,
    {
      readonly request: (request: BrowserRequest) => void;
      readonly response: (response: BrowserResponse) => void;
    }
  >();
  const contextClosers = new Map<BrowserContext, BrowserContext['close']>();
  const requestContexts = new Map<APIRequestContext, APIRequestContext['fetch']>();
  const origin = new URL(baseURL).origin;

  function mutation(url: string, method: string): MutationKind | undefined {
    let parsed: URL;
    try {
      parsed = new URL(url, baseURL);
    } catch {
      return undefined;
    }
    const normalizedMethod = method.toUpperCase();
    const path = parsed.pathname.replace(/^\/v1\/brains\/[^/]+\//, '');
    const uploadDiscard = normalizedMethod === 'DELETE' && path.startsWith('uploads/');
    if (
      parsed.origin !== origin ||
      (!['PATCH', 'POST', 'PUT'].includes(normalizedMethod) && !uploadDiscard)
    )
      return undefined;
    if (path === '/api/create-page' || path === 'documents') return 'page';
    if (path === '/api/create-folder' || path === 'folders') return 'path';
    if (FILE_ACTION_BY_ID.test(path)) return 'action';
    if (path === '/api/rename-path') return 'move';
    if (path === '/api/duplicate-path') return 'copy';
    if (
      path === '/api/agent-undo' ||
      path === '/api/rollback' ||
      path.startsWith('/api/skill/') ||
      path === 'files/import' ||
      /^documents\/[^/]+\/versions\/[^/]+\/restore$/.test(path) ||
      path.startsWith('trash/') ||
      path.startsWith('uploads/') ||
      path.startsWith('skills/')
    )
      return 'path';
    return undefined;
  }

  function failure(method: string, url: string, error: unknown): void {
    failures.push({ method, url, error });
  }

  function snapshot(method: string, url: string): ReadonlySet<string> | undefined {
    try {
      return tracker.snapshot();
    } catch (error: unknown) {
      failure(method, url, error);
      return undefined;
    }
  }

  function creditOf(
    before: ReadonlySet<string> | undefined,
    method: string,
    url: string,
  ): CreditWindow | undefined {
    if (before === undefined) return undefined;
    const after = snapshot(method, url);
    return after === undefined ? undefined : { before, after };
  }

  function record(
    kind: MutationKind,
    requestBody: unknown,
    responseBody: unknown,
    credit: CreditWindow | undefined,
    method: string,
    url: string,
  ): void {
    try {
      if (credit !== undefined) tracker.allowNewPaths(credit.before, credit.after);
      const request = CreateBody.safeParse(requestBody);
      const responsePath = ResponsePath.safeParse(responseBody);
      if (kind === 'page' && request.success) tracker.createdPage(request.data.path);
      if (kind === 'path' && responsePath.success) tracker.createdPath(responsePath.data.path);
      if (kind === 'copy' && request.success && responsePath.success)
        tracker.copiedPath(request.data.path, responsePath.data.path);
      const moved = MovedPath.safeParse(requestBody);
      if (kind === 'move' && moved.success)
        tracker.copiedPath(moved.data.fromPath, moved.data.toPath);
      const answer = ActionAnswer.safeParse(responseBody);
      if ((kind === 'action' || kind === 'path') && answer.success) {
        for (const item of [answer.data.document, answer.data.folder, answer.data.asset])
          if (item !== undefined) tracker.createdPath(item.path);
        for (const { fromPath, file } of answer.data.moved ?? [])
          tracker.copiedPath(fromPath, file.path);
        for (const item of answer.data.created ?? []) tracker.createdPath(item.path);
      }
    } catch (error: unknown) {
      failure(method, url, error);
    }
  }

  function requestBodyOf(request: BrowserRequest): unknown {
    return json(request.postData() ?? undefined);
  }

  function watchRequestContext(context: APIRequestContext): void {
    if (requestContexts.has(context)) return;
    requestContexts.set(context, context.fetch);
    const fetch = context.fetch.bind(context);
    context.fetch = async <T>(
      ...[urlOrRequest, options]: Parameters<APIRequestContext['fetch']>
    ) => {
      const url = typeof urlOrRequest === 'string' ? urlOrRequest : urlOrRequest.url();
      const method =
        options?.method ?? (typeof urlOrRequest === 'string' ? 'GET' : urlOrRequest.method());
      const kind = mutation(url, method);
      const before = kind === undefined ? undefined : snapshot(method, url);
      const response = await fetch<T>(urlOrRequest, options);
      if (response.ok() && kind !== undefined) {
        const credit = creditOf(before, method, url);
        const body =
          options?.data ?? (typeof urlOrRequest === 'string' ? undefined : urlOrRequest.postData());
        let responseBody: unknown;
        try {
          responseBody = kind === 'page' ? undefined : json(await response.text());
        } catch (error: unknown) {
          failure(method, url, error);
        }
        record(
          kind,
          typeof body === 'string' ? json(body) : body,
          responseBody,
          credit,
          method,
          url,
        );
      }
      return response;
    };
  }

  function watchContext(context: BrowserContext): void {
    if (contexts.has(context)) return;
    const snapshots = new Map<BrowserRequest, ReadonlySet<string>>();
    const onRequest = (request: BrowserRequest): void => {
      const kind = mutation(request.url(), request.method());
      if (kind === undefined) return;
      const before = snapshot(request.method(), request.url());
      if (before !== undefined) snapshots.set(request, before);
    };
    const onResponse = (response: BrowserResponse): void => {
      const request = response.request();
      const kind = mutation(request.url(), request.method());
      const before = snapshots.get(request);
      snapshots.delete(request);
      if (!response.ok() || kind === undefined) return;
      const credit = creditOf(before, request.method(), request.url());
      if (kind === 'page') {
        record(kind, requestBodyOf(request), undefined, credit, request.method(), request.url());
        return;
      }
      pending.push(
        response
          .text()
          .then((body) => {
            record(
              kind,
              requestBodyOf(request),
              json(body),
              credit,
              request.method(),
              request.url(),
            );
          })
          .catch((error: unknown) => {
            failure(request.method(), request.url(), error);
            record(
              kind,
              requestBodyOf(request),
              undefined,
              credit,
              request.method(),
              request.url(),
            );
          }),
      );
    };
    context.on('request', onRequest);
    context.on('response', onResponse);
    contexts.set(context, { request: onRequest, response: onResponse });
    const close = context.close;
    contextClosers.set(context, close);
    context.close = async (options) => {
      await Promise.all(pending);
      return close.call(context, options);
    };
    watchRequestContext(context.request);
  }

  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const kind = mutation(url, method);
    const before = kind === undefined ? undefined : snapshot(method, url);
    const body =
      kind === undefined || kind === 'path'
        ? undefined
        : await new Request(input instanceof Request ? input.clone() : input, init).text();
    const response = await fetch(input, init);
    if (response.ok && kind !== undefined) {
      const credit = creditOf(before, method, url);
      if (kind === 'page') {
        record(kind, json(body), undefined, credit, method, url);
      } else {
        pending.push(
          response
            .clone()
            .text()
            .then((text) => record(kind, json(body), json(text), credit, method, url))
            .catch((error: unknown) => {
              failure(method, url, error);
              record(kind, json(body), undefined, credit, method, url);
            }),
        );
      }
    }
    return response;
  };
  const newContext = browser.newContext;
  browser.newContext = async (options) => {
    const context = await newContext.call(browser, options);
    watchContext(context);
    return context;
  };
  for (const context of browser.contexts()) watchContext(context);

  return {
    watchRequestContext,
    failures: () => failures.map(({ method, url, error }) => `${method} ${url}: ${String(error)}`),
    async dispose(): Promise<void> {
      globalThis.fetch = fetch;
      browser.newContext = newContext;
      for (const [context, listeners] of contexts) {
        context.off('request', listeners.request);
        context.off('response', listeners.response);
      }
      for (const [context, close] of contextClosers) context.close = close;
      for (const [context, originalFetch] of requestContexts) context.fetch = originalFetch;
      await Promise.all(pending);
    },
  };
}
