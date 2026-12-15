import { aroundAll, beforeEach, type TestContext, vi } from 'vitest';

interface ContractRoute {
  readonly method: string;
  readonly operationId: string;
  readonly pattern: RegExp;
  readonly literalLength: number;
}

interface SentRequest {
  readonly method: string;
  readonly path: string;
}

interface UnansweredRequest extends SentRequest {
  readonly operationId: string;
}

const HOW_TO_ANSWER =
  "Answer each operation in the test that makes it: install the public API fake that serves it (installSettingsApi, with installNotificationsApi called before it for the notification reads), add the operation to the settings fake in settings-api.test-helper.ts, or answer it from renderCloudWebAt's unrouted callback or the test's own fetch stub.";

const READ_BY_EVERY_OPEN_BRAIN: ReadonlySet<string> = new Set([
  'brains_server_get',
  'brains_server_status_get',
]);

function escapedSegment(segment: string): string {
  return /^\{\w+\}$/.test(segment) ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function contractRoute(method: string, operationId: string, template: string): ContractRoute {
  const segments = template.split('/');
  return {
    method,
    operationId,
    pattern: new RegExp(`^(?:/.*)?${segments.map(escapedSegment).join('/')}$`),
    literalLength: segments.filter((segment) => !segment.startsWith('{')).join('/').length,
  };
}

type ContractOperationOf = (request: SentRequest) => string | undefined;

let contractOperations: Promise<ContractOperationOf> | undefined;

function loadContractOperations(): Promise<ContractOperationOf> {
  contractOperations ??= Promise.all([
    vi.importActual<typeof import('@inkeep/openknowledge-core/public-api')>(
      '@inkeep/openknowledge-core/public-api',
    ),
    vi.importActual<typeof import('@inkeep/openknowledge-core/public-api/brain-routes')>(
      '@inkeep/openknowledge-core/public-api/brain-routes',
    ),
  ]).then(([{ listPublicApiProcedures, publicApiContract }, { assetDownloadRoute }]) => {
    const routes = listPublicApiProcedures(publicApiContract).map(({ route }) =>
      contractRoute(route.method, route.operationId, route.path),
    );
    return (request) =>
      assetDownloadRoute(request.method, request.path) === undefined
        ? contractOperationOf(routes, request)
        : undefined;
  });
  return contractOperations;
}

function contractOperationOf(
  routes: readonly ContractRoute[],
  { method, path }: SentRequest,
): string | undefined {
  let found: ContractRoute | undefined;
  for (const route of routes) {
    if (route.method !== method || !route.pattern.test(path)) continue;
    if (found === undefined || route.literalLength > found.literalLength) found = route;
  }
  return found?.operationId;
}

function describeRequests(requests: readonly UnansweredRequest[]): string {
  const counts = new Map<string, number>();
  for (const { method, path, operationId } of requests) {
    const key = `${method} ${path} (${operationId})`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .map(([request, count]) => (count === 1 ? request : `${request} ${count} times`))
    .join(', ');
}

function unansweredMessage(
  when: string,
  origin: string,
  requests: readonly UnansweredRequest[],
): string {
  return `${when} the page requested ${describeRequests(requests)}, which no installed fake of the public API answers, so each got 501 and none reached the network. ${origin} ${HOW_TO_ANSWER}`;
}

interface RequestTally {
  readonly unanswered: UnansweredRequest[];
  contractLoadError?: unknown;
}

function failOnTally(when: string, origin: string, tally: RequestTally): void {
  if (tally.contractLoadError !== undefined)
    throw new Error(
      `${when} the page requested a path with /v1/ in it, and the check could not load the public API contract to tell whether it is an operation, so the request failed with this error: ${String(tally.contractLoadError)}`,
      { cause: tally.contractLoadError },
    );
  if (tally.unanswered.length > 0)
    throw new Error(unansweredMessage(when, origin, tally.unanswered));
}

function abortedBeforeSending(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  return (init?.signal ?? (input instanceof Request ? input.signal : undefined))?.aborted === true;
}

function versionedRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): SentRequest | undefined {
  if (abortedBeforeSending(input, init)) return undefined;
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (!pathname.includes('/v1/')) return undefined;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  return { method, path: pathname };
}

function refusal(operationId: string): Response {
  return Response.json(
    {
      defined: false,
      code: 'NOT_IMPLEMENTED',
      status: 501,
      message: `No installed fake of the public API answers ${operationId}.`,
    },
    { status: 501 },
  );
}

interface TestAttempt extends RequestTally {
  readonly task: TestContext['task'];
}

const network = globalThis.fetch;
let openAttempt: TestAttempt | undefined;
const outsideTests: RequestTally = { unanswered: [] };
const classifying = new Set<Promise<unknown>>();

function settleClassifying(): Promise<unknown> {
  return Promise.allSettled(classifying);
}

function gate(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  tally: RequestTally | undefined,
): Promise<Response> {
  const sent = versionedRequest(input, init);
  if (sent === undefined) return Reflect.apply(network, globalThis, [input, init]);
  const classified = loadContractOperations().then(
    (operationOf) => {
      const operationId = operationOf(sent);
      if (operationId !== undefined && !READ_BY_EVERY_OPEN_BRAIN.has(operationId))
        tally?.unanswered.push({ ...sent, operationId });
      return operationId;
    },
    (error: unknown) => {
      if (tally !== undefined) tally.contractLoadError = error;
      throw error;
    },
  );
  classifying.add(classified);
  const forget = () => classifying.delete(classified);
  void classified.then(forget, forget);
  return classified.then((operationId) =>
    operationId === undefined
      ? Reflect.apply(network, globalThis, [input, init])
      : refusal(operationId),
  );
}

function attemptBeforeItsTeardown(): TestAttempt | undefined {
  return openAttempt?.task.result?.state === 'run' ? openAttempt : undefined;
}

const testGate = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  gate(input, init, openAttempt ?? outsideTests);

const baseGate = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  globalThis.fetch !== baseGate
    ? testGate(input, init)
    : gate(input, init, attemptBeforeItsTeardown());

function installTestGate(): void {
  if (globalThis.fetch === baseGate) vi.stubGlobal('fetch', testGate);
}

globalThis.fetch = baseGate;

beforeEach(({ onTestFinished, task }) => {
  installTestGate();
  const attempt: TestAttempt = { task, unanswered: [] };
  openAttempt = attempt;
  onTestFinished(async () => {
    openAttempt = undefined;
    await settleClassifying();
    failOnTally(
      'While this test ran,',
      'Each request came from this test or from work that an earlier test in this file left running, such as a timer or a read that outlived that test.',
      attempt,
    );
  });
});

aroundAll(async (runSuite) => {
  installTestGate();
  await runSuite();
  await settleClassifying();
  failOnTally(
    'Outside any test,',
    'Each request came from a beforeAll or afterAll hook, or from work that a finished test left running.',
    outsideTests,
  );
});
