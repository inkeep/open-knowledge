import { AsyncLocalStorage } from 'node:async_hooks';
import { SEARCH_BUDGET_REASONS } from '@inkeep/openknowledge-core/public-api/search-refused';
import { EXEC_SEARCH_LITERALS } from './exec-search-literal.ts';
import { LINE_MATCHER_MODES } from './line-matcher-modes.ts';
import { REFUSAL_ERRNO, type RefusalCode } from './mcp/brain/definitions/exec-refusals.ts';
import { classifyOperationError, OPERATION_ERROR_KINDS } from './operation-error-kind.ts';

export {
  classifyOperationError,
  InvalidResponseError,
  isRpcMethodMissing,
  OPERATION_ERROR_KINDS,
  type OperationErrorKind,
  sqliteResultCode,
} from './operation-error-kind.ts';

export type OperationPhase =
  | 'mcp.request'
  | 'mcp.admission'
  | 'mcp.identity'
  | 'mcp.body.read'
  | 'mcp.body.parse'
  | 'mcp.server.construct'
  | 'mcp.server.load'
  | 'mcp.dispatch'
  | 'mcp.tool'
  | 'mcp.response.drain'
  | 'mcp.response.serialize'
  | 'agent.admission'
  | 'exec.queue'
  | 'exec.call'
  | 'exec.execute'
  | 'exec.commit'
  | 'catalog.asset'
  | 'catalog.symlink'
  | 'db.lane'
  | 'db.execute'
  | 'doclog.seal.pass'
  | 'doclog.prune.pass'
  | 'doclog.seal'
  | 'doclog.prune'
  | 'doclog.cleanup.pass'
  | 'doclog.cleanup'
  | 'index.poke'
  | 'index.pull'
  | 'index.apply'
  | 'index.forward'
  | 'index.query';

const categories = {
  doclog_result: [
    'idle',
    'too-large',
    'blocked',
    'verify-failed',
    'backoff',
    'fence-rejected',
    'deleted-during-seal',
    'incomplete',
    'progressed',
    'erased',
    'entries',
    'committed',
    'truncated',
    'verified',
    'parked',
    'unavailable',
    'refused',
    'waiting',
    'ran',
    'backed-off',
    'gave-up',
    'over-budget',
  ],
  doclog_mode: ['prune', 'dry-run'],
  index_verdict: ['ok', 'resync'],
  index_role: ['search', 'read'],
  index_answer: ['ok', 'not-built', 'stalled', 'waiting', 'budget-exceeded', 'deadline'],
  index_method: ['search', 'candidates', 'openReadSession'],
  budget_reason: SEARCH_BUDGET_REASONS,
  index_resync: [
    'feed-disabled',
    'feed-suspended',
    'feed-changed',
    'head-behind',
    'below-prune-floor',
    'consumer-retired',
    'unregistered',
  ],
  outcome: [
    'ok',
    'error',
    'refused',
    'cancelled',
    'dropped',
    'ran',
    'busy',
    'duplicate',
    'unapproved',
  ],
  transport: ['worker', 'durable-object'],
  method: ['POST', 'other'],
  rpc: [
    'initialize',
    'tools/list',
    'tools/call',
    'ping',
    'notifications/initialized',
    'server/discover',
    'skills/list',
    'skills/get',
    'resources/list',
    'resources/templates/list',
    'resources/read',
    'other',
  ],
  tool: [
    'exec',
    'properties',
    'search',
    'versions',
    'skills',
    'skill_registry',
    'comments',
    'trash',
    'upload',
    'read_asset',
    'links',
    'settings',
    'brains',
    'other',
  ],
  skills_hint: [
    'attached',
    'not-requested',
    'no-catalog',
    'no-skills',
    'error-result',
    'catalog-error',
    'folder-bound',
    'in-app',
    'over-budget',
  ],
  image: ['shown', 'over-budget', 'unreadable', 'other-type'],
  operation: ['query', 'transaction', 'drizzle'],
  origin: ['exec', 'http', 'install', 'studio'],
  exec_placement: ['main', 'runner'],
  exec_search: ['none', 'grep', 'rg', 'grep+rg', 'unknown'],
  exec_line_matcher: LINE_MATCHER_MODES,
  exec_search_literal: EXEC_SEARCH_LITERALS,
  busy_reason: [
    'runners',
    'read-service',
    'reader-retiring',
    'unavailable',
    'timeout',
    'save-wait',
  ],
  asset_op: ['rename', 'delete', 'restore', 'copy', 'import', 'replace'],
  symlink_op: ['create', 'remove', 'rename', 'repoint'],
  link_phase: ['preview', 'confirm'],
  link_result: [
    'linked',
    'unlinked',
    'conflict',
    'stray-entries',
    'plan-changed',
    'refused',
    'failed',
  ],
  target_kind: ['page', 'file', 'folder', 'unknown'],
  refusal: [
    ...(Object.keys(REFUSAL_ERRNO) as RefusalCode[]),
    'not-found',
    'duplicate',
    'reserved-name',
    'destination-exists',
    'case-clash',
    'uploading',
    'stale',
    'parent-deleted',
    'name-taken',
    'brain-open-failed',
  ],
  error_kind: OPERATION_ERROR_KINDS,
} as const;

const numericKeys = [
  'active_requests',
  'queue_depth',
  'wait_ms',
  'duration_ms',
  'exec_search_spent_ms',
  'bytes',
  'status',
  'dropped',
  'affected',
  'rewrites',
  'rows',
  'parts',
  'lag_ms',
  'index_generation',
  'chunk_checks',
  'terms',
  'negated_terms',
  'broad_terms',
  'or_groups',
  'hops',
  'copies_forgotten',
  'moved',
  'deleted',
] as const;
type CategoryAttributes = { [K in keyof typeof categories]?: (typeof categories)[K][number] };
type NumericAttribute = (typeof numericKeys)[number];
export type OperationAttributes = CategoryAttributes &
  Partial<Record<NumericAttribute, number>> & {
    connection_present?: boolean;
    backfill_complete?: boolean;
    dangling?: boolean;
    exec_awaited_open?: boolean;
  };

interface OperationSpan {
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException?(exception: { name: string }): void;
  end(): void;
}
export interface OperationTracing {
  startActiveSpan<T>(name: string, callback: (span: OperationSpan) => T): T;
}
interface TracingScope {
  tracing: OperationTracing;
  open: boolean;
}
const tracingContext = new AsyncLocalStorage<TracingScope>();

type AttributeCategories = Readonly<Record<string, readonly string[]>>;

export interface BoundedAttributeTable<
  C extends AttributeCategories,
  N extends string,
  I extends string,
  B extends string,
> {
  readonly categories?: C;
  readonly numeric?: readonly N[];
  readonly identifiers?: Readonly<Record<I, RegExp>>;
  readonly booleans?: readonly B[];
}

export type AdmittedAttributes<
  C extends AttributeCategories,
  N extends string = never,
  I extends string = never,
  B extends string = never,
> = { -readonly [K in keyof C]?: C[K][number] } & { [K in N]?: number } & {
  [K in I]?: string;
} & { [K in B]?: boolean };

const IDENTIFIER_SHAPE = /^[^\s/]{1,128}$/;

export function boundedAttributes<
  const C extends AttributeCategories = Record<never, never>,
  const N extends string = never,
  const I extends string = never,
  const B extends string = never,
>(table: BoundedAttributeTable<C, N, I, B>): (values: object) => AdmittedAttributes<C, N, I, B> {
  const categoryMembers = new Map<string, ReadonlySet<string>>(
    Object.entries(table.categories ?? {}).map(([key, members]) => [key, new Set(members)]),
  );
  const numeric = new Set<string>(table.numeric);
  const identifiers = new Map<string, RegExp>(Object.entries(table.identifiers ?? {}));
  const booleans = new Set<string>(table.booleans);
  const hasIdentifierShape = (key: string, value: string) => {
    const shape = identifiers.get(key);
    if (shape === undefined) return false;
    shape.lastIndex = 0;
    return shape.test(value);
  };
  const admits = (key: string, value: unknown) => {
    if (typeof value === 'string')
      return (
        categoryMembers.get(key)?.has(value) === true ||
        (IDENTIFIER_SHAPE.test(value) && hasIdentifierShape(key, value))
      );
    if (typeof value === 'number')
      return (
        numeric.has(key) && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
      );
    return typeof value === 'boolean' && booleans.has(key);
  };
  return (values) => {
    const admitted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values))
      if (admits(key, value)) admitted[key] = value;
    return admitted as AdmittedAttributes<C, N, I, B>;
  };
}

const operationAttributes = boundedAttributes({
  categories,
  numeric: numericKeys,
  booleans: ['connection_present', 'backfill_complete', 'dangling', 'exec_awaited_open'],
});

function bestEffort(operation: () => void): void {
  try {
    operation();
  } catch {
    return;
  }
}

export function withOperationTracing<T>(tracing: OperationTracing, operation: () => T): T {
  return tracingContext.run({ tracing, open: true }, operation);
}

export async function withSettledOperationTracing<T>(
  tracing: OperationTracing,
  operation: () => Promise<T>,
): Promise<T> {
  const scope: TracingScope = { tracing, open: true };
  try {
    return await tracingContext.run(scope, operation);
  } finally {
    scope.open = false;
  }
}

export function operationCategory<K extends keyof typeof categories>(
  key: K,
  value: unknown,
): (typeof categories)[K][number] | undefined {
  return categories[key].find((candidate) => candidate === value);
}

function operationHandle(
  phase: OperationPhase,
  attributes: OperationAttributes,
  scope: TracingScope | undefined,
  span?: OperationSpan,
  started = Date.now(),
) {
  let ended = false;
  let outcome: NonNullable<OperationAttributes['outcome']> = 'ok';
  let errorKind: OperationAttributes['error_kind'];
  const set = (values: OperationAttributes) => {
    if (ended) return;
    const admitted = operationAttributes(values);
    if (admitted.outcome) outcome = admitted.outcome;
    if (admitted.error_kind) errorKind = admitted.error_kind;
    if (!span) return;
    for (const [key, value] of Object.entries(admitted))
      bestEffort(() => span.setAttribute(`ok.${key}`, value));
  };
  set({ outcome, ...attributes });
  return {
    set,
    end(finalOutcome?: CategoryAttributes['outcome']) {
      if (ended) return;
      set({
        duration_ms: Math.max(0, Date.now() - started),
        ...(finalOutcome ? { outcome: finalOutcome } : {}),
      });
      if (outcome === 'error') {
        set({ error_kind: errorKind ?? 'unknown' });
        bestEffort(() => span?.recordException?.({ name: 'OperationError' }));
      }
      ended = true;
      if (phase === 'mcp.request' && scope) scope.open = false;
      bestEffort(() => span?.end());
    },
  };
}

export type OperationWork = <R>(run: () => R) => R;

export async function traceDeferredOperation<T>(
  phase: OperationPhase,
  operation: (work: OperationWork) => Promise<T>,
  attributes: (result: T) => OperationAttributes,
): Promise<T> {
  const started = Date.now();
  let span: ReturnType<typeof startOperation> | undefined;
  const begin = () => {
    span ??= startOperation(phase, {}, started);
    return span;
  };
  try {
    const result = await operation((run) => begin().run(run));
    span?.set(attributes(result));
    return result;
  } catch (error) {
    begin().set({ error_kind: classifyOperationError(error), outcome: 'error' });
    throw error;
  } finally {
    span?.end();
  }
}

export function startOperation(
  phase: OperationPhase,
  attributes: OperationAttributes = {},
  started = Date.now(),
) {
  const scope = tracingContext.getStore();
  let handle: ReturnType<typeof operationHandle> | undefined;
  let resume: ReturnType<typeof AsyncLocalStorage.snapshot> | undefined;
  if (scope?.open)
    bestEffort(() =>
      scope.tracing.startActiveSpan(phase, (span) => {
        handle = operationHandle(phase, attributes, scope, span, started);
        resume = AsyncLocalStorage.snapshot();
      }),
    );
  return {
    ...(handle ?? operationHandle(phase, attributes, scope, undefined, started)),
    run<T>(operation: () => T): T {
      return resume ? resume(operation) : operation();
    },
  };
}

function inActiveOperation<T>(
  phase: OperationPhase,
  attributes: OperationAttributes,
  operation: (handle: ReturnType<typeof operationHandle>) => T,
): T {
  const scope = tracingContext.getStore();
  type Outcome = { value: T } | { error: unknown };
  let completed: Outcome | undefined;
  const run = (span?: OperationSpan): Outcome => {
    if (completed) return completed;
    try {
      completed = { value: operation(operationHandle(phase, attributes, scope, span)) };
    } catch (error) {
      completed = { error };
    }
    return completed;
  };
  if (scope?.open)
    bestEffort(() =>
      scope.tracing.startActiveSpan(phase, (span) => {
        run(span);
      }),
    );
  const result = completed ?? run();
  if ('error' in result) throw result.error;
  return result.value;
}

export function traceOperation<T>(
  phase: OperationPhase,
  attributes: OperationAttributes,
  operation: (span: { set(values: OperationAttributes): void }) => T | Promise<T>,
): Promise<T> {
  return inActiveOperation(phase, attributes, async (handle) => {
    try {
      return await operation({ set: handle.set });
    } catch (error) {
      handle.set({ error_kind: classifyOperationError(error) });
      handle.end('error');
      throw error;
    } finally {
      handle.end();
    }
  });
}

export function traceOperationSync<T>(phase: OperationPhase, operation: () => T): T {
  return inActiveOperation(phase, {}, (handle) => {
    try {
      return operation();
    } catch (error) {
      handle.set({ error_kind: classifyOperationError(error) });
      handle.end('error');
      throw error;
    } finally {
      handle.end();
    }
  });
}
