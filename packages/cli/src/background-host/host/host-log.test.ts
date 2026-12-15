import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { createStartupLog, openHostLog } from './host-log.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'startup-log-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { root, path: join(root, 'logs', 'background-host.log') };
}

test('startup checkpoints append without replacing retained history', () => {
  const { root, path } = fixture();
  mkdirSync(join(root, 'logs'));
  const previous = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
  writeFileSync(path, previous, { mode: 0o600 });
  const archive = 'retained earlier host log\n';
  writeFileSync(`${path}.1`, archive);
  const log = createStartupLog({ path, source: 'host' });
  log.checkpoint('host-enter');
  expect(readFileSync(`${path}.1`, 'utf8')).toBe(archive);
  const current = readFileSync(path);
  expect(current.subarray(0, previous.length).equals(previous)).toBe(true);
  const row = z
    .object({ source: z.literal('host'), phase: z.literal('host-enter') })
    .parse(JSON.parse(current.subarray(previous.length).toString('utf8')));
  expect(row.phase).toBe('host-enter');
});

test('a later rotation removes staging left by an interrupted rotation', () => {
  const { root, path } = fixture();
  mkdirSync(join(root, 'logs'));
  writeFileSync(path, Buffer.alloc(10 * 1024 * 1024 + 1, 'x'));
  const staging = `${path}.rotate-interrupted`;
  mkdirSync(staging);
  writeFileSync(join(staging, 'archive'), 'partial archive');
  const log = openHostLog(path);
  log.close();
  expect(existsSync(staging)).toBe(false);
});

test('an unavailable timing destination leaves launch timing callable', () => {
  const { root } = fixture();
  const blocked = join(root, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const clock = vi.spyOn(performance, 'now').mockReturnValue(25);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const log = createStartupLog({
    path: join(blocked, 'background-host.log'),
    source: 'cli-launch',
  });
  expect(log.checkpoint('launcher-enter')).toBe(25);
  expect(readFileSync(blocked, 'utf8')).toBe('not a directory');
});

test.for(['serial', 'overlapping'])(
  '%s startup writers preserve the previous host log',
  async (schedule, { signal }) => {
    const root = mkdtempSync(join(tmpdir(), 'startup-log-writers-'));
    const path = join(root, 'background-host.log');
    const cleanup: (() => Promise<void>)[] = [];
    onTestFinished(async () => {
      await Promise.all(cleanup.map((close) => close()));
      rmSync(root, { recursive: true, force: true });
    });
    const previous = Buffer.from(
      `${Array.from({ length: 80_000 }, (_, sequence) =>
        JSON.stringify({
          name: 'background-host',
          source: 'host',
          phase: 'host-state-ready',
          elapsedMs: sequence,
          phaseMs: 1,
          msg: `retained launch record ${sequence}`,
        }),
      ).join('\n')}\n`,
    );
    expect(previous.length).toBeGreaterThan(10 * 1024 * 1024);
    writeFileSync(path, previous);
    writeFileSync(`${path}.1`, 'older host log\n');

    function startWriter(mode: 'host' | 'held-host' | 'checkpoint') {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('./host-log-writer.test-helper.ts', import.meta.url)), mode, path],
        {
          cwd: root,
          env: { HOME: root, TMPDIR: root, TEMP: root, TMP: root },
          stdio: ['pipe', 'pipe', 'pipe'],
          signal,
          killSignal: 'SIGKILL',
        },
      );
      let stdout = '';
      let stderr = '';
      let error: Error | undefined;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (cause) => {
        error = cause;
      });
      const closed = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        error: Error | undefined;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        child.once('close', (code, signal) => resolve({ code, signal, error, stdout, stderr }));
      });
      cleanup.push(async () => {
        child.stdin.destroy();
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
        await closed;
      });
      const firstLine = Promise.withResolvers<string>();
      const lines = createInterface({ input: child.stdout });
      lines.once('line', firstLine.resolve);
      const first = Promise.race([
        firstLine.promise,
        closed.then((result) => {
          throw new Error(`Writer closed before its first event: ${JSON.stringify(result)}`);
        }),
      ]);
      return { child, closed, first };
    }

    const host = startWriter(schedule === 'overlapping' ? 'held-host' : 'host');
    const hostEvent = await host.first;
    if (schedule === 'overlapping') {
      expect(hostEvent).toBe('copy-paused');
      expect(readFileSync(path).equals(previous)).toBe(true);
    } else {
      expect(hostEvent).toBe('complete');
      expect(await host.closed).toMatchObject({ code: 0, signal: null, error: undefined });
    }

    const checkpoint = startWriter('checkpoint');
    expect(await checkpoint.first).toBe('complete');
    expect(await checkpoint.closed).toMatchObject({ code: 0, signal: null, error: undefined });
    const archiveBeforeRelease = readFileSync(`${path}.1`);
    expect(Buffer.concat([archiveBeforeRelease, readFileSync(path)]).includes(previous)).toBe(true);

    if (hostEvent === 'copy-paused') host.child.stdin.end('resume\n');
    expect(await host.closed).toMatchObject({ code: 0, signal: null, error: undefined });
    const archive = readFileSync(`${path}.1`);
    const live = readFileSync(path);
    const retained = Buffer.concat([archive, live]);
    const rows = retained.toString('utf8').trim().split('\n');
    const records = z
      .array(z.object({ source: z.string(), phase: z.string() }))
      .parse(rows.map((line) => JSON.parse(line)));
    expect(records).toContainEqual({ source: 'cli-launch', phase: 'launcher-enter' });
    expect(records).toContainEqual({ source: 'host', phase: 'host-log-open' });
    expect(
      retained.subarray(0, previous.length).length,
      `previous=${previous.length}, archive-before-release=${archiveBeforeRelease.length}, archive=${archive.length}, live=${live.length}, host-event=${hostEvent}`,
    ).toBe(previous.length);
    expect(createHash('sha256').update(retained.subarray(0, previous.length)).digest('hex')).toBe(
      createHash('sha256').update(previous).digest('hex'),
    );
  },
);

test('a failed archive copy preserves retained history and appending through the open descriptor', async ({
  signal,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'startup-log-copy-failure-'));
  const path = join(root, 'background-host.log');
  const held = join(root, 'held-background-host.log');
  const cleanup: (() => Promise<void>)[] = [];
  onTestFinished(async () => {
    await Promise.all(cleanup.map((close) => close()));
    rmSync(root, { recursive: true, force: true });
  });
  const previous = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
  const archive = 'retained earlier error context\n';
  writeFileSync(path, previous);
  writeFileSync(`${path}.1`, archive);
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./host-log-writer.test-helper.ts', import.meta.url)),
      'held-host',
      path,
    ],
    {
      cwd: root,
      env: { HOME: root, TMPDIR: root, TEMP: root, TMP: root },
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
      killSignal: 'SIGKILL',
    },
  );
  let stderr = '';
  let error: Error | undefined;
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', (cause) => {
    error = cause;
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    error: Error | undefined;
    stderr: string;
  }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal, error, stderr }));
  });
  cleanup.push(async () => {
    child.stdin.destroy();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await closed;
  });
  const lines = createInterface({ input: child.stdout });
  const ready = await Promise.race([
    once(lines, 'line').then(([line]) => line),
    closed.then((result) => {
      throw new Error(`Writer closed before the copy barrier: ${JSON.stringify(result)}`);
    }),
  ]);
  expect(ready).toBe('copy-paused');
  renameSync(path, held);
  child.stdin.end('resume\n');
  expect(await closed).toMatchObject({ code: 0, signal: null, error: undefined });
  expect(readFileSync(`${path}.1`, 'utf8')).toBe(archive);
  const current = readFileSync(held);
  expect(current.subarray(0, previous.length).equals(previous)).toBe(true);
  const appended = current.subarray(previous.length).toString('utf8');
  expect(appended).toContain('host log could not be rotated; appending');
  expect(appended).toContain('host-log-open');
});

test('startup phase timing excludes checkpoint publication while retaining total elapsed time', () => {
  const { root, path } = fixture();
  mkdirSync(join(root, 'logs'));
  writeFileSync(path, '');
  const startedAt = 1_000;
  const publicationMs = 75;
  const operationWorkMs = 25;
  let operationElapsedMs = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
    const publicationElapsedMs = readFileSync(path).byteLength > 0 ? publicationMs : 0;
    return startedAt + publicationElapsedMs + operationElapsedMs;
  });
  onTestFinished(() => clock.mockRestore());
  const log = createStartupLog({ path, source: 'host', startedAt });
  const since = log.checkpoint('host-process-lock-start');
  const firstRow: unknown = JSON.parse(readFileSync(path, 'utf8'));
  expect(firstRow).toMatchObject({
    source: 'host',
    phase: 'host-process-lock-start',
    elapsedMs: 0,
    phaseMs: 0,
  });
  const afterPublication = performance.now();
  expect(afterPublication).toBe(startedAt + publicationMs);

  operationElapsedMs = operationWorkMs;
  log.checkpoint('host-process-lock', { since });
  const rows: unknown[] = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(rows).toContainEqual(
    expect.objectContaining({ source: 'host', phase: 'host-process-lock', elapsedMs: 100 }),
  );
  expect(
    rows,
    JSON.stringify({ firstRow, afterPublication, publicationMs, operationWorkMs, rows }),
  ).toContainEqual(
    expect.objectContaining({ phase: 'host-process-lock', phaseMs: operationWorkMs }),
  );
});
