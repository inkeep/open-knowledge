import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  closeServerLog,
  createViteStartupRequest,
  openServerLog,
} from '../stress/_helpers/server-process.ts';
import {
  acquireWorkerServer,
  completeWorkerServerRelease,
  stopWorkerServer,
  type WorkerServerProcess,
  workerServerLifetimeHistory,
} from '../stress/_helpers/worker-server-lifetime.ts';

const STOP_CAP_MS = 3_000;
const DESCENDANT_REPORT_BOUND_MS = 10_000;
const COMMAND_EXIT_BOUND_MS = 10_000;
const DESCENDANT_EXIT_BOUND_MS = 2_000;
const DESCENDANT_LIFETIME_S = 20;
const SIGNAL_RECORD_PRELOAD = join(import.meta.dirname, 'worker-lifetime', 'signal-record.cjs');
const SURVIVOR_WARNING = 'still has members';

const TOP_EXITS_ON_TERM_WHILE_DESCENDANT_LINGERS = `sh -c 'trap "" TERM; echo DESC=$$; exec sleep ${DESCENDANT_LIFETIME_S}' & wait`;
const TOP_EXITS_BY_ITSELF_WITH_NOTHING_LEFT = 'echo DESC=$$; exit 3';
const TOP_EXITS_BY_ITSELF_WHILE_DESCENDANT_HOLDS_ITS_STREAMS = `sleep ${DESCENDANT_LIFETIME_S} & echo DESC=$!`;

const recordSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('signal'),
    at: z.number(),
    pid: z.number(),
    target: z.number(),
    signal: z.union([z.string(), z.number()]),
    self: z.boolean(),
    heldUnreaped: z.boolean(),
  }),
  z.object({ kind: z.literal('warn'), at: z.number(), pid: z.number(), text: z.string() }),
]);
type SignalRecord = Extract<z.infer<typeof recordSchema>, { kind: 'signal' }>;

const saved = {
  NODE_OPTIONS: process.env.NODE_OPTIONS,
  OK_TEST_SIGNAL_RECORD: process.env.OK_TEST_SIGNAL_RECORD,
};
const scratchDirs: string[] = [];

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readRecords(path: string) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => recordSchema.parse(JSON.parse(line)));
}

function isLive(pid: number): boolean {
  const res = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = (res.stdout ?? '').trim();
  return stat !== '' && !stat.startsWith('Z');
}

function isLiveGroupMember(pid: number, pgid: number): boolean {
  const res = spawnSync('ps', ['-o', 'pgid=,stat=', '-p', String(pid)], { encoding: 'utf8' });
  const [group, stat] = (res.stdout ?? '').trim().split(/\s+/);
  return Number(group) === pgid && stat !== undefined && !stat.startsWith('Z');
}

async function until(predicate: () => boolean, boundMs: number): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await wait(25);
  }
  return true;
}

async function reportedDescendant(logPath: string): Promise<number> {
  const deadline = Date.now() + DESCENDANT_REPORT_BOUND_MS;
  while (Date.now() < deadline) {
    const match = /DESC=(\d+)/.exec(readFileSync(logPath, 'utf8'));
    if (match !== null) return Number(match[1]);
    await wait(25);
  }
  throw new Error(`the command never reported its descendant: ${readFileSync(logPath, 'utf8')}`);
}

async function exitedByItself(proc: WorkerServerProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      once(proc, 'exit'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `the command did not exit by itself within ${COMMAND_EXIT_BOUND_MS}ms: ${JSON.stringify(workerServerLifetimeHistory(proc))}`,
              ),
            ),
          COMMAND_EXIT_BOUND_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function processGroupOf(pid: number): number {
  return Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout);
}

async function settle(run: () => Promise<void>): Promise<string> {
  try {
    await run();
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function groupSignals(records: ReturnType<typeof readRecords>): SignalRecord[] {
  return records.filter((entry): entry is SignalRecord => entry.kind === 'signal' && !entry.self);
}

function survivorWarnings(records: ReturnType<typeof readRecords>) {
  return records.filter((entry) => entry.kind === 'warn' && entry.text.includes(SURVIVOR_WARNING));
}

async function withShellServer(
  script: string,
  body: (server: {
    proc: WorkerServerProcess;
    logPath: string;
    recordPath: string;
  }) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lifetime-group-')));
  scratchDirs.push(root);
  const sandbox = {
    root: join(root, 'sandbox'),
    contentDir: join(root, 'sandbox', 'content'),
    stateRoot: join(root, 'sandbox', 'state'),
  };
  mkdirSync(sandbox.contentDir, { recursive: true });
  mkdirSync(sandbox.stateRoot);
  const viteCacheDir = join(root, 'vite-cache');
  mkdirSync(viteCacheDir);
  const recordPath = join(root, 'signals.jsonl');
  process.env.OK_TEST_SIGNAL_RECORD = recordPath;
  process.env.NODE_OPTIONS = [
    saved.NODE_OPTIONS,
    `--require ${JSON.stringify(SIGNAL_RECORD_PRELOAD)}`,
  ]
    .filter((part) => part !== undefined && part !== '')
    .join(' ');
  const request = createViteStartupRequest('127.0.0.1');
  const serverLog = openServerLog('lifetime-group');
  const proc = acquireWorkerServer(
    request,
    {},
    sandbox,
    viteCacheDir,
    serverLog,
    {
      kind: 'production-shell',
      launch: { mode: 'production', command: 'sh', args: ['-c', script] },
    },
    STOP_CAP_MS,
  );
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    closeServerLog(serverLog);
    request.dispose();
    rmSync(serverLog.path, { force: true });
  };
  let released = false;
  try {
    await body({ proc, logPath: serverLog.path, recordPath });
    await completeWorkerServerRelease(proc, cleanup);
    released = true;
  } finally {
    if (!released) {
      await stopWorkerServer(proc, STOP_CAP_MS).catch(() => undefined);
      await completeWorkerServerRelease(proc, cleanup).catch(() => undefined);
    }
  }
}

describe('stopping a worker server reaches every process its command started, and only through a held leader', () => {
  test('a command that exits on SIGTERM before a descendant it started is escalated to the whole subtree inside the caller cap', async () => {
    await withShellServer(
      TOP_EXITS_ON_TERM_WHILE_DESCENDANT_LINGERS,
      async ({ proc, logPath, recordPath }) => {
        const descendant = await reportedDescendant(logPath);
        const groupPid = processGroupOf(descendant);
        expect(isLiveGroupMember(descendant, groupPid)).toBe(true);

        const stopFailure = await settle(() => stopWorkerServer(proc, STOP_CAP_MS));

        const descendantGone = await until(
          () => !isLiveGroupMember(descendant, groupPid),
          DESCENDANT_EXIT_BOUND_MS,
        );
        const records = readRecords(recordPath);
        const signals = groupSignals(records).filter((entry) => entry.signal !== 0);
        expect({
          stopFailure,
          descendantGone,
          survivorWarnings: survivorWarnings(records),
          staleGroupSignals: signals.filter((entry) => !entry.heldUnreaped),
        }).toEqual({
          stopFailure: '',
          descendantGone: true,
          survivorWarnings: [],
          staleGroupSignals: [],
        });
        expect(
          signals.some((entry) => entry.heldUnreaped),
          'the recorder saw no signal at all, so its silence about stale groups proves nothing',
        ).toBe(true);
      },
    );
  }, 30_000);

  test('a command that exits by itself with nothing left behind is reaped by probing its group, never by signalling it', async () => {
    await withShellServer(
      TOP_EXITS_BY_ITSELF_WITH_NOTHING_LEFT,
      async ({ proc, logPath, recordPath }) => {
        await reportedDescendant(logPath);
        await exitedByItself(proc);

        const stopFailure = await settle(() => stopWorkerServer(proc, STOP_CAP_MS));

        const records = readRecords(recordPath);
        const signals = groupSignals(records);
        expect({
          stopFailure,
          survivorWarnings: survivorWarnings(records),
          groupSignalsOtherThanProbes: signals.filter((entry) => entry.signal !== 0),
        }).toEqual({ stopFailure: '', survivorWarnings: [], groupSignalsOtherThanProbes: [] });
        expect(
          signals.some((entry) => entry.pid === proc.pid && entry.target < 0 && entry.signal === 0),
          'the owner never probed the group it reaped, so the absence of other signals proves nothing',
        ).toBe(true);
      },
    );
  }, 30_000);

  test('a command that exits by itself while a descendant still holds its streams is escalated through the leader the harness still holds', async () => {
    await withShellServer(
      TOP_EXITS_BY_ITSELF_WHILE_DESCENDANT_HOLDS_ITS_STREAMS,
      async ({ proc, logPath, recordPath }) => {
        const descendant = await reportedDescendant(logPath);
        await exitedByItself(proc);

        const stopFailure = await settle(() => stopWorkerServer(proc, STOP_CAP_MS));

        const descendantGone = await until(() => !isLive(descendant), DESCENDANT_EXIT_BOUND_MS);
        const records = readRecords(recordPath);
        const signals = groupSignals(records).filter((entry) => entry.signal !== 0);
        expect({
          stopFailure,
          descendantGone,
          survivorWarnings: survivorWarnings(records),
          staleGroupSignals: signals.filter((entry) => !entry.heldUnreaped),
        }).toEqual({
          stopFailure: '',
          descendantGone: true,
          survivorWarnings: [],
          staleGroupSignals: [],
        });
        expect(
          signals.some((entry) => entry.heldUnreaped),
          'nothing signalled the held leader, so the descendant left by itself and this case proves nothing',
        ).toBe(true);
      },
    );
  }, 30_000);
});
