import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type TestContext, test } from 'vitest';
import { z } from 'zod';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const packageJson = new URL('../package.json', import.meta.url).href;
const bootModule = new URL('./boot.ts', import.meta.url).href;
const tokenModule = new URL('./token-resolver.ts', import.meta.url).href;

const resultSchema = z.object({
  outcome: z.enum(['fulfilled', 'rejected']),
  sameOperationCause: z.boolean(),
  observerSawOperationCause: z.boolean(),
  operationMessage: z.string().nullable(),
  observerMessage: z.string(),
  loggerRefusals: z.number(),
  observed: z.array(z.object({ step: z.string(), phase: z.string() })),
  fileLog: z.string(),
});

const recordSchema = z.looseObject({
  event: z.string().optional(),
  step: z.string().optional(),
  phase: z.string().optional(),
  level: z.number().optional(),
});

function records(text: string) {
  return text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => recordSchema.parse(JSON.parse(line)));
}

function quotedContents(text: string) {
  return JSON.stringify(text).slice(1, -1);
}

async function closeDiagnostics(mode: 'logger' | 'fallback' | 'success', context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'close-step-diagnostics-'));
  let stop: (() => Promise<void>) | undefined;
  context.onTestFinished(async () => {
    await stop?.();
    await rm(directory, { recursive: true, force: true });
  });
  const entry = join(directory, 'fixture.mjs');
  writeFileSync(
    entry,
    `
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const ownerLost = () => process.exit(1);
process.stdin.resume();
process.stdin.once('end', ownerLost);
const require = createRequire(${JSON.stringify(packageJson)});
const load = (name) => import(pathToFileURL(require.resolve(name)).href);
const { PinoLogger, loggerFactory, getLogger, logsCurrentPath } =
  await load('@inkeep/openknowledge-server');
const { openNodeSqliteDb, applyLocalBrainMigrations, createBrainStorageProviders } =
  await load('@inkeep/openknowledge-sqlite-storage/node-storage');
const { ARCHIVE_OFF } = await load('@inkeep/openknowledge-sqlite-storage/archive/archive-mode');
const { composeNodeBrain } = await import(${JSON.stringify(bootModule)});
const { localTokenResolver } = await import(${JSON.stringify(tokenModule)});
const directory = ${JSON.stringify(directory)};
const mode = ${JSON.stringify(mode)};
const pinoConfig = {
  options: { level: 'info' },
  consoleFormat: 'json',
  consoleDestination: 2,
  fileSink: { projectDir: directory, home: directory, maxBytes: 1024 * 1024 },
};
loggerFactory.configure({ pinoConfig });
const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
await applyLocalBrainMigrations(db);
const brainId = randomUUID();
const storage = await createBrainStorageProviders({
  archive: ARCHIVE_OFF, db, brainId, holderId: randomUUID(),
});
let operationCause;
let observerCause;
let observerSawOperationCause = false;
let loggerRefusals = 0;
const observed = [];
const brain = await composeNodeBrain({
  db, storage, brainId, serverInstanceId: randomUUID(),
  principalResolver: localTokenResolver('fixture-secret', 'fixture-user'),
  onDrained: async () => {
    if (mode === 'success') return;
    try {
      await readFile(join(directory, 'missing-operation-input'));
    } catch (error) {
      operationCause = error;
      throw error;
    }
  },
  onClosed: () => db.close(),
  onCloseStep: (event) => {
    observed.push({ step: event.step, phase: event.phase });
    if (event.step === 'brain.on-drained' &&
      (event.phase === 'failure' || mode === 'success')) {
      if (event.phase === 'failure') observerSawOperationCause = event.error === operationCause;
      try {
        readFileSync(join(directory, 'missing-observer-input'));
      } catch (error) {
        observerCause = error;
        throw error;
      }
    }
    return undefined;
  },
});
if (mode === 'fallback') {
  loggerFactory.configure({ loggerFactory: (name) => {
    if (name === 'node-host-close') {
      loggerRefusals++;
      throw new Error('Configured logger factory is unavailable');
    }
    return new PinoLogger(name, pinoConfig);
  }});
}
getLogger('close-step-control').warn({ event: 'close-step-warning-control' }, 'Warning control');
const failure = await brain.close().then(() => undefined, (error) => error);
await brain.closed;
await loggerFactory.flushAllFileSinks();
const fileLog = await readFile(logsCurrentPath(directory, directory), 'utf8');
process.stdout.write(JSON.stringify({
  outcome: failure === undefined ? 'fulfilled' : 'rejected',
  sameOperationCause: failure === operationCause,
  observerSawOperationCause,
  operationMessage: operationCause instanceof Error ? operationCause.message : null,
  observerMessage: observerCause instanceof Error ? observerCause.message : null,
  loggerRefusals, observed, fileLog,
}) + '\\n');
process.stdin.removeListener('end', ownerLost);
process.stdin.destroy();
`,
  );
  const child = spawn(process.execPath, ['--conditions=@inkeep/source', entry], {
    cwd: packageRoot,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: directory,
      USERPROFILE: directory,
      XDG_CONFIG_HOME: directory,
      XDG_CACHE_HOME: directory,
      TMPDIR: directory,
      TMP: directory,
      TEMP: directory,
      NODE_ENV: 'test',
      NODE_NO_WARNINGS: '1',
      DO_NOT_TRACK: '1',
      OTEL_SDK_DISABLED: 'true',
      OK_CONSOLE_LEVEL: 'warn',
      OK_FILE_LEVEL: 'info',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: context.signal,
  });
  let stdout = '';
  let stderr = '';
  let spawnError: Error | undefined;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', (error) => {
    spawnError = error;
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  };
  const result = await closed;
  expect(spawnError, stderr).toBeUndefined();
  expect(result.signal, stderr).toBeNull();
  expect(result.code, stderr).toBe(0);
  return { ...resultSchema.parse(JSON.parse(stdout)), stderr };
}

test.for(['logger', 'fallback'] as const)(
  'failed close retains operation and observer causes through %s diagnostics',
  async (mode, context) => {
    const result = await closeDiagnostics(mode, context);
    expect(result.outcome).toBe('rejected');
    expect(result.sameOperationCause).toBe(true);
    expect(result.observerSawOperationCause).toBe(true);
    expect(result.operationMessage).toContain('missing-operation-input');
    expect(result.observerMessage).toContain('missing-observer-input');
    expect(result.observed).toEqual(
      expect.arrayContaining([
        { step: 'brain.on-drained', phase: 'start' },
        { step: 'brain.on-drained', phase: 'failure' },
        { step: 'brain.closed.resolve', phase: 'end' },
      ]),
    );
    const consoleRecords = records(result.stderr);
    expect(consoleRecords).toContainEqual(
      expect.objectContaining({ event: 'close-step-warning-control' }),
    );
    const channel = mode === 'logger' ? records(result.fileLog) : consoleRecords;
    const failure = channel.find(
      (record) =>
        record.event === 'host-close-step' &&
        record.step === 'brain.on-drained' &&
        record.phase === 'failure',
    );
    expect(failure).toBeDefined();
    if (failure === undefined) throw new Error('The failed close step has no diagnostic record');
    if (mode === 'logger') {
      expect.soft(failure).toMatchObject({ err: { message: result.operationMessage } });
      const { err: _operationCause, ...otherFields } = failure;
      expect.soft(JSON.stringify(otherFields)).toContain(quotedContents(result.observerMessage));
      expect.soft(consoleRecords).toContainEqual(
        expect.objectContaining({
          event: 'host-close-step',
          step: 'brain.on-drained',
          phase: 'failure',
        }),
      );
      expect(channel).toContainEqual(
        expect.objectContaining({
          event: 'host-close-step',
          step: 'brain.on-drained',
          phase: 'start',
          level: 30,
        }),
      );
      expect(channel).toContainEqual(
        expect.objectContaining({
          event: 'host-close-step',
          step: 'brain.closed.resolve',
          phase: 'end',
          level: 30,
        }),
      );
    } else {
      expect(result.loggerRefusals).toBeGreaterThan(0);
      expect
        .soft(JSON.stringify(failure))
        .toContain(quotedContents(z.string().parse(result.operationMessage)));
      expect.soft(JSON.stringify(failure)).toContain(quotedContents(result.observerMessage));
    }
  },
);

test('observer failure retains its cause without failing a successful close', async (context) => {
  const result = await closeDiagnostics('success', context);
  expect(result.outcome).toBe('fulfilled');
  expect(result.observerMessage).toContain('missing-observer-input');
  const fileRecords = records(result.fileLog);
  for (const phase of ['start', 'end']) {
    const record = fileRecords.find(
      (entry) =>
        entry.event === 'host-close-step' &&
        entry.step === 'brain.on-drained' &&
        entry.phase === phase,
    );
    expect(record).toBeDefined();
    expect.soft(JSON.stringify(record)).toContain(quotedContents(result.observerMessage));
    expect(result.observed).toContainEqual({ step: 'brain.on-drained', phase });
  }
});
