import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DocumentSchema } from '@inkeep/openknowledge-core/schemas/api';
import { test as base } from '@playwright/test';
import { uploadOverV1, type V1UploadTarget } from '../../../../server/src/v1-upload.test-helper.ts';
import { listedDocumentNames, readBrainListing } from '../../brain-listing.test-helper.ts';
import { writeDocumentAt } from '../../write-document.test-helper.ts';
import { resetContentToFixtureBaseline } from './content-reset.ts';
import { coverageFixture, type E2eCoverage } from './e2e-coverage/e2e-coverage.ts';
import { gotoWhileLoadProgresses, requireDeadlineAt } from './load-progress.ts';
import { type WorkerServing, workerServingFor } from './prebuilt/prebuilt-serving.ts';
import {
  type ProductionShellStartup,
  waitForProductionShellReady,
} from './production-shell-readiness.ts';
import {
  initProductionShellContent,
  type ProductionShellLaunch,
} from './production-shell-server.ts';
import { checkServerLease, leaseWorkerServer, type ServerLease } from './reuse/lease-fixture.ts';
import { assertServesExpectedHost } from './served-host.ts';
import {
  type BoundViteEndpoint,
  beginViteStartup,
  checkCollabSync,
  closeServerLog,
  createViteStartupRequest,
  openServerLog,
  type PendingViteStartup,
  prepareViteCacheDir,
  requireBoundMs,
  type ServerLog,
  type ViteStartupRequest,
  waitForBoundViteEndpoint,
  waitForHttpReady,
} from './server-process.ts';
import { declareSetupNonResult } from './setup-non-result.ts';
import { removeAllDuringTeardown, runTeardownPhases } from './teardown-fs.ts';
import { testDocumentPath } from './test-document-path.ts';
import { trackWorkerContent } from './worker-content-guard.ts';
import {
  observeWorkerContentRequests,
  workerContentRequestLog,
} from './worker-content-requests.ts';
import { createWorkerSandbox, type WorkerSandbox } from './worker-sandbox.ts';
import {
  WORKER_SERVER_BUDGET_RESERVES,
  WORKER_SERVER_BUDGET_TOTAL_MS,
} from './worker-server-budget.ts';
import {
  acquireWorkerServer,
  completeWorkerServerRelease,
  stopWorkerServer,
  type WorkerServerProcess,
  workerServerCommandPid,
  workerServerLifetimeHistory,
} from './worker-server-lifetime.ts';

interface ProblemError extends Error {
  status?: number;
  code?: string;
}

export function isConcurrentOverwriteRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, code } = error as ProblemError;
  return status === 409 && code === 'CONCURRENT_OVERWRITE_REFUSED';
}

async function problemError(res: Response, message: string): Promise<ProblemError> {
  let body: {
    type?: unknown;
    title?: unknown;
    detail?: unknown;
    code?: unknown;
  } | null = null;
  let parseFailure: unknown;
  try {
    body = (await res.json()) as {
      type?: unknown;
      title?: unknown;
      detail?: unknown;
      code?: unknown;
    };
  } catch (error) {
    parseFailure = error;
  }
  const problem = [body?.type, body?.title, body?.detail].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  const fullMessage = problem.length > 0 ? `${message} (${problem.join('; ')})` : message;
  const err: ProblemError =
    parseFailure === undefined
      ? new Error(fullMessage)
      : new Error(fullMessage, { cause: parseFailure });
  err.status = res.status;
  if (typeof body?.code === 'string') err.code = body.code;
  return err;
}

export interface WorkerServer {
  port: number;
  baseURL: string;
  contentDir: string;
  readonly serverLogPath?: string;
  readonly serverLifetimeHistory?: () => ReturnType<typeof workerServerLifetimeHistory>;
  launch?: ProductionShellLaunch;
}

export interface AgentIdentity {
  agentId: string;
  agentName: string;
}

export type DiagnosticBody =
  | { state: 'complete' | 'truncated'; text: string; bytesRead: number }
  | { state: 'unavailable'; reason: string };

export interface CreatePageObservation {
  readonly path: string;
  readonly status: number;
  readonly returnedAt: string;
  readonly requestId: string | null;
  readonly body: Promise<DiagnosticBody>;
}

export async function readDiagnosticBody(
  response: Response,
  options: { maxBytes: number; signal: AbortSignal },
): Promise<DiagnosticBody> {
  const reader = response.body?.getReader();
  if (!reader) return { state: 'complete', text: '', bytesRead: 0 };
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  const cancel = () => {
    void reader.cancel(options.signal.reason).catch(() => undefined);
  };
  options.signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      options.signal.throwIfAborted();
      const { done, value } = await reader.read();
      options.signal.throwIfAborted();
      if (done) {
        return { state: 'complete', text: Buffer.concat(chunks).toString('utf8'), bytesRead };
      }
      const remaining = options.maxBytes - bytesRead;
      chunks.push(value.subarray(0, remaining));
      bytesRead += value.byteLength;
      if (bytesRead > options.maxBytes) {
        await reader.cancel();
        return { state: 'truncated', text: Buffer.concat(chunks).toString('utf8'), bytesRead };
      }
    }
  } catch (error) {
    return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  } finally {
    options.signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export interface ApiHelpers {
  createPage(
    path: string,
    options?: { observe: (observation: CreatePageObservation) => void },
  ): Promise<void>;
  replaceDoc(documentPath: string, markdown: string): Promise<void>;
  upload(bytes: Uint8Array, target: V1UploadTarget): Promise<string>;
  appendDoc(documentPath: string, markdown: string): Promise<void>;
  writeAsAgent(documentPath: string, markdown: string, identity: AgentIdentity): Promise<Response>;
  patchDoc(documentPath: string, find: string, replace: string): Promise<void>;
  documentId(path: string): Promise<string>;
  newestVersion(path: string): Promise<string>;
  restoreVersion(path: string, version: string): Promise<void>;
  testReset(documentPath?: string): Promise<void>;
  seedDocs(docs: Array<{ name: string; markdown: string }>): Promise<void>;
}

type WorkerFixtures = {
  workerServer: WorkerServer;
  workerServerEnv: Record<string, string>;
  serverLease: ServerLease | undefined;
};

type TestFixtures = {
  api: ApiHelpers;
  workerContent: Pick<ReturnType<typeof observeWorkerContentRequests>, 'watchRequestContext'>;
  serverLeaseCheck: undefined;
  e2eCoverage: E2eCoverage;
};

export { WORKER_SERVER_BUDGET_RESERVES, WORKER_SERVER_BUDGET_TOTAL_MS };

const API_CALL_TIMEOUT_MS = 30_000;

export function isReserveTable(value: unknown): value is Readonly<Record<string, number>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return (
    entries.length > 0 &&
    entries.every(([, ms]) => typeof ms === 'number' && Number.isFinite(ms) && ms > 0)
  );
}

function describeRejectedReserves(reserves: unknown): string {
  if (Array.isArray(reserves)) return 'it is an array rather than a table of named shares';
  if (typeof reserves !== 'object' || reserves === null) {
    return `it is ${String(reserves)} rather than a table of named shares`;
  }
  const entries = Object.entries(reserves as Record<string, unknown>);
  if (entries.length === 0) return 'it names no share at all';
  const rejected = entries
    .filter(([, ms]) => !(typeof ms === 'number' && Number.isFinite(ms) && ms > 0))
    .map(([key, ms]) => `${key}=${String(ms)}`);
  return `these shares are not positive finite millisecond counts: ${rejected.join(', ')}`;
}

export function resolveReadinessBudgetMs(
  totalMs: number,
  reserves: Readonly<Record<string, number>>,
): number {
  if (!isReserveTable(reserves)) {
    throw new Error(
      `worker-server fixture budget cannot derive a readiness share from these reserves, because a share that is not a positive finite number grows the residual instead of shrinking it: ${describeRejectedReserves(reserves)}`,
    );
  }
  const reservedMs = Object.values(reserves).reduce((sum, ms) => sum + ms, 0);
  const readinessMs = totalMs - reservedMs;
  if (!(readinessMs > 0)) {
    throw new Error(
      `worker-server fixture budget of ${totalMs}ms leaves no readiness share: its named reserves already claim ${reservedMs}ms`,
    );
  }
  return readinessMs;
}

const FIRST_LOAD_STALL_SHARE_OF_NAVIGATION = 3 / 4;

export function resolveFirstLoadStallMs(navigationShareMs: number): number {
  return navigationShareMs * FIRST_LOAD_STALL_SHARE_OF_NAVIGATION;
}

export interface BudgetPhase {
  readonly name: string;
  readonly reserveMs: number;
  spentMs: number;
}

export function openBudgetPhase(name: string, reserveMs: number): BudgetPhase {
  return { name, reserveMs: requireBoundMs(reserveMs, `budget phase "${name}"`), spentMs: 0 };
}

export async function spendOnBudgetPhase<T>(
  phase: BudgetPhase,
  work: () => T | Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await work();
  } finally {
    phase.spentMs += Date.now() - startedAt;
  }
}

export function budgetPhaseOverrunMessage(phase: BudgetPhase, residue: string): string | undefined {
  if (phase.spentMs <= phase.reserveMs) return undefined;
  return `worker-server fixture phase "${phase.name}" spent ${phase.spentMs}ms against the ${phase.reserveMs}ms reserve it declares, borrowing ${phase.spentMs - phase.reserveMs}ms of the ${WORKER_SERVER_BUDGET_TOTAL_MS}ms slot every other phase shares: ${residue}`;
}

export type BudgetReserveKey = keyof typeof WORKER_SERVER_BUDGET_RESERVES;

export const PHASES_SPENT_BY_SETUP = [
  'apiConfig',
  'collabSync',
  'warmupGoto',
  'warmupVisible',
  'setupOverhead',
] as const satisfies readonly BudgetReserveKey[];

export const PHASES_LEFT_AFTER_SETUP: readonly BudgetReserveKey[] = (
  Object.keys(WORKER_SERVER_BUDGET_RESERVES) as BudgetReserveKey[]
).filter((key) => !(PHASES_SPENT_BY_SETUP as readonly string[]).includes(key));

const RESERVED_AFTER_SETUP_MS = PHASES_LEFT_AFTER_SETUP.reduce(
  (sum, key) => sum + WORKER_SERVER_BUDGET_RESERVES[key],
  0,
);

export const WORKER_SERVER_SETUP_STARVATION_LINE_MS =
  WORKER_SERVER_BUDGET_TOTAL_MS - RESERVED_AFTER_SETUP_MS;

const SETUP_STARVATION_LINE_NAME = `the worker-server fixture's ${WORKER_SERVER_SETUP_STARVATION_LINE_MS}ms setup starvation line, which keeps the last ${RESERVED_AFTER_SETUP_MS}ms of its ${WORKER_SERVER_BUDGET_TOTAL_MS}ms slot for the ${PHASES_LEFT_AFTER_SETUP.join(' and ')} phases`;

function budgetSlotStarvationMessage(elapsedMs: number, residue: string): string | undefined {
  if (elapsedMs <= WORKER_SERVER_SETUP_STARVATION_LINE_MS) return undefined;
  return `worker-server fixture setup reached ${elapsedMs}ms of the ${WORKER_SERVER_BUDGET_TOTAL_MS}ms slot, which leaves less than the ${RESERVED_AFTER_SETUP_MS}ms the ${PHASES_LEFT_AFTER_SETUP.join(' and ')} phases it has not run yet reserve between them: ${residue}`;
}

export function reportBudgetOverrun(
  phase: BudgetPhase,
  workerIndex: number,
  residue: string,
): string | undefined {
  const message = budgetPhaseOverrunMessage(phase, residue);
  if (message === undefined) return undefined;
  const tagged = `[fixture w${workerIndex}] ${message}`;
  console.warn(tagged);
  return tagged;
}

export function refuseStarvedBudgetSlot(
  phase: BudgetPhase,
  elapsedMs: number,
  residue: string,
): void {
  const starvation = budgetSlotStarvationMessage(elapsedMs, residue);
  if (starvation === undefined) return;
  const borrowed = budgetPhaseOverrunMessage(phase, residue);
  throw new Error(starvation + (borrowed === undefined ? '' : `\n${borrowed}`));
}

const SETUP_OVERHEAD_PHASE_NAME = 'setup overhead';
const TEARDOWN_PHASE_NAME = 'teardown';

const WORKER_SERVER_READINESS_BUDGET_MS = resolveReadinessBudgetMs(
  WORKER_SERVER_BUDGET_TOTAL_MS,
  WORKER_SERVER_BUDGET_RESERVES,
);

export async function checkApiConfig(baseURL: string, timeoutMs: number): Promise<void> {
  requireBoundMs(timeoutMs, 'checkApiConfig');
  let res: Response;
  try {
    res = await fetch(`${baseURL}/v1/brains/local/bootstrap`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(
      `/v1/brains/local/bootstrap did not respond within ${timeoutMs}ms: ${String(err)}`,
    );
  }
  if (res.status !== 200) {
    throw new Error(`/v1/brains/local/bootstrap returned status ${res.status}, expected 200`);
  }
  let body: {
    collabUrl?: unknown;
    previewUrl?: unknown;
    port?: unknown;
  } | null;
  try {
    body = (await res.json()) as typeof body;
  } catch (parseErr) {
    throw new Error(
      `/v1/brains/local/bootstrap returned 200 but body is not valid JSON: ${String(parseErr)}`,
    );
  }
  if (
    !body ||
    typeof body.port !== 'number' ||
    (typeof body.collabUrl !== 'string' && body.collabUrl !== null)
  ) {
    throw new Error(
      `/v1/brains/local/bootstrap returned unexpected body shape: ${JSON.stringify(body)}`,
    );
  }
}

function productionShellStartupOf(started: StartedWorkerServer): ProductionShellStartup {
  const { pending, proc, sandbox } = started;
  return {
    host: pending.request.host,
    port: pending.request.candidatePort,
    contentDir: sandbox.contentDir,
    proc,
    commandPid: () => workerServerCommandPid(proc),
    lifetimeHistory: () => workerServerLifetimeHistory(proc),
    startedAt: pending.startedAt,
  };
}

export async function waitForServerReady(started: StartedWorkerServer): Promise<BoundViteEndpoint> {
  const { pending, serving } = started;
  const probeServedEndpoint = async ({ baseURL, port }: BoundViteEndpoint): Promise<void> => {
    await waitForHttpReady(
      baseURL,
      WORKER_SERVER_READINESS_BUDGET_MS,
      pending.proc,
      pending.startedAt,
    );
    await checkApiConfig(baseURL, WORKER_SERVER_BUDGET_RESERVES.apiConfig);
    await checkCollabSync(port, WORKER_SERVER_BUDGET_RESERVES.collabSync, pending.request.host);
  };
  switch (serving.kind) {
    case 'production-shell':
      return waitForProductionShellReady(
        productionShellStartupOf(started),
        WORKER_SERVER_READINESS_BUDGET_MS,
        probeServedEndpoint,
      );
    case 'dev-server':
    case 'prebuilt': {
      const endpoint = await waitForBoundViteEndpoint(pending, WORKER_SERVER_READINESS_BUDGET_MS);
      await probeServedEndpoint(endpoint);
      return endpoint;
    }
    default:
      return serving satisfies never;
  }
}

async function settleBeforeDeadline<T>(
  deadlineAt: number,
  leg: string,
  work: () => Promise<T>,
  releaseAbandoned?: (abandoned: T) => Promise<void>,
): Promise<T> {
  const remainingMs = deadlineAt - Date.now();
  if (!(remainingMs > 0)) {
    throw new Error(
      `${leg} was not started, because the warmup had already reached ${SETUP_STARVATION_LINE_NAME}`,
    );
  }
  const working = work();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(`${leg} had not settled when the warmup reached ${SETUP_STARVATION_LINE_NAME}`),
      );
      if (releaseAbandoned !== undefined) void working.then(releaseAbandoned, () => {});
    }, remainingMs);
  });
  try {
    return await Promise.race([working, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function closeReportingFailure(context: import('@playwright/test').BrowserContext): Promise<void> {
  return context.close().catch((err: unknown) => {
    console.warn(
      `[e2e warmup] closing the first-load browser context failed, so it may stay open until the worker's browser closes; the warmup's own result stands: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

async function closeBeforeDeadline(
  context: import('@playwright/test').BrowserContext,
  deadlineAt: number,
): Promise<void> {
  const closing = closeReportingFailure(context);
  const remainingMs = deadlineAt - Date.now();
  if (!(remainingMs > 0)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, remainingMs);
  });
  try {
    await Promise.race([closing, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function warmupAppFirstLoad(
  browser: import('@playwright/test').Browser,
  baseURL: string,
  overhead: BudgetPhase,
  deadlineAt: number,
): Promise<void> {
  requireDeadlineAt(deadlineAt, 'warmupAppFirstLoad');
  const context = await spendOnBudgetPhase(overhead, () =>
    settleBeforeDeadline(
      deadlineAt,
      'browser.newContext',
      () => browser.newContext(),
      closeReportingFailure,
    ),
  );
  try {
    const page = await spendOnBudgetPhase(overhead, () =>
      settleBeforeDeadline(deadlineAt, 'context.newPage', () => context.newPage()),
    );
    await gotoWhileLoadProgresses(
      page,
      `${baseURL}/`,
      resolveFirstLoadStallMs(WORKER_SERVER_BUDGET_RESERVES.warmupGoto),
      deadlineAt,
      SETUP_STARVATION_LINE_NAME,
    );
    await settleBeforeDeadline(deadlineAt, 'the tree wait', () =>
      page
        .getByRole('treeitem', { name: REQUIRED_FIXTURE_ENTRY_NAMES[0], exact: true })
        .waitFor({ state: 'visible', timeout: WORKER_SERVER_BUDGET_RESERVES.warmupVisible }),
    );
  } finally {
    await spendOnBudgetPhase(overhead, () => closeBeforeDeadline(context, deadlineAt));
  }
}

export const REQUIRED_FIXTURE_ENTRY_NAMES = ['test-doc.md', 'sidebar-folder'] as const;

export const REQUIRED_FIXTURE_DOC_NAMES = ['test-doc.md', 'sidebar-folder/nested-doc.md'] as const;

async function waitForSeededPagesSettled(baseURL: string, seededNames: string[]): Promise<void> {
  const missingSet = new Set(seededNames);
  const allowedTopSegments = new Set<string>([
    ...REQUIRED_FIXTURE_DOC_NAMES.map((n) => n.split('/')[0] ?? n),
    ...seededNames.map((n) => n.split('/')[0] ?? n),
  ]);
  const SETTLE_TIMEOUT_MS = 30_000;
  const RESCUE_AFTER_MS = 8_000;
  const started = Date.now();
  let rescued = false;
  let lastState = '(no project listing response yet)';
  while (true) {
    const remaining = SETTLE_TIMEOUT_MS - (Date.now() - started);
    if (remaining <= 0) break;
    const listing = await readBrainListing(
      baseURL,
      {},
      { signal: AbortSignal.timeout(remaining) },
    ).catch((err: unknown) => {
      lastState = `listing error: ${err instanceof Error ? err.message : String(err)}`;
      return null;
    });
    if (listing) {
      const documentPaths = listedDocumentNames(listing).filter((n) => !n.startsWith('.'));
      const missing = documentPaths.reduce((set, n) => {
        set.delete(n);
        return set;
      }, new Set(missingSet));
      const extras = documentPaths.filter((n) => !allowedTopSegments.has(n.split('/')[0] ?? n));
      if (missing.size === 0 && extras.length === 0) return;
      lastState = `missing=[${[...missing].join(', ')}] extras=[${extras.join(', ')}]`;
    }
    if (!rescued && Date.now() - started > RESCUE_AFTER_MS) {
      rescued = true;
      const rescueRes = await fetch(`${baseURL}/api/test-rescan-files`, {
        method: 'POST',
        signal: AbortSignal.timeout(Math.max(1, SETTLE_TIMEOUT_MS - (Date.now() - started))),
      }).catch((err: unknown) => {
        lastState = `rescue-fetch error: ${err instanceof Error ? err.message : String(err)}`;
        return null;
      });
      if (rescueRes && !rescueRes.ok) {
        lastState = `rescue-fetch returned ${rescueRes.status}`;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `seeded docs did not settle in the project listing within ${SETTLE_TIMEOUT_MS}ms: ${lastState}`,
  );
}

export const SERVER_LOG_TAIL_LINES = 40;
const WORKER_SERVER_LIFETIME_RECORD = '[worker-server-lifetime] ';

export interface ServerLogTail {
  readonly report: () => string;
  readonly close: () => void;
}

export function holdServerLogTail(
  serverLog: ServerLog,
  detail: 'tail' | 'full' = 'tail',
): ServerLogTail {
  const fd = openSync(serverLog.path, 'r');
  const chunks: Buffer[] = [];
  return {
    report: () => {
      chunks.push(readFileSync(fd));
      const lines = Buffer.concat(chunks).toString('utf-8').split('\n');
      if (detail === 'full') {
        return `--- production server startup log (${serverLog.path}) ---\n${lines.join('\n')}`;
      }
      const tail = `--- dev server log tail (${serverLog.path}) ---\n${lines.slice(-SERVER_LOG_TAIL_LINES).join('\n')}`;
      const records = lines.filter((line) => line.startsWith(WORKER_SERVER_LIFETIME_RECORD));
      return records.length === 0
        ? tail
        : `--- worker server lifetime records ---\n${records.join('\n')}\n${tail}`;
    },
    close: () => closeSync(fd),
  };
}

export function seedRequiredFixtureFiles(contentDir: string): void {
  writeFileSync(join(contentDir, 'test-doc.md'), '', 'utf-8');
  mkdirSync(join(contentDir, 'sidebar-folder'), { recursive: true });
  writeFileSync(join(contentDir, 'sidebar-folder', 'nested-doc.md'), '', 'utf-8');
  mkdirSync(join(contentDir, '.claude', 'skills'), { recursive: true });
}

export function spawnWorkerDevServer(
  request: ViteStartupRequest,
  workerServerEnv: Readonly<Record<string, string>>,
  sandbox: WorkerSandbox,
  viteCacheDir: string,
  serverLog: ServerLog,
  serving: WorkerServing,
): WorkerServerProcess {
  return acquireWorkerServer(
    request,
    workerServerEnv,
    sandbox,
    viteCacheDir,
    serverLog,
    serving,
    WORKER_SERVER_BUDGET_RESERVES.devServerReap,
  );
}

export interface StartedWorkerServer {
  pending: PendingViteStartup;
  sandbox: WorkerSandbox;
  viteCacheDir: string;
  serverLog: ServerLog;
  proc: WorkerServerProcess;
  serving: WorkerServing;
}

function setupResidueOf(started: StartedWorkerServer): string {
  const port = started.pending.request.candidatePort;
  const portChoice = port === 0 ? 'automatic port assignment' : `candidate port ${port}`;
  return `the detached ${started.serving.kind} process started with ${portChoice}, the sandbox ${started.sandbox.root} holding its content dir and the vite cache dir ${started.viteCacheDir} are reaped and removed by whichever of the failure path and the teardown path this worker reaches`;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  workerServerEnv: [{}, { scope: 'worker', option: true }],
  serverLease: [leaseWorkerServer, { scope: 'worker', timeout: WORKER_SERVER_BUDGET_TOTAL_MS }],
  serverLeaseCheck: [checkServerLease, { auto: true }],
  e2eCoverage: [coverageFixture, { auto: true }],
  workerContent: [
    async ({ workerServer, browser, e2eCoverage: _coverage }, use) => {
      const tracker = trackWorkerContent(workerServer.contentDir);
      if (workerServer.port === 0) {
        await use({ watchRequestContext: () => {} });
        return;
      }
      const requests = observeWorkerContentRequests({
        baseURL: workerServer.baseURL,
        browser,
        tracker,
        serverRequestLog: workerContentRequestLog(workerServer.contentDir),
      });
      let useFailure: unknown;
      try {
        await use({ watchRequestContext: requests.watchRequestContext });
      } catch (error: unknown) {
        useFailure = error;
      } finally {
        await requests.dispose();
      }
      const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, {
        method: 'POST',
        signal: AbortSignal.timeout(API_CALL_TIMEOUT_MS),
      }).catch((cause: unknown) => {
        throw new Error(
          `POST /api/test-settle failed (timeout=${API_CALL_TIMEOUT_MS}ms, port=${workerServer.port}): ${String(cause)}`,
          { cause },
        );
      });
      if (!settled.ok)
        throw await problemError(
          settled,
          `Worker content settlement request failed: POST /api/test-settle returned ${settled.status} (timeout=${API_CALL_TIMEOUT_MS}ms, port=${workerServer.port})`,
        );
      const { leftovers } = tracker.check();
      if (leftovers.length > 0) {
        const observationFailures = requests.failures();
        throw new Error(
          [
            `Worker content leftovers: ${leftovers.join(', ')}. Each path is new in the worker content dir since this test started and no observed server content request created it: a page create is credited only with the stored path its answer names and the parent folders absent when it arrived, so a path another writer adds during a request stays charged. Remove every path the test writes, directly or through the app, before the test ends (an afterEach or a finally), so the next test in this worker starts from the same content.`,
            ...(observationFailures.length > 0
              ? [`Worker content observer failures: ${observationFailures.join('; ')}`]
              : []),
          ].join('\n'),
        );
      }
      if (useFailure !== undefined) throw useFailure;
    },
    { auto: true },
  ],
  request: async ({ request, workerContent }, use) => {
    workerContent.watchRequestContext(request);
    await use(request);
  },
  page: async ({ page, e2eCoverage }, use) => {
    e2eCoverage.watchContext(page.context());
    await e2eCoverage.watchPage(page);
    await use(page);
    await e2eCoverage.collectPage(page);
  },
  workerServer: [
    async ({ workerServerEnv, browser, serverLease }, use, workerInfo) => {
      if (serverLease?.kind === 'leased') {
        const requestLog = workerContentRequestLog(serverLease.server.contentDir);
        if (!existsSync(requestLog))
          throw new Error(
            `Leased worker server ${serverLease.server.baseURL} did not load the content request recorder: ${requestLog} does not exist. Restart the reuse supervisor so the servers it starts load tests/stress/_helpers/worker-content-request-recorder.cjs.`,
          );
        await use(serverLease.server);
        return;
      }
      const fixtureStartedAt = Date.now();
      const setupOverhead = openBudgetPhase(
        SETUP_OVERHEAD_PHASE_NAME,
        WORKER_SERVER_BUDGET_RESERVES.setupOverhead,
      );
      const releaseSetupResources: Array<() => void | Promise<void>> = [];
      let serverLogTail: ServerLogTail | undefined;
      let started: StartedWorkerServer | undefined;
      let ownedProc: WorkerServerProcess | undefined;
      let endpoint: BoundViteEndpoint;

      try {
        started = await spendOnBudgetPhase(setupOverhead, async () => {
          const request = createViteStartupRequest('127.0.0.1');
          releaseSetupResources.push(() => request.dispose());

          const sandbox = createWorkerSandbox(`ok-w${workerInfo.workerIndex}-`);
          releaseSetupResources.push(() => removeAllDuringTeardown(sandbox.root));

          const viteCacheDir = prepareViteCacheDir(`w${workerInfo.workerIndex}`);
          releaseSetupResources.push(() => removeAllDuringTeardown(viteCacheDir));

          seedRequiredFixtureFiles(sandbox.contentDir);
          const servingRequest = {
            ...request,
            candidatePort: 0,
          };
          const serving = workerServingFor(workerServerEnv, process.env, servingRequest);
          const launchRequest = serving.kind === 'production-shell' ? servingRequest : request;
          if (serving.kind === 'production-shell') initProductionShellContent(sandbox.contentDir);

          const serverLog = openServerLog(`w${workerInfo.workerIndex}`);
          releaseSetupResources.push(() => closeServerLog(serverLog));
          serverLogTail = holdServerLogTail(
            serverLog,
            serving.kind === 'production-shell' ? 'full' : 'tail',
          );

          const proc = spawnWorkerDevServer(
            launchRequest,
            { ...workerServerEnv, OK_TEST_ENABLE_ROUTES: '1' },
            sandbox,
            viteCacheDir,
            serverLog,
            serving,
          );
          ownedProc = proc;
          releaseSetupResources.push(() =>
            stopWorkerServer(proc, WORKER_SERVER_BUDGET_RESERVES.devServerReap),
          );

          proc.on('error', (err) => {
            console.error(`[fixture w${workerInfo.workerIndex}] spawn error:`, err);
          });

          return {
            pending: beginViteStartup(launchRequest, proc),
            sandbox,
            viteCacheDir,
            serverLog,
            proc,
            serving,
          };
        });

        const residue = setupResidueOf(started);
        reportBudgetOverrun(setupOverhead, workerInfo.workerIndex, residue);

        endpoint = await waitForServerReady(started);
        assertServesExpectedHost(
          { ...process.env, ...workerServerEnv },
          started.sandbox.contentDir,
        );
        await warmupAppFirstLoad(
          browser,
          endpoint.baseURL,
          setupOverhead,
          fixtureStartedAt + WORKER_SERVER_SETUP_STARVATION_LINE_MS,
        );
        reportBudgetOverrun(setupOverhead, workerInfo.workerIndex, residue);
        refuseStarvedBudgetSlot(setupOverhead, Date.now() - fixtureStartedAt, residue);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const borrowed = budgetPhaseOverrunMessage(
          setupOverhead,
          'this failure reaps the dev server and removes the dirs the setup had created',
        );
        let drainFailure: string | undefined;
        try {
          await runTeardownPhases(...[...releaseSetupResources].reverse());
        } catch (cleanupErr) {
          drainFailure = `--- cleanup after this failure did not complete: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)} ---`;
        }
        try {
          if (ownedProc !== undefined) await completeWorkerServerRelease(ownedProc);
        } catch (cleanupErr) {
          const completionFailure = `--- cleanup after this failure did not complete: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)} ---`;
          drainFailure =
            drainFailure === undefined
              ? completionFailure
              : `${drainFailure}\n${completionFailure}`;
        }
        const tail =
          serverLogTail === undefined
            ? '--- no dev server log was open when this failure ended the setup ---'
            : serverLogTail.report();
        serverLogTail?.close();
        declareSetupNonResult(base.info(), reason);
        throw new Error(
          `${reason}${borrowed === undefined ? '' : `\n${borrowed}`}${drainFailure === undefined ? '' : `\n${drainFailure}`}\n${tail}`,
        );
      }

      serverLogTail?.close();
      const { sandbox, viteCacheDir, serverLog, proc, pending, serving } = started;

      await use({
        ...endpoint,
        contentDir: sandbox.contentDir,
        serverLogPath: serverLog.path,
        serverLifetimeHistory: () => workerServerLifetimeHistory(proc),
        ...(serving.kind === 'production-shell' ? { launch: serving.launch } : {}),
      });

      const teardown = openBudgetPhase(TEARDOWN_PHASE_NAME, WORKER_SERVER_BUDGET_RESERVES.teardown);
      await completeWorkerServerRelease(proc, async () => {
        try {
          await stopWorkerServer(proc, WORKER_SERVER_BUDGET_RESERVES.devServerReap);
        } finally {
          await spendOnBudgetPhase(teardown, () => {
            closeServerLog(serverLog);
            removeAllDuringTeardown(
              serverLog.path,
              sandbox.root,
              viteCacheDir,
              pending.request.receiptDir,
            );
          });
        }
      });
      reportBudgetOverrun(
        teardown,
        workerInfo.workerIndex,
        `the dev server was reaped and ${serverLog.path}, ${sandbox.root}, ${viteCacheDir} and ${pending.request.receiptDir} were removed before this report`,
      );
    },
    { scope: 'worker', timeout: WORKER_SERVER_BUDGET_TOTAL_MS },
  ],

  baseURL: async ({ workerServer }, use) => {
    await use(workerServer.baseURL);
  },

  api: async ({ workerServer }, use) => {
    const { baseURL } = workerServer;
    const observedBodies: { controller: AbortController; body: Promise<DiagnosticBody> }[] = [];
    async function send(url: string, init: RequestInit): Promise<Response> {
      try {
        const headers = new Headers(init.headers);
        if (!headers.has('openknowledge-connection-type'))
          headers.set('openknowledge-connection-type', 'browser');
        return await fetch(url, {
          ...init,
          headers,
          signal: AbortSignal.timeout(API_CALL_TIMEOUT_MS),
        });
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw new Error(
            `${init.method ?? 'GET'} ${url.slice(baseURL.length)} timed out after ${API_CALL_TIMEOUT_MS}ms — server stalled mid-test (port ${workerServer.port})`,
          );
        }
        throw err;
      }
    }
    function post(
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      return send(`${baseURL}${path}`, {
        method: 'POST',
        ...(body !== undefined
          ? {
              headers: { 'Content-Type': 'application/json', ...headers },
              body: JSON.stringify(body),
            }
          : {}),
      });
    }
    function writeDocument(
      documentPath: string,
      markdown: string,
      position: 'replace' | 'append',
      identity?: AgentIdentity,
    ): Promise<Response> {
      return writeDocumentAtPath(testDocumentPath(documentPath), markdown, position, identity);
    }
    function writeDocumentAtPath(
      path: string,
      markdown: string,
      position: 'replace' | 'append',
      identity?: AgentIdentity,
    ): Promise<Response> {
      return writeDocumentAt(
        `${baseURL}/v1/brains/local`,
        path,
        { content: markdown, mode: position },
        {
          send,
          headers:
            identity === undefined
              ? {}
              : {
                  [SESSION_ID_HEADER]: identity.agentId,
                  [SESSION_NAME_HEADER]: identity.agentName,
                },
        },
      );
    }
    async function postTestReset(
      query: { scope: 'document'; documentPath?: string } | { scope: 'presence' },
    ): Promise<void> {
      const search = new URLSearchParams(query).toString();
      const res = await post(`/api/test-reset?${search}`);
      if (!res.ok) throw await problemError(res, `test-reset?${search} failed: ${res.status}`);
    }
    const helpers: ApiHelpers = {
      async upload(bytes, target): Promise<string> {
        const uploaded = await uploadOverV1(baseURL, bytes, { target });
        if (uploaded.path === undefined)
          throw new Error(`upload of ${JSON.stringify(target)} ended ${uploaded.kind}`);
        return uploaded.path;
      },
      async createPage(path, options): Promise<void> {
        const res = await post('/v1/brains/local/documents', { path, content: '' });
        if (options) {
          const returnedAt = new Date().toISOString();
          const controller = new AbortController();
          const body = readDiagnosticBody(res, { maxBytes: 16 * 1024, signal: controller.signal });
          observedBodies.push({ controller, body });
          options.observe({
            path,
            status: res.status,
            returnedAt,
            requestId: res.headers.get('x-request-id'),
            body,
          });
        }
        if (res.status === 409) return;
        if (!res.ok) {
          throw new Error(`create-page failed for ${path}: ${res.status}`);
        }
      },
      async replaceDoc(documentPath: string, markdown: string): Promise<void> {
        const res = await writeDocument(documentPath, markdown, 'replace');
        if (!res.ok) {
          throw await problemError(res, `replace failed for ${documentPath}: ${res.status}`);
        }
      },
      async appendDoc(documentPath: string, markdown: string): Promise<void> {
        const res = await writeDocument(documentPath, markdown, 'append');
        if (!res.ok) {
          throw await problemError(res, `append failed for ${documentPath}: ${res.status}`);
        }
      },
      async writeAsAgent(documentPath: string, markdown: string, identity): Promise<Response> {
        const res = await writeDocument(documentPath, markdown, 'replace', identity);
        if (!res.ok) {
          throw await problemError(
            res,
            `writeAsAgent failed for ${documentPath} / ${identity.agentId}: ${res.status}`,
          );
        }
        return res;
      },
      async patchDoc(documentPath: string, find: string, replace: string): Promise<void> {
        const documentId = await helpers.documentId(testDocumentPath(documentPath));
        const res = await post(
          `/v1/brains/local/documents/${encodeURIComponent(documentId)}/content/find-replace`,
          { find, replace },
        );
        if (!res.ok) {
          throw await problemError(res, `patch failed for ${documentPath}: ${res.status}`);
        }
      },
      async documentId(path: string): Promise<string> {
        const query = new URLSearchParams({ path }).toString();
        const res = await fetch(`${baseURL}/v1/brains/local/documents/lookup?${query}`, {
          headers: { 'openknowledge-connection-type': 'browser' },
          signal: AbortSignal.timeout(API_CALL_TIMEOUT_MS),
        });
        if (!res.ok) {
          throw await problemError(res, `lookup failed for ${path}: ${res.status}`);
        }
        return DocumentSchema.parse(await res.json()).id;
      },
      async newestVersion(path: string): Promise<string> {
        const documentId = await helpers.documentId(path);
        const res = await fetch(
          `${baseURL}/v1/brains/local/documents/${encodeURIComponent(documentId)}/versions?limit=1`,
          {
            headers: { 'openknowledge-connection-type': 'browser' },
            signal: AbortSignal.timeout(API_CALL_TIMEOUT_MS),
          },
        );
        if (!res.ok) {
          throw await problemError(res, `history listing failed for ${path}: ${res.status}`);
        }
        const [newest] = ((await res.json()) as { items: { version: string }[] }).items;
        if (newest === undefined) throw new Error(`${path} listed no version`);
        return newest.version;
      },
      async restoreVersion(path: string, version: string): Promise<void> {
        const documentId = await helpers.documentId(path);
        const res = await post(
          `/v1/brains/local/documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(version)}/restore`,
          {},
        );
        if (!res.ok) {
          throw await problemError(res, `restore failed for ${path}: ${res.status}`);
        }
      },
      async testReset(documentPath?: string): Promise<void> {
        await postTestReset({
          scope: 'document',
          ...(documentPath !== undefined ? { documentPath: testDocumentPath(documentPath) } : {}),
        });
      },
      async seedDocs(docs: Array<{ name: string; markdown: string }>): Promise<void> {
        await resetContentToFixtureBaseline(baseURL, workerServer.contentDir);
        await helpers.testReset();
        for (const d of docs) await helpers.createPage(testDocumentPath(d.name));
        for (const d of docs) {
          const res = await writeDocumentAtPath(testDocumentPath(d.name), d.markdown, 'replace');
          if (!res.ok) throw await problemError(res, `seed failed for ${d.name}: ${res.status}`);
        }
        await postTestReset({ scope: 'presence' });
        await waitForSeededPagesSettled(
          baseURL,
          docs.map((d) => testDocumentPath(d.name)),
        );
      },
    };
    try {
      await use(helpers);
    } finally {
      for (const { controller } of observedBodies)
        controller.abort(new Error('API fixture released'));
      await Promise.all(observedBodies.map(({ body }) => body));
    }
  },
});

export { expect } from '@playwright/test';
