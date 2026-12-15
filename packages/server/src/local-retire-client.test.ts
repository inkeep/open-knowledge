import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INSTANCE_SECRET_HEADER } from '@inkeep/openknowledge-core/local-api';
import { describe, expect, onTestFinished, test } from 'vitest';
import { writeShutdownReceipt } from './local-retire.ts';
import { type RetireDeps, retireLocalServer } from './local-retire-client.ts';

const LOCK_DIR = '/work/notes/.openknowledge/local';

function rig(options: {
  readonly lock?: boolean;
  readonly secret?: string | null;
  readonly status?: number;
  readonly receipt?: string;
  readonly receiptAfterPolls?: number;
  readonly answerMs?: number;
}) {
  let locked = options.lock ?? true;
  let polls = 0;
  const requests: { url: string; headers: Headers }[] = [];
  const removed: string[] = [];
  let time = 0;
  const deps: RetireDeps = {
    readLock: () => (locked ? { port: 4321 } : null),
    readFile: (path) => {
      if (path.endsWith('retire.secret'))
        return options.secret === undefined ? 's3cret\n' : options.secret;
      if (requests.length === 0) return '{"clean":true,"phaseErrors":[],"at":"stale"}';
      polls++;
      if (polls < (options.receiptAfterPolls ?? 1)) return null;
      locked = false;
      return (
        options.receipt ??
        '{"version":1,"clean":true,"phaseErrors":[],"reason":"retire","at":"now"}'
      );
    },
    removeFile: (path) => {
      removed.push(path);
    },
    fetch: async (url, init) => {
      requests.push({ url, headers: new Headers(init.headers) });
      time += options.answerMs ?? 0;
      const status = options.status ?? 200;
      return status === 200 ? Response.json({ accepted: true }) : new Response(null, { status });
    },
    sleep: async (ms) => {
      time += ms;
    },
    now: () => time,
  };
  return { deps, requests, removed };
}

describe('retireLocalServer', () => {
  test.each([
    {
      name: 'retires after a late final poll',
      receipt: true,
      release: true,
      late: true,
      kind: 'retired',
    },
    {
      name: 'retires after an on-time poll',
      receipt: true,
      release: true,
      late: false,
      kind: 'retired',
    },
    {
      name: 'times out while a lock remains',
      receipt: true,
      release: false,
      late: true,
      kind: 'timeout',
    },
    {
      name: 'times out without a receipt',
      receipt: false,
      release: true,
      late: true,
      kind: 'timeout',
    },
  ])('$name', async ({ receipt, release, late, kind }) => {
    const directory = mkdtempSync(join(tmpdir(), 'ok-retire-final-poll-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const lockPath = join(directory, 'server.lock');
    const receiptPath = join(directory, 'shutdown-receipt.json');
    writeFileSync(lockPath, 'held');
    writeFileSync(join(directory, 'retire.secret'), 'synthetic-retire-secret');
    const timeoutMs = 13_000;
    let time = 0;
    let resumed = false;
    const outcome = await retireLocalServer(
      directory,
      {
        readLock: () => (existsSync(lockPath) ? { port: 4321 } : null),
        readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
        removeFile: (path) => rmSync(path, { force: true }),
        fetch: async () => Response.json({ accepted: true }),
        now: () => time,
        sleep: async (interval) => {
          expect(resumed).toBe(false);
          expect(existsSync(lockPath)).toBe(true);
          expect(existsSync(receiptPath)).toBe(false);
          if (receipt) await writeShutdownReceipt(directory, { phaseErrors: [] });
          if (release) rmSync(lockPath);
          time = late ? timeoutMs + interval : interval;
          resumed = true;
        },
      },
      { timeoutMs },
    );
    expect(resumed).toBe(true);
    expect(existsSync(receiptPath)).toBe(receipt);
    expect(existsSync(lockPath)).toBe(!release);
    expect(outcome.kind).toBe(kind);
  });

  test('posts the secret to the loopback server and waits for a fresh receipt', async () => {
    const { deps, requests, removed } = rig({ receiptAfterPolls: 3 });
    expect(await retireLocalServer(LOCK_DIR, deps)).toEqual({
      kind: 'retired',
      clean: true,
      phaseErrors: [],
    });
    expect(removed).toEqual([`${LOCK_DIR}/shutdown-receipt.json`]);
    expect(requests[0]?.url).toBe('http://127.0.0.1:4321/v1/local/server/retire');
    expect(requests[0]?.headers.get('openknowledge-retire-secret')).toBe('s3cret');
  });

  test('reports the initial retire target rather than a later lock holder', async () => {
    const { deps } = rig({});
    let reads = 0;
    const outcome = await retireLocalServer(LOCK_DIR, {
      ...deps,
      readLock: () => {
        reads++;
        if (reads === 1) return { port: 4321, pid: 111 };
        if (reads === 2) return { port: 4322, pid: 222 };
        return null;
      },
    });
    expect(outcome).toEqual({
      kind: 'retired',
      clean: true,
      phaseErrors: [],
      targetPid: 111,
    });
    expect(reads).toBe(3);
  });

  test('reports an unclean shutdown', async () => {
    const { deps } = rig({
      receipt: '{"version":1,"clean":false,"phaseErrors":["persistence"],"at":"now"}',
    });
    expect(await retireLocalServer(LOCK_DIR, deps)).toEqual({
      kind: 'retired',
      clean: false,
      phaseErrors: ['persistence'],
    });
  });

  test('treats a missing server as already stopped and refuses without a secret', async () => {
    expect(await retireLocalServer(LOCK_DIR, rig({ lock: false }).deps)).toEqual({
      kind: 'not-running',
    });
    expect((await retireLocalServer(LOCK_DIR, rig({ secret: null }).deps)).kind).toBe('refused');
    expect((await retireLocalServer(LOCK_DIR, rig({ status: 403 }).deps)).kind).toBe('refused');
  });

  test('says whether a refused stop was never sent, went unanswered or was turned down', async () => {
    const noSecret = rig({ secret: null });
    expect(await retireLocalServer(LOCK_DIR, noSecret.deps)).toMatchObject({
      kind: 'refused',
      reason: 'not-asked',
    });
    expect(noSecret.requests).toEqual([]);
    const unanswered = rig({});
    expect(
      await retireLocalServer(LOCK_DIR, {
        ...unanswered.deps,
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    ).toMatchObject({ kind: 'refused', reason: 'no-answer' });
    expect(await retireLocalServer(LOCK_DIR, rig({ status: 403 }).deps)).toMatchObject({
      kind: 'refused',
      reason: 'rejected',
      message: 'The brain server refused to stop (HTTP 403).',
    });
  });

  test('a lock port that redirects is refused, and the secret never leaves it', async () => {
    async function listening(
      handle: (path: string, headers: IncomingHttpHeaders, res: ServerResponse) => void,
    ): Promise<number> {
      const listener = createServer((req, res) => {
        req.resume();
        handle(req.url ?? '', req.headers, res);
      });
      await new Promise<void>((resolveListen) => listener.listen(0, '127.0.0.1', resolveListen));
      onTestFinished(
        () =>
          new Promise<void>((resolveClose) => {
            listener.closeAllConnections();
            listener.close(() => resolveClose());
          }),
      );
      return (listener.address() as AddressInfo).port;
    }
    const reachedOffPort: { path: string; secret: string | string[] | undefined }[] = [];
    const offPort = await listening((path, headers, res) => {
      reachedOffPort.push({ path, secret: headers[INSTANCE_SECRET_HEADER] });
      res.writeHead(200).end();
    });
    const lockPort = await listening((path, _headers, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${offPort}${path}` }).end();
    });
    const { deps } = rig({});

    const outcome = await retireLocalServer(LOCK_DIR, {
      ...deps,
      readLock: () => ({ port: lockPort }),
      fetch: (url, init) => fetch(url, init),
    });

    expect(reachedOffPort).toEqual([]);
    expect(outcome).toEqual({
      kind: 'refused',
      reason: 'rejected',
      message: 'The brain server refused to stop (HTTP 307).',
    });
  });

  test('times out when the server never finishes', async () => {
    const { deps } = rig({ receiptAfterPolls: Number.POSITIVE_INFINITY });
    expect(await retireLocalServer(LOCK_DIR, deps, { timeoutMs: 2_000 })).toEqual({
      kind: 'timeout',
    });
  });

  test('a deadline covers the answer and the receipt wait together', async () => {
    const { deps } = rig({ receiptAfterPolls: Number.POSITIVE_INFINITY, answerMs: 4_000 });
    expect(await retireLocalServer(LOCK_DIR, deps, { deadlineAt: 5_000 })).toEqual({
      kind: 'timeout',
    });
    expect(deps.now()).toBeLessThanOrEqual(5_250);
  });
});
