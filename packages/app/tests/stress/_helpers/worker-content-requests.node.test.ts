import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext } from '@playwright/test';
import { afterEach, expect, test, vi } from 'vitest';
import { trackWorkerContent } from './worker-content-guard.ts';
import {
  observeWorkerContentRequests,
  workerContentRequestLog,
} from './worker-content-requests.ts';

const baseURL = 'http://127.0.0.1:9';
const noBrowserContexts = {
  contexts: () => [],
  newContext: () => Promise.reject(new Error('this test opens no browser context')),
};
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  vi.unstubAllGlobals();
  if (failures.length > 0) throw new AggregateError(failures, 'observer test cleanup failed');
});

function createdAnswer(path: string): Response {
  return Response.json({ document: { path } }, { status: 201 });
}

function contentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-worker-content-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a page published during its create request leaves an earlier unowned parent charged', async () => {
  const dir = contentDir();
  const tracker = trackWorkerContent(dir);
  mkdirSync(join(dir, 'guard'));
  vi.stubGlobal('fetch', async () => {
    writeFileSync(join(dir, 'guard/page.md'), '');
    return createdAnswer('guard/page.md');
  });
  const observer = observeWorkerContentRequests({
    baseURL,
    browser: noBrowserContexts,
    tracker,
    serverRequestLog: serverRequestLogOf(dir),
  });
  cleanups.push(() => observer.dispose());

  const created = await fetch(`${baseURL}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'guard/page.md', content: '' }),
  });

  expect(created.status).toBe(201);
  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual(['guard']);
});

const documentsURL = `${baseURL}/v1/brains/local/documents`;

function browserWithContext() {
  const context = Object.assign(new EventEmitter(), {
    request: { fetch: () => Promise.reject(new Error('this test sends no API request')) },
    close: () => Promise.resolve(),
  });
  const browser = {
    contexts: () => [context as unknown as BrowserContext],
    newContext: () => Promise.reject(new Error('this test opens no other browser context')),
  } satisfies Pick<Browser, 'contexts' | 'newContext'>;
  function create(path: string, requestId: string, status = 201) {
    const request = {
      url: () => documentsURL,
      method: () => 'POST',
      postData: () => JSON.stringify({ path, content: '' }),
    };
    return {
      notifyRequest: () => context.emit('request', request),
      notifyResponse: () =>
        context.emit('response', {
          request: () => request,
          ok: () => status >= 200 && status < 300,
          headers: () => ({ 'x-request-id': requestId }),
          text: () => Promise.resolve(JSON.stringify({ document: { path } })),
        }),
    };
  }
  return { browser, create };
}

function serverRequestLogOf(dir: string): string {
  return workerContentRequestLog(dir);
}

function serverSawCreate(log: string, id: string, before: readonly string[]): void {
  appendFileSync(
    log,
    `${JSON.stringify({ id, method: 'POST', path: '/v1/brains/local/documents', before })}\n`,
  );
}

function serverAnswered(log: string, id: string, stored: string | null): void {
  appendFileSync(log, `${JSON.stringify({ id, stored })}\n`);
}

test('a browser page create notified after the server wrote it credits the server page', async () => {
  const dir = contentDir();
  const log = serverRequestLogOf(dir);
  cleanups.push(() => rmSync(log, { force: true }));
  const tracker = trackWorkerContent(dir);
  const { browser, create } = browserWithContext();
  const observer = observeWorkerContentRequests({
    baseURL,
    browser,
    tracker,
    serverRequestLog: log,
  });
  cleanups.push(() => observer.dispose());
  const page = create('guard/browser.md', 'browser-late');

  serverSawCreate(log, 'browser-late', []);
  serverAnswered(log, 'browser-late', 'guard/browser.md');
  mkdirSync(join(dir, 'guard'));
  writeFileSync(join(dir, 'guard/browser.md'), '');
  page.notifyRequest();
  page.notifyResponse();
  await observer.dispose();

  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual([]);
});

test('a browser page create over an earlier direct write leaves the direct write charged', async () => {
  const dir = contentDir();
  const log = serverRequestLogOf(dir);
  cleanups.push(() => rmSync(log, { force: true }));
  const tracker = trackWorkerContent(dir);
  const { browser, create } = browserWithContext();
  const observer = observeWorkerContentRequests({
    baseURL,
    browser,
    tracker,
    serverRequestLog: log,
  });
  cleanups.push(() => observer.dispose());
  const page = create('guard/browser.md', 'browser-over-direct');

  mkdirSync(join(dir, 'guard'));
  writeFileSync(join(dir, 'guard/browser.md'), '# Direct');
  serverSawCreate(log, 'browser-over-direct', ['guard', 'guard/browser.md']);
  serverAnswered(log, 'browser-over-direct', 'guard/browser.md');
  page.notifyRequest();
  page.notifyResponse();
  await observer.dispose();

  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual(['guard', 'guard/browser.md']);
});

test('a browser page create whose request id the server saw twice is not credited and is reported', async () => {
  const dir = contentDir();
  const log = serverRequestLogOf(dir);
  cleanups.push(() => rmSync(log, { force: true }));
  const tracker = trackWorkerContent(dir);
  const { browser, create } = browserWithContext();
  const observer = observeWorkerContentRequests({
    baseURL,
    browser,
    tracker,
    serverRequestLog: log,
  });
  cleanups.push(() => observer.dispose());
  const page = create('guard/browser.md', 'shared-id');

  serverSawCreate(log, 'shared-id', []);
  serverSawCreate(log, 'shared-id', []);
  mkdirSync(join(dir, 'guard'));
  writeFileSync(join(dir, 'guard/browser.md'), '');
  page.notifyRequest();
  page.notifyResponse();
  await observer.dispose();

  expect(observer.failures()).toEqual([
    `POST ${documentsURL}: Error: the worker server recorded 2 requests with id shared-id`,
  ]);
  expect(tracker.check().leftovers).toEqual(['guard', 'guard/browser.md']);
});

test('a direct write by an independent writer during a page create stays charged', async () => {
  const dir = contentDir();
  const tracker = trackWorkerContent(dir);
  vi.stubGlobal('fetch', async () => {
    mkdirSync(join(dir, 'guard'));
    writeFileSync(join(dir, 'guard/page.md'), '');
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other/direct.md'), '# Independent writer');
    return createdAnswer('guard/page.md');
  });
  const observer = observeWorkerContentRequests({
    baseURL,
    browser: noBrowserContexts,
    tracker,
    serverRequestLog: serverRequestLogOf(dir),
  });
  cleanups.push(() => observer.dispose());

  const created = await fetch(documentsURL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'guard/page.md', content: '' }),
  });

  expect(created.status).toBe(201);
  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual(['other', 'other/direct.md']);
});

test('a strict create of a bare text name credits the exact stored file', async () => {
  const dir = contentDir();
  const tracker = trackWorkerContent(dir);
  vi.stubGlobal('fetch', async () => {
    mkdirSync(join(dir, 'tools'));
    writeFileSync(join(dir, 'tools/Makefile'), '');
    return createdAnswer('tools/Makefile');
  });
  const observer = observeWorkerContentRequests({
    baseURL,
    browser: noBrowserContexts,
    tracker,
    serverRequestLog: serverRequestLogOf(dir),
  });
  cleanups.push(() => observer.dispose());

  const created = await fetch(documentsURL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'tools/Makefile', content: '' }),
  });

  expect(created.status).toBe(201);
  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual([]);
});

test('a create of a bare text name leaves an independent Markdown sibling charged', async () => {
  const dir = contentDir();
  const tracker = trackWorkerContent(dir);
  vi.stubGlobal('fetch', async () => {
    mkdirSync(join(dir, 'tools'));
    writeFileSync(join(dir, 'tools/Makefile'), '');
    writeFileSync(join(dir, 'tools/Makefile.md'), '# Independent writer');
    return createdAnswer('tools/Makefile');
  });
  const observer = observeWorkerContentRequests({
    baseURL,
    browser: noBrowserContexts,
    tracker,
    serverRequestLog: serverRequestLogOf(dir),
  });
  cleanups.push(() => observer.dispose());

  const answer = await fetch(documentsURL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'tools/Makefile', content: '' }),
  });
  await observer.dispose();

  expect(answer.status).toBe(201);
  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual(['tools/Makefile.md']);
});

test('a create the server stores under another path credits the stored page when it lands late', async () => {
  const dir = contentDir();
  const tracker = trackWorkerContent(dir);
  vi.stubGlobal('fetch', async () => createdAnswer('real/shot.md'));
  const observer = observeWorkerContentRequests({
    baseURL,
    browser: noBrowserContexts,
    tracker,
    serverRequestLog: serverRequestLogOf(dir),
  });
  cleanups.push(() => observer.dispose());

  const answer = await fetch(documentsURL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'linked/shot', content: '' }),
  });
  await observer.dispose();
  mkdirSync(join(dir, 'real'));
  writeFileSync(join(dir, 'real/shot.md'), '');

  expect(answer.status).toBe(201);
  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual([]);
});

test('a browser create of a bare text name leaves an independent Markdown sibling charged', async () => {
  const dir = contentDir();
  const log = serverRequestLogOf(dir);
  cleanups.push(() => rmSync(log, { force: true }));
  const tracker = trackWorkerContent(dir);
  const { browser, create } = browserWithContext();
  const observer = observeWorkerContentRequests({
    baseURL,
    browser,
    tracker,
    serverRequestLog: log,
  });
  cleanups.push(() => observer.dispose());
  const page = create('tools/Makefile', 'browser-bare-name');

  serverSawCreate(log, 'browser-bare-name', []);
  serverAnswered(log, 'browser-bare-name', 'tools/Makefile');
  page.notifyRequest();
  page.notifyResponse();
  await observer.dispose();
  mkdirSync(join(dir, 'tools'));
  writeFileSync(join(dir, 'tools/Makefile'), '');
  writeFileSync(join(dir, 'tools/Makefile.md'), '# Independent writer');

  expect(observer.failures()).toEqual([]);
  expect(tracker.check().leftovers).toEqual(['tools/Makefile.md']);
});

test('a browser page create the server has not answered by teardown is reported and not credited', async () => {
  const dir = contentDir();
  const log = serverRequestLogOf(dir);
  cleanups.push(() => rmSync(log, { force: true }));
  const tracker = trackWorkerContent(dir);
  const { browser, create } = browserWithContext();
  const observer = observeWorkerContentRequests({
    baseURL,
    browser,
    tracker,
    serverRequestLog: log,
  });
  cleanups.push(() => observer.dispose());
  const page = create('guard/browser.md', 'browser-unanswered');

  serverSawCreate(log, 'browser-unanswered', []);
  page.notifyRequest();
  page.notifyResponse();
  mkdirSync(join(dir, 'guard'));
  writeFileSync(join(dir, 'guard/browser.md'), '');
  await observer.dispose();

  expect(observer.failures()).toEqual([
    `POST ${documentsURL}: Error: the worker server recorded 0 answers for request browser-unanswered`,
  ]);
  expect(tracker.check().leftovers).toEqual(['guard', 'guard/browser.md']);
});
