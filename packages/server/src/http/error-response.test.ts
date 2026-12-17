import type { ServerResponse } from 'node:http';
import { WebsiteSkillPolicyError } from '@inkeep/openknowledge-core';
import { describe, expect, test, vi } from 'vitest';
import { SymlinkEscapeError, SymlinkLoopError } from '../fs-safety.ts';
import { loggerFactory } from '../logger.ts';
import { errorResponse } from './error-response.ts';

function isObjLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function makeMockRes(
  opts: { headersSent?: boolean; writableEnded?: boolean; destroyed?: boolean } = {},
) {
  const writeHeadCalls: Array<{ status: number; headers: Record<string, string> }> = [];
  const endCalls: string[] = [];
  const res = {
    req: { headers: {} },
    headersSent: opts.headersSent ?? false,
    writableEnded: opts.writableEnded ?? false,
    destroyed: opts.destroyed ?? false,
    writeHead(status: number, headers: Record<string, string>) {
      writeHeadCalls.push({ status, headers });
      return res;
    },
    end(body: string) {
      endCalls.push(body);
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, writeHeadCalls, endCalls };
}

describe('errorResponse — defense-in-depth branches', () => {
  test.each([400, 500, 502] as const)(
    'website policy refusals expose only their typed approval remedy from status %s',
    (status) => {
      const { res, writeHeadCalls, endCalls } = makeMockRes({});
      const message = 'Trust https://skills.corp.example in user global.yml.';
      errorResponse(res, status, 'urn:openknowledge:error:internal', 'Import failed.', {
        cause: new WebsiteSkillPolicyError(message),
      });
      expect(writeHeadCalls[0]?.status).toBe(400);
      expect(JSON.parse(endCalls[0] ?? '')).toMatchObject({
        status: 400,
        type: 'urn:openknowledge:error:url-not-allowed',
        title: message,
      });
    },
  );

  test('headersSent: true → writeHead never called (suppressed double-write)', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    errorSpy.mockClear();

    const { res, writeHeadCalls, endCalls } = makeMockRes({ headersSent: true });
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Anything.', {
      handler: 'test',
    });
    expect(writeHeadCalls.length).toBe(0);
    expect(endCalls.length).toBe(0);
    expect(errorSpy).toHaveBeenCalled();
    const event = errorSpy.mock.calls.find(
      ([arg]) => isObjLike(arg) && arg.event === 'api.error.double-write',
    );
    expect(event).toBeDefined();
  });

  test('writableEnded: true → writeHead never called (suppressed post-end double-write)', () => {
    const { res, writeHeadCalls, endCalls } = makeMockRes({ writableEnded: true });
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Anything.', {
      handler: 'test',
    });
    expect(writeHeadCalls.length).toBe(0);
    expect(endCalls.length).toBe(0);
  });

  test('a late 500 to a response its client closed records the status and logs its cause, writing nothing', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    errorSpy.mockClear();
    const cause = new Error('late failure');
    const { res, writeHeadCalls, endCalls } = makeMockRes({ destroyed: true });
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Anything.', {
      handler: 'test',
      cause,
    });
    expect(res.statusCode).toBe(500);
    expect(writeHeadCalls.length).toBe(0);
    expect(endCalls.length).toBe(0);
    expect(
      errorSpy.mock.calls
        .map(([arg]) => arg)
        .filter(isObjLike)
        .map(({ event, status, err }) => ({ event, status, err })),
    ).toEqual([{ event: 'api.error', status: 500, err: cause }]);
    errorSpy.mockRestore();
  });

  test('a late 4xx to a response its client closed records the status with no error or warning', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    const warnSpy = vi.spyOn(log, 'warn');
    errorSpy.mockClear();
    warnSpy.mockClear();
    const { res, writeHeadCalls } = makeMockRes({ destroyed: true });
    errorResponse(res, 404, 'urn:openknowledge:error:not-found', 'Not found.', { handler: 'test' });
    expect(res.statusCode).toBe(404);
    expect(writeHeadCalls.length).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  test('a second answer to a response its client closed is a double-write error', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    errorSpy.mockClear();
    const { res } = makeMockRes({ destroyed: true });
    errorResponse(res, 404, 'urn:openknowledge:error:not-found', 'Not found.', { handler: 'test' });
    errorResponse(res, 409, 'urn:openknowledge:error:document-in-conflict', 'Conflict.', {
      handler: 'test',
    });
    expect(res.statusCode).toBe(404);
    expect(
      errorSpy.mock.calls.filter(
        ([arg]) => isObjLike(arg) && arg.event === 'api.error.double-write',
      ),
    ).toHaveLength(1);
    errorSpy.mockRestore();
  });

  test('status-conditional log level: 4xx → log.warn, 5xx → log.error', () => {
    const log = loggerFactory.getLogger('http');
    const warnSpy = vi.spyOn(log, 'warn');
    const errorSpy = vi.spyOn(log, 'error');
    warnSpy.mockClear();
    errorSpy.mockClear();

    const ctx4xx = makeMockRes();
    errorResponse(ctx4xx.res, 404, 'urn:openknowledge:error:document-not-found', 'Not found.', {
      handler: 'test',
    });
    const warn4xx = warnSpy.mock.calls.find(
      ([arg]) => isObjLike(arg) && arg.event === 'api.error' && arg.status === 404,
    );
    expect(warn4xx).toBeDefined();

    warnSpy.mockClear();
    errorSpy.mockClear();

    const ctx5xx = makeMockRes();
    errorResponse(ctx5xx.res, 500, 'urn:openknowledge:error:internal', 'Bang.', {
      handler: 'test',
    });
    const error5xx = errorSpy.mock.calls.find(
      ([arg]) => isObjLike(arg) && arg.event === 'api.error' && arg.status === 500,
    );
    expect(error5xx).toBeDefined();
    const warn5xx = warnSpy.mock.calls.find(
      ([arg]) => isObjLike(arg) && arg.event === 'api.error' && arg.status === 500,
    );
    expect(warn5xx).toBeUndefined();
  });

  test('empty title (min(1) violation) → emits fallback urn:openknowledge:error:internal', () => {
    const { res, writeHeadCalls, endCalls } = makeMockRes();
    errorResponse(res, 500, 'urn:openknowledge:error:internal', '', {
      handler: 'test',
    });
    expect(writeHeadCalls.length).toBe(1);
    expect(writeHeadCalls[0].status).toBe(500);
    expect(writeHeadCalls[0].headers['Content-Type']).toBe('application/problem+json');
    expect(endCalls.length).toBe(1);
    const body = JSON.parse(endCalls[0]);
    expect(body.type).toBe('urn:openknowledge:error:internal');
    expect(body.title).toBe('Internal server error.');
    expect(body.status).toBe(500);
    expect(body).not.toHaveProperty('instance');
  });

  test('malformed envelope at 4xx: fallback overrides HTTP status to 500 for type/status coherence', () => {
    const { res, writeHeadCalls, endCalls } = makeMockRes();
    errorResponse(res, 404, 'urn:openknowledge:error:document-not-found', '', { handler: 'test' });
    expect(writeHeadCalls.length).toBe(1);
    expect(writeHeadCalls[0].status).toBe(500);
    const body = JSON.parse(endCalls[0]);
    expect(body.type).toBe('urn:openknowledge:error:internal');
    expect(body.status).toBe(500);
  });

  test('happy path: well-formed call writes single problem+json response', () => {
    const { res, writeHeadCalls, endCalls } = makeMockRes();
    errorResponse(res, 400, 'urn:openknowledge:error:invalid-request', 'Bad input.', {
      handler: 'test',
      detail: 'Field x is required.',
    });
    expect(writeHeadCalls.length).toBe(1);
    expect(writeHeadCalls[0].status).toBe(400);
    expect(writeHeadCalls[0].headers['Content-Type']).toBe('application/problem+json');
    expect(writeHeadCalls[0].headers['X-Content-Type-Options']).toBe('nosniff');
    const body = JSON.parse(endCalls[0]);
    expect(body.type).toBe('urn:openknowledge:error:invalid-request');
    expect(body.title).toBe('Bad input.');
    expect(body.detail).toBe('Field x is required.');
    expect(body.status).toBe(400);
    expect(body).not.toHaveProperty('instance');
  });

  test.each([
    [new SymlinkLoopError(), 'urn:openknowledge:error:symlink-loop'],
    [new SymlinkEscapeError('outside'), 'urn:openknowledge:error:path-escape'],
  ])('an unexpected link refusal answers 400 with its own type', (cause, type) => {
    const { res, writeHeadCalls, endCalls } = makeMockRes();
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Failed.', {
      handler: 'test',
      cause,
    });
    expect(writeHeadCalls[0].status).toBe(400);
    expect(JSON.parse(endCalls[0]).type).toBe(type);
  });

  test('cause carrying filesystem path does not leak to wire body — only detail surfaces', () => {
    const { res, writeHeadCalls, endCalls } = makeMockRes();
    const fsErr = new Error(
      "EACCES: permission denied, open '/Users/alice/secrets/api-keys.tmp.4432.99124'",
    );
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Failed to write file.', {
      handler: 'file-put',
      detail: 'WRITE_ERROR',
      cause: fsErr,
    });
    expect(writeHeadCalls.length).toBe(1);
    expect(writeHeadCalls[0].status).toBe(500);
    const body = JSON.parse(endCalls[0]);
    expect(body.detail).toBe('WRITE_ERROR');
    const wireSerialized = endCalls[0];
    expect(wireSerialized).not.toContain('/Users/alice/secrets');
    expect(wireSerialized).not.toContain('EACCES');
    expect(body).not.toHaveProperty('cause');
    expect(body).not.toHaveProperty('err');
  });

  test('extraHeaders cannot override security defaults (Content-Type, X-Content-Type-Options)', () => {
    const { res, writeHeadCalls } = makeMockRes();
    errorResponse(res, 405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
      handler: 'test',
      extraHeaders: {
        Allow: 'GET',
        'X-Content-Type-Options': 'sniff',
        'Content-Type': 'text/html',
      },
    });
    expect(writeHeadCalls.length).toBe(1);
    const headers = writeHeadCalls[0].headers;
    expect(headers['Content-Type']).toBe('application/problem+json');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers.Allow).toBe('GET');
  });

  test('case-variant header overrides cannot defeat security defaults', () => {
    const { res, writeHeadCalls } = makeMockRes();
    errorResponse(res, 405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
      handler: 'test',
      extraHeaders: {
        Allow: 'GET',
        'content-type': 'text/html',
        'x-content-type-options': 'sniff',
      },
    });
    expect(writeHeadCalls.length).toBe(1);
    const headers = writeHeadCalls[0].headers;
    expect(headers['Content-Type']).toBe('application/problem+json');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers.Allow).toBe('GET');
  });

  test('unserializable extensions (circular ref) → 500 problem+json fallback', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    errorSpy.mockClear();

    const { res, writeHeadCalls, endCalls } = makeMockRes();
    const circular: { self?: unknown } = {};
    circular.self = circular;
    errorResponse(
      res,
      409,
      'urn:openknowledge:error:document-already-exists',
      'Doc already exists.',
      {
        handler: 'test',
        extensions: { circular },
        extraHeaders: { Allow: 'GET, POST', 'Retry-After': '5' },
      },
    );

    expect(writeHeadCalls.length).toBe(1);
    expect(writeHeadCalls[0].status).toBe(500);
    expect(writeHeadCalls[0].headers['Content-Type']).toBe('application/problem+json');
    expect(writeHeadCalls[0].headers['X-Content-Type-Options']).toBe('nosniff');
    expect(writeHeadCalls[0].headers).not.toHaveProperty('Allow');
    expect(writeHeadCalls[0].headers).not.toHaveProperty('Retry-After');
    expect(endCalls.length).toBe(1);
    const body = JSON.parse(endCalls[0]);
    expect(body.type).toBe('urn:openknowledge:error:internal');
    expect(body.title).toBe('Internal server error.');
    expect(body.status).toBe(500);

    const unserializable = errorSpy.mock.calls.find((c) => {
      const arg0 = c[0];
      return isObjLike(arg0) && arg0.event === 'api.error.unserializable-body';
    });
    expect(unserializable).toBeDefined();
    const data = unserializable?.[0];
    if (!isObjLike(data)) throw new Error('unreachable');
    expect(data.bodyKeys).toEqual(expect.arrayContaining(['circular', 'type', 'title', 'status']));
    expect(data.handler).toBe('test');
    expect(data.originalStatus).toBe(409);

    errorSpy.mockRestore();
  });

  test('extension members merge with canonical body — caller cannot override type/title/status/detail', () => {
    const { res, endCalls } = makeMockRes();
    errorResponse(
      res,
      409,
      'urn:openknowledge:error:document-already-exists',
      'Doc already exists.',
      {
        handler: 'test',
        extensions: {
          colliding: [{ existing: 'a.md', incoming: 'A.md', to: 'A.md' }],
          type: 'urn:openknowledge:error:hostile-override' as unknown,
          title: 'Hostile title.' as unknown,
          status: 200 as unknown,
          detail: 'Attacker detail.' as unknown,
        } as Record<string, unknown> & {
          [K in 'type' | 'title' | 'status' | 'detail']?: never;
        },
      },
    );
    const body = JSON.parse(endCalls[0]);
    expect(body.type).toBe('urn:openknowledge:error:document-already-exists');
    expect(body.title).toBe('Doc already exists.');
    expect(body.status).toBe(409);
    expect(body.detail).toBeUndefined();
    expect(body.colliding).toEqual([{ existing: 'a.md', incoming: 'A.md', to: 'A.md' }]);
  });

  test('extension members reach the structured log line under one key they cannot escape', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    errorSpy.mockClear();

    const { res } = makeMockRes();
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Failed to resolve conflict.', {
      handler: 'resolve-conflict',
      detail: 'EISDIR',
      extensions: {
        file: 'notes/a.md',
        strategy: 'delete',
        handler: 'hostile-handler',
        event: 'forged.event',
        requestId: 'forged-request',
        err: 'forged-err',
        level: 'debug',
        time: 0,
        name: 'forged-logger',
        trace_id: 'FORGED-TRACE',
        span_id: 'FORGED-SPAN',
        msg: 'forged message',
        pid: -1,
        hostname: 'forged-host',
      },
    });

    const line = errorSpy.mock.calls.find(
      ([arg]) => isObjLike(arg) && arg.event === 'api.error' && arg.status === 500,
    )?.[0] as Record<string, unknown>;
    expect(line).toBeDefined();
    expect(line.extensions).toMatchObject({ file: 'notes/a.md', strategy: 'delete' });
    expect(line.handler).toBe('resolve-conflict');
    expect(line.event).toBe('api.error');
    expect(line.detail).toBe('EISDIR');
    expect(Object.keys(line).sort()).toEqual([
      'detail',
      'err',
      'event',
      'extensions',
      'handler',
      'requestId',
      'status',
      'type',
    ]);

    errorSpy.mockRestore();
  });

  test('answers and logs one request ID when nothing stamped the request first', () => {
    const log = loggerFactory.getLogger('http');
    const errorSpy = vi.spyOn(log, 'error');
    errorSpy.mockClear();
    const { res, writeHeadCalls } = makeMockRes();

    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Failed.', { handler: 'test' });

    const answered = writeHeadCalls[0]?.headers['x-request-id'];
    expect(answered).toMatch(/^[0-9a-f-]{36}$/);
    const line = errorSpy.mock.calls.find(
      ([arg]) => isObjLike(arg) && arg.event === 'api.error',
    )?.[0] as Record<string, unknown>;
    expect(line.requestId).toBe(answered);
    errorSpy.mockRestore();
  });

  test('the :(literal) pathspec marker is scrubbed from title and detail', () => {
    const { res, endCalls } = makeMockRes();
    errorResponse(
      res,
      500,
      'urn:openknowledge:error:storage-error',
      "Failed to read version abc123: fatal: pathspec ':(literal):colon.md' did not match any files",
      {
        handler: 'test',
        detail: "pathspec ':(literal)star*/SKILL.md' did not match",
      },
    );
    const body = JSON.parse(endCalls[0]);
    expect(body.title).not.toContain(':(literal)');
    expect(body.detail).not.toContain(':(literal)');
    expect(body.title).toContain("pathspec ':colon.md' did not match any files");
    expect(body.detail).toContain("pathspec 'star*/SKILL.md' did not match");
  });
});
