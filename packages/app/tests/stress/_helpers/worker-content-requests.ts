import { readFileSync } from 'node:fs';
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
const ResponsePath = z.object({ path: z.string().min(1) });
const ItemPath = z.object({ path: z.string().min(1) });
const ActionAnswer = z.object({
  document: ItemPath.optional(),
  folder: ItemPath.optional(),
  asset: ItemPath.optional(),
  moved: z.array(z.object({ fromPath: z.string().min(1), file: ItemPath })).optional(),
  created: z.array(ItemPath).optional(),
});
const ServerRequestRecord = z.object({
  id: z.string(),
  method: z.string(),
  path: z.string(),
  before: z.array(z.string()).nullable(),
  error: z.string().optional(),
});
const ServerAnswerRecord = z.object({
  id: z.string(),
  stored: z.string().nullable(),
  error: z.string().optional(),
});
const REQUEST_ID_HEADER = 'x-request-id';
const FILE_ACTION_BY_ID = /^(documents|folders|assets)\/[^/]+\/(move|duplicate)$/;
type MutationKind = 'page' | 'path' | 'action';
type Failure = { readonly method: string; readonly url: string; readonly error: unknown };
type CreditWindow = {
  readonly before: ReadonlySet<string>;
  readonly after: ReadonlySet<string> | undefined;
};
type BrowserPageCreate = {
  readonly requestId: string;
  readonly credit: CreditWindow;
  readonly method: string;
  readonly url: string;
};

function json(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function workerContentRequestLog(contentDir: string): string {
  return `${contentDir}.requests.jsonl`;
}

export function observeWorkerContentRequests({
  baseURL,
  browser,
  tracker,
  serverRequestLog,
}: {
  baseURL: string;
  browser: Pick<Browser, 'contexts' | 'newContext'>;
  tracker: WorkerContentTracker;
  serverRequestLog: string;
}) {
  const pending: Promise<void>[] = [];
  const browserPageCreates: BrowserPageCreate[] = [];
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
    if (path === 'documents') return 'page';
    if (path === 'folders') return 'path';
    if (FILE_ACTION_BY_ID.test(path)) return 'action';
    if (
      path.startsWith('/api/skill/') ||
      path === 'files/import' ||
      /^documents\/[^/]+\/(undo|versions\/[^/]+\/restore)$/.test(path) ||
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

  function serverRecords(requestId: string): Record<string, unknown>[] {
    const mention = JSON.stringify(requestId);
    return readFileSync(serverRequestLog, 'utf-8')
      .split('\n')
      .filter((line) => line.includes(mention))
      .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)))
      .filter((record) => record.id === requestId);
  }

  function serverStoredPath(requestId: string): string {
    const answers = serverRecords(requestId)
      .filter((record) => 'stored' in record)
      .map((record) => ServerAnswerRecord.parse(record));
    const [answer] = answers;
    if (answer === undefined || answers.length > 1)
      throw new Error(
        `the worker server recorded ${answers.length} answers for request ${requestId}`,
      );
    if (answer.stored === null)
      throw new Error(
        `the worker server answered request ${requestId} without a stored document path${answer.error === undefined ? '' : `: ${answer.error}`}`,
      );
    return answer.stored;
  }

  function settleBrowserPageCreates(): void {
    for (const create of browserPageCreates.splice(0)) {
      try {
        tracker.createdPage(serverStoredPath(create.requestId), create.credit.before);
      } catch (error: unknown) {
        failure(create.method, create.url, error);
      }
    }
  }

  function serverSnapshot(
    requestId: string | undefined,
    method: string,
    url: string,
  ): ReadonlySet<string> | undefined {
    try {
      if (requestId === undefined)
        throw new Error(`the response carried no ${REQUEST_ID_HEADER} header`);
      const records = serverRecords(requestId)
        .filter((record) => 'method' in record)
        .map((record) => ServerRequestRecord.parse(record));
      const [record] = records;
      if (record === undefined || records.length > 1)
        throw new Error(
          `the worker server recorded ${records.length} requests with id ${requestId}`,
        );
      const path = new URL(url, baseURL).pathname;
      if (record.method !== method.toUpperCase() || record.path !== path)
        throw new Error(
          `the worker server recorded request ${requestId} as ${record.method} ${record.path}`,
        );
      if (record.before === null)
        throw new Error(
          `the worker server could not inventory request ${requestId}: ${record.error ?? 'no reason recorded'}`,
        );
      return new Set(record.before);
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
    return { before, after: snapshot(method, url) };
  }

  function pageCredit(before: ReadonlySet<string> | undefined): CreditWindow | undefined {
    return before === undefined ? undefined : { before, after: undefined };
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
      const request = CreateBody.safeParse(requestBody);
      if (kind === 'page' && request.success) {
        if (credit === undefined) return;
        const stored = ActionAnswer.safeParse(responseBody).data?.document?.path;
        if (stored === undefined)
          throw new Error(
            `the create of ${request.data.path} answered without the stored document path`,
          );
        tracker.createdPage(stored, credit.before);
        return;
      }
      if (credit?.after !== undefined) tracker.allowNewPaths(credit.before, credit.after);
      const responsePath = ResponsePath.safeParse(responseBody);
      if (kind === 'path' && responsePath.success) tracker.createdPath(responsePath.data.path);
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
        const credit = kind === 'page' ? pageCredit(before) : creditOf(before, method, url);
        const body =
          options?.data ?? (typeof urlOrRequest === 'string' ? undefined : urlOrRequest.postData());
        let responseBody: unknown;
        try {
          responseBody = json(await response.text());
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
      if (kind === undefined || kind === 'page') return;
      const before = snapshot(request.method(), request.url());
      if (before !== undefined) snapshots.set(request, before);
    };
    const onResponse = (response: BrowserResponse): void => {
      const request = response.request();
      const kind = mutation(request.url(), request.method());
      const before = snapshots.get(request);
      snapshots.delete(request);
      if (!response.ok() || kind === undefined) return;
      if (kind === 'page') {
        if (!CreateBody.safeParse(requestBodyOf(request)).success) return;
        const requestId = response.headers()[REQUEST_ID_HEADER];
        const credit = pageCredit(serverSnapshot(requestId, request.method(), request.url()));
        if (credit !== undefined && requestId !== undefined)
          browserPageCreates.push({
            requestId,
            credit,
            method: request.method(),
            url: request.url(),
          });
        return;
      }
      const credit = creditOf(before, request.method(), request.url());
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
      settleBrowserPageCreates();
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
      if (kind === 'page') {
        let answer: string | undefined;
        try {
          answer = await response.clone().text();
        } catch (error: unknown) {
          failure(method, url, error);
        }
        record(kind, json(body), json(answer), pageCredit(before), method, url);
      } else {
        const credit = creditOf(before, method, url);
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
      settleBrowserPageCreates();
    },
  };
}
