import { createHash } from 'node:crypto';

export const KEYED_CHANGE_WINDOW_MS = 10 * 60 * 1000;
export const KEYED_CHANGE_KEYS_PER_CALLER = 1024;
export const KEYED_CHANGE_KEYS_PER_BRAIN = 8192;
export const KEYED_CHANGE_INTERRUPTED =
  'This server no longer has the answer to the first attempt with this idempotency key, so whether it applied is not known. It is not applied again; read the brain before repeating this change under a new key.';
export const KEYED_CHANGE_ANSWER_BUDGET = 8 * 1024 * 1024;
export const KEYED_CHANGE_ANSWER_BUDGET_PER_CALLER = 1024 * 1024;
export const KEYED_CHANGE_KEY_REUSED =
  'The idempotency key was already used for a different change. Use a new key for a new change.';

export type KeyedChangeRecord =
  | {
      readonly state: 'running';
      readonly fingerprint: string;
      readonly expiresAt: number;
    }
  | {
      readonly state: 'answered';
      readonly fingerprint: string;
      readonly expiresAt: number;
      readonly answer: string;
      readonly failed?: true;
    }
  | {
      readonly state: 'unremembered';
      readonly reportedCommit?: true;
      readonly fingerprint: string;
      readonly expiresAt: number;
    };

export interface KeyedChangeBacking {
  list(): Iterable<readonly [string, unknown]>;
  put(name: string, record: KeyedChangeRecord): void;
  delete(name: string): void;
}

export interface KeyedChangeLedger {
  read(caller: string, key: string): KeyedChangeRecord | undefined;
  write(caller: string, key: string, record: KeyedChangeRecord): void;
  forget(caller: string, key: string): void;
  forgetExpired(at: number): void;
  callerRecords(caller: string): Iterable<KeyedChangeRecord>;
  records(): Iterable<KeyedChangeRecord>;
  oldestAnswered(caller?: string): { readonly caller: string; readonly key: string } | undefined;
  size(): number;
}

function recordName(caller: string, key: string): string {
  return JSON.stringify([caller, key]);
}

function parsedName(name: string): readonly [string, string] | undefined {
  try {
    const parsed: unknown = JSON.parse(name);
    return Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
      ? [parsed[0], parsed[1]]
      : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is KeyedChangeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.fingerprint !== 'string' || typeof record.expiresAt !== 'number') return false;
  if (record.state === 'answered') return typeof record.answer === 'string';
  return record.state === 'running' || record.state === 'unremembered';
}

export function createKeyedChangeLedger(
  backing?: KeyedChangeBacking,
  now: () => number = Date.now,
): KeyedChangeLedger {
  const callers = new Map<string, Map<string, KeyedChangeRecord>>();
  let total = 0;
  const remember = (caller: string, key: string, record: KeyedChangeRecord) => {
    const records = callers.get(caller) ?? new Map<string, KeyedChangeRecord>();
    if (!records.has(key)) total += 1;
    records.set(key, record);
    callers.set(caller, records);
  };
  const drop = (caller: string, key: string) => {
    const records = callers.get(caller);
    if (records?.delete(key) !== true) return;
    total -= 1;
    if (records.size === 0) callers.delete(caller);
  };
  let loaded = backing === undefined;
  const load = () => {
    if (loaded || backing === undefined) return;
    for (const [name, value] of backing.list()) {
      const parsed = parsedName(name);
      if (parsed === undefined || !isRecord(value) || value.expiresAt <= now()) {
        backing.delete(name);
        continue;
      }
      remember(parsed[0], parsed[1], value);
    }
    loaded = true;
  };
  return {
    read(caller, key) {
      load();
      return callers.get(caller)?.get(key);
    },
    write(caller, key, record) {
      load();
      backing?.put(recordName(caller, key), record);
      remember(caller, key, record);
    },
    forget(caller, key) {
      load();
      backing?.delete(recordName(caller, key));
      drop(caller, key);
    },
    forgetExpired(at) {
      load();
      for (const [caller, records] of callers)
        for (const [key, record] of records)
          if (record.expiresAt <= at) {
            backing?.delete(recordName(caller, key));
            drop(caller, key);
          }
    },
    callerRecords(caller) {
      load();
      return callers.get(caller)?.values() ?? [];
    },
    *records() {
      load();
      for (const records of callers.values()) yield* records.values();
    },
    oldestAnswered(only) {
      load();
      let oldest: { caller: string; key: string; expiresAt: number } | undefined;
      for (const [caller, records] of callers) {
        if (only !== undefined && caller !== only) continue;
        for (const [key, record] of records)
          if (
            record.state === 'answered' &&
            (oldest === undefined || record.expiresAt < oldest.expiresAt)
          )
            oldest = { caller, key, expiresAt: record.expiresAt };
      }
      return oldest === undefined ? undefined : { caller: oldest.caller, key: oldest.key };
    },
    size() {
      load();
      return total;
    },
  };
}

export type KeyedChangeSettled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

export type KeyedChangeRun<T> =
  | { readonly kind: 'unkeyed'; readonly settled: KeyedChangeSettled<T> }
  | { readonly kind: 'applied'; readonly settled: KeyedChangeSettled<T> }
  | { readonly kind: 'replayed'; readonly answer: string; readonly joined: boolean }
  | { readonly kind: 'reused' }
  | { readonly kind: 'interrupted'; readonly cause?: unknown }
  | { readonly kind: 'full'; readonly retryAfterSeconds: number };

export type KeyedChangeOutcome = KeyedChangeRun<unknown>['kind'] | 'joined';

export function keyedChangeOutcome(run: KeyedChangeRun<unknown>): KeyedChangeOutcome {
  return run.kind === 'replayed' && run.joined ? 'joined' : run.kind;
}

export interface KeyedChange {
  readonly caller: string;
  readonly operation: string;
  readonly key: string | undefined;
  readonly request: unknown;
}

export type KeyedChangeMemory =
  | { readonly kind: 'answer'; readonly answer: string }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'forget' };

export interface KeyedChangeAttempt<T> {
  readonly apply: () => Promise<T>;
  readonly remember: (settled: KeyedChangeSettled<T>) => KeyedChangeMemory;
}

export interface KeyedChanges {
  run<T>(change: KeyedChange, attempt: KeyedChangeAttempt<T>): Promise<KeyedChangeRun<T>>;
}

const answerSizes = new WeakMap<KeyedChangeRecord, number>();

export function storedAnswerBytes(record: KeyedChangeRecord): number {
  if (record.state !== 'answered') return 0;
  const cached = answerSizes.get(record);
  if (cached !== undefined) return cached;
  const size = Buffer.byteLength(record.answer);
  answerSizes.set(record, size);
  return size;
}

function answerBytes(records: Iterable<KeyedChangeRecord>): number {
  let held = 0;
  for (const record of records) held += storedAnswerBytes(record);
  return held;
}

function settle<T>(work: () => Promise<T>): Promise<KeyedChangeSettled<T>> {
  return work().then(
    (value): KeyedChangeSettled<T> => ({ ok: true, value }),
    (error: unknown): KeyedChangeSettled<T> => ({ ok: false, error }),
  );
}

export function createKeyedChanges(
  options: {
    readonly ledger?: KeyedChangeLedger;
    readonly now?: () => number;
    readonly windowMs?: number;
    readonly maxKeysPerCaller?: number;
    readonly maxKeys?: number;
    readonly answerBudget?: number;
    readonly answerBudgetPerCaller?: number;
  } = {},
): KeyedChanges {
  const ledger = options.ledger ?? createKeyedChangeLedger();
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? KEYED_CHANGE_WINDOW_MS;
  const maxKeysPerCaller = options.maxKeysPerCaller ?? KEYED_CHANGE_KEYS_PER_CALLER;
  const maxKeys = options.maxKeys ?? KEYED_CHANGE_KEYS_PER_BRAIN;
  const answerBudget = options.answerBudget ?? KEYED_CHANGE_ANSWER_BUDGET;
  const answerBudgetPerCaller =
    options.answerBudgetPerCaller ?? KEYED_CHANGE_ANSWER_BUDGET_PER_CALLER;
  const makeRoom = (caller: string, at: number): number | undefined => {
    const callerCount = () => [...ledger.callerRecords(caller)].length;
    while (callerCount() >= maxKeysPerCaller) {
      const oldest = ledger.oldestAnswered(caller);
      if (oldest === undefined) return earliestExpiry(ledger.callerRecords(caller), at);
      ledger.forget(oldest.caller, oldest.key);
    }
    while (ledger.size() >= maxKeys) {
      const oldest = ledger.oldestAnswered();
      if (oldest === undefined) return earliestExpiry(ledger.records(), at);
      ledger.forget(oldest.caller, oldest.key);
    }
    return undefined;
  };
  const running = new WeakMap<KeyedChangeRecord, Promise<KeyedChangeMemory>>();
  const earliestExpiry = (records: Iterable<KeyedChangeRecord>, at: number) => {
    let oldest = Number.POSITIVE_INFINITY;
    for (const record of records) oldest = Math.min(oldest, record.expiresAt);
    return Math.max(1, Math.min(3600, Math.ceil((oldest - at) / 1000)));
  };
  const keep = (
    caller: string,
    key: string,
    record: KeyedChangeRecord,
    memory: KeyedChangeMemory,
  ): KeyedChangeMemory => {
    if (ledger.read(caller, key) !== record) return memory;
    if (memory.kind === 'forget') {
      ledger.forget(caller, key);
      return memory;
    }
    const { fingerprint, expiresAt } = record;
    const bytes = memory.kind === 'answer' ? Buffer.byteLength(memory.answer) : 0;
    if (
      memory.kind === 'answer' &&
      answerBytes(ledger.callerRecords(caller)) + bytes <= answerBudgetPerCaller &&
      answerBytes(ledger.records()) + bytes <= answerBudget
    ) {
      ledger.write(caller, key, {
        state: 'answered',
        fingerprint,
        expiresAt,
        answer: memory.answer,
      });
      return memory;
    }
    ledger.write(caller, key, { state: 'unremembered', fingerprint, expiresAt });
    return { kind: 'unknown' };
  };
  const run = async <T>(
    change: KeyedChange,
    attempt: KeyedChangeAttempt<T>,
  ): Promise<KeyedChangeRun<T>> => {
    const { caller, operation, key, request } = change;
    if (key === undefined) return { kind: 'unkeyed', settled: await settle(attempt.apply) };
    const at = now();
    ledger.forgetExpired(at);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([operation, request]))
      .digest('base64url');
    const earlier = ledger.read(caller, key);
    if (earlier !== undefined) {
      if (earlier.fingerprint !== fingerprint) return { kind: 'reused' };
      const first = running.get(earlier);
      if (first === undefined)
        return earlier.state === 'answered'
          ? { kind: 'replayed', answer: earlier.answer, joined: false }
          : { kind: 'interrupted' };
      const result = await first;
      if (result.kind === 'forget') return run(change, attempt);
      return result.kind === 'answer'
        ? { kind: 'replayed', answer: result.answer, joined: true }
        : { kind: 'interrupted' };
    }
    const retryAfterSeconds = makeRoom(caller, at);
    if (retryAfterSeconds !== undefined) return { kind: 'full', retryAfterSeconds };
    const record: KeyedChangeRecord = { state: 'running', fingerprint, expiresAt: at + windowMs };
    ledger.write(caller, key, record);
    const { promise: first, resolve: finish } = Promise.withResolvers<KeyedChangeMemory>();
    running.set(record, first);
    let result: KeyedChangeMemory = { kind: 'unknown' };
    try {
      const settled = await settle(attempt.apply);
      try {
        result = keep(caller, key, record, attempt.remember(settled));
      } catch (cause) {
        return { kind: 'interrupted', cause };
      }
      return { kind: 'applied', settled };
    } finally {
      running.delete(record);
      finish(result);
    }
  };
  return { run };
}
