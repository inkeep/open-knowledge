import type { ChildProcess } from 'node:child_process';
import { BRAIN_CHECK_EXIT_WAIT_MS } from '@inkeep/openknowledge-core/server';
import type {
  BackfillLocalBrainsResult,
  LocalBrainLookup,
  LocalBrainRecord,
  RecordedLocalBrain,
  UnavailableLocalBrain,
} from '@inkeep/openknowledge-local-brain';
import type { StartingPlace } from '../mcp/brain/starting-place.ts';
import type {
  FolderMade,
  FolderPreparation,
  FolderPreparationRequest,
} from './brain-folder-preparation.ts';
import {
  AnsweredSchema,
  BRAIN_ANSWER_SCHEMAS,
  type BrainAnswer,
  type BrainCheckDiscovery,
  type BrainQuestion,
  type BrainQuestionKind,
  type CheckedBrain,
  type FolderCheckAnswer,
  type FolderPlace,
} from './questions.ts';

export const BRAIN_CHECK_BOUND_MS = 2_000;
export const BRAIN_CHECK_LISTING_HELPERS = 4;
export const BRAIN_CHECK_NAMING_HELPERS = 2;

type NamingQuestion = Extract<BrainQuestionKind, 'name-candidates' | 'entry' | 'name-brains'>;

const NAMEABLE_WHEN_IT_CLEARS = {
  'not-yet-named': true,
  'folder-missing': true,
  'folder-unreadable': true,
  'marker-unreadable': true,
  'newer-schema': false,
  'unreadable-database': false,
  'import-incomplete': false,
  'folder-changed': false,
  'folder-newer-release': false,
  'unknown-layout': false,
  'database-busy': false,
  'not-answered': false,
  converted: false,
  'legacy-database-only': false,
} as const satisfies Record<UnavailableLocalBrain['reason'], boolean>;

const nameableWhenItClears = ({ entry }: CheckedBrain): boolean =>
  entry.kind === 'unavailable' && NAMEABLE_WHEN_IT_CLEARS[entry.reason];

export type BrainCheckOutcome<Answer> =
  | { readonly kind: 'answered'; readonly value: Answer }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'aborted' };

export type BrainChecksEvent =
  | { readonly event: 'brain-checks.helper-started' }
  | {
      readonly event: 'brain-checks.helper-ended';
      readonly code: number | null;
      readonly signal: string | null;
      readonly asked: boolean;
      readonly answering: boolean;
    }
  | { readonly event: 'brain-checks.helper-unstarted'; readonly code: string }
  | {
      readonly event: 'brain-checks.unanswered';
      readonly question: Exclude<BrainQuestionKind, 'name-brains'>;
    }
  | {
      readonly event: 'brain-checks.unanswered';
      readonly question: 'name-brains';
      readonly waitingOn: readonly NamingQuestion[];
    }
  | {
      readonly event: 'brain-checks.no-answer';
      readonly question: BrainQuestionKind;
      readonly cause: 'failed' | 'invalid-answer' | 'listing-limit';
    }
  | { readonly event: 'brain-checks.late-answer'; readonly question: BrainQuestionKind }
  | {
      readonly event: 'brain-checks.naming-failed';
      readonly brainId: string;
      readonly failure: string;
    }
  | { readonly event: 'brain-checks.helpers-not-exited'; readonly count: number };

export interface BrainNaming extends BackfillLocalBrainsResult {
  readonly unnamed: number;
}

export interface BrainChecksOptions {
  readonly fork: () => ChildProcess;
  readonly discovery: BrainCheckDiscovery;
  readonly boundMs?: number;
  readonly bound?: () => Promise<void>;
  readonly exitWait?: () => Promise<void>;
  readonly listingHelpers?: number;
  readonly onLateAnswer?: (checked: CheckedBrain) => void;
  readonly changes?: () => number;
  readonly onBindingRefusal?: (message: string) => void;
  readonly event?: (fields: BrainChecksEvent, message: string) => void;
}

export interface BrainChecks {
  processes(): readonly { readonly pid: number; readonly startedAt: string }[];
  list(): Promise<CheckedBrain[]>;
  lookup(brainId: string, signal: AbortSignal): Promise<BrainCheckOutcome<LocalBrainLookup>>;
  folder(brainId: string, signal: AbortSignal): Promise<BrainCheckOutcome<FolderCheckAnswer>>;
  place(folder: string, signal: AbortSignal): Promise<BrainCheckOutcome<FolderPlace>>;
  prepareFolder(
    request: FolderPreparationRequest,
    signal: AbortSignal,
  ): Promise<BrainCheckOutcome<FolderPreparation>>;
  undoFolder(
    folder: string,
    made: FolderMade,
    signal: AbortSignal,
  ): Promise<BrainCheckOutcome<{ readonly undone: boolean }>>;
  realPath(path: string): Promise<string | undefined>;
  nameBrains(): Promise<BrainCheckOutcome<BrainNaming>>;
  startingPlace(cwd: string, signal: AbortSignal): Promise<StartingPlace | undefined>;
  holdChecksDuring<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export class BrainListUnreadError extends Error {
  constructor() {
    super('Checking the brains on this computer did not finish; try again.');
    this.name = 'BrainListUnreadError';
  }
}

interface Pending {
  readonly id: number;
  readonly kind: BrainQuestionKind;
  readonly settle: (outcome: BrainCheckOutcome<unknown>) => void;
}

interface Helper {
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  question: Pending | undefined;
  ended: boolean;
  endedByAsker: boolean;
}

interface Shared {
  readonly id: number;
  readonly outcome: Promise<BrainCheckOutcome<unknown>>;
  readonly helper: Helper;
  waiting: number;
  held: boolean;
}

interface ToCheck {
  readonly brainId: string;
  readonly unanswered: UnavailableLocalBrain;
}

interface Round {
  readonly entries: CheckedBrain[];
  readonly brainIds: ReadonlySet<string>;
  readonly inTime: ReadonlyMap<string, CheckedBrain>;
  readonly usedKept: ReadonlyMap<string, CheckedBrain>;
}

interface Check {
  readonly brain: ToCheck;
  readonly settled: Promise<void>;
  outcome: BrainCheckOutcome<BrainAnswer<'entry'>> | undefined;
  late: boolean;
}

const UNANSWERED = { kind: 'unanswered' } as const;
const ABORTED = { kind: 'aborted' } as const;

function boundedFailureCode(code: unknown): string {
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,40}$/.test(code) ? code : 'unknown';
}

function failureCode(error: unknown): string {
  return boundedFailureCode((error as { code?: unknown } | null)?.code);
}

export function notAnsweredEntry(brain: RecordedLocalBrain): UnavailableLocalBrain {
  return {
    kind: 'unavailable',
    reason: 'not-answered',
    directory: brain.directory,
    projectId: brain.projectId,
    ...(brain.alias === undefined ? {} : { alias: brain.alias }),
    contentRoot: brain.contentRoot,
    ...(brain.name === undefined ? {} : { name: brain.name }),
    ...(brain.description === undefined ? {} : { description: brain.description }),
    ...(brain.lastOpenedAt === undefined ? {} : { lastOpenedAt: brain.lastOpenedAt }),
    ...(brain.createdAt === undefined ? {} : { createdAt: brain.createdAt }),
    message: `The folder ${brain.contentRoot} has not answered yet, so its brain cannot be used right now; try again in a moment.`,
  };
}

function toCheck(record: LocalBrainRecord): ToCheck | undefined {
  if (record.kind === 'recorded')
    return { brainId: record.projectId, unanswered: notAnsweredEntry(record) };
  if (
    record.kind === 'unavailable' &&
    record.reason === 'database-busy' &&
    record.projectId !== undefined
  )
    return { brainId: record.projectId, unanswered: record };
  return undefined;
}

export function createBrainChecks(options: BrainChecksOptions): BrainChecks {
  const boundMs = options.boundMs ?? BRAIN_CHECK_BOUND_MS;
  const startTimer = (
    ms: number,
    injected: (() => Promise<void>) | undefined,
  ): { readonly fired: Promise<void>; readonly cancel: () => void } => {
    if (injected !== undefined) return { fired: injected(), cancel: () => undefined };
    const { promise: fired, resolve: fire } = Promise.withResolvers<void>();
    const timer = setTimeout(fire, ms);
    timer.unref();
    return { fired, cancel: () => clearTimeout(timer) };
  };
  const startBound = () => startTimer(boundMs, options.bound);
  const listingHelpers = options.listingHelpers ?? BRAIN_CHECK_LISTING_HELPERS;
  const event = options.event ?? (() => undefined);
  const helpers = new Set<Helper>();
  const pendingExits = new Map<Promise<void>, { child: ChildProcess; startedAt: string }>();
  const endedWhileAnswering = new Set<Promise<void>>();
  const shared = new Map<string, Shared>();
  const checks = new Map<string, Check>();
  const kept = new Map<string, CheckedBrain>();
  const answering = new Set<Promise<BrainCheckOutcome<unknown>>>();
  let detaches = 0;
  let detachesEnded: PromiseWithResolvers<void> | undefined;
  let nextId = 0;
  let closed = false;
  const namingRoots = new Set<string>();

  const ended = (helper: Helper, code: number | null, signal: string | null) => {
    if (helper.ended) return;
    helper.ended = true;
    helpers.delete(helper);
    const question = helper.question;
    helper.question = undefined;
    if (question !== undefined && pendingExits.has(helper.exited))
      endedWhileAnswering.add(helper.exited);
    event(
      {
        event: 'brain-checks.helper-ended',
        code,
        signal,
        asked: helper.endedByAsker,
        answering: question !== undefined,
      },
      'a brain check helper ended',
    );
    question?.settle(UNANSWERED);
  };

  const end = (helper: Helper) => {
    if (helper.ended) return;
    helper.endedByAsker = true;
    helper.child.kill('SIGKILL');
    ended(helper, null, null);
  };

  const freed = (helper: Helper) => {
    helper.question = undefined;
    if (closed) return end(helper);
    const idle = [...helpers].filter((other) => other !== helper && other.question === undefined);
    if (idle.length > 0) end(helper);
  };

  const noAnswer = (
    question: BrainQuestionKind,
    cause: 'failed' | 'invalid-answer' | 'listing-limit',
  ) =>
    event(
      { event: 'brain-checks.no-answer', question, cause },
      'a brain check ended with no answer',
    );

  const answered = (helper: Helper, message: unknown) => {
    const question = helper.question;
    const parsed = AnsweredSchema.safeParse(message);
    if (question === undefined || !parsed.success || parsed.data.id !== question.id) return;
    if ('failed' in parsed.data) {
      freed(helper);
      noAnswer(question.kind, 'failed');
      return question.settle(UNANSWERED);
    }
    const answer = BRAIN_ANSWER_SCHEMAS[question.kind].safeParse(parsed.data.answer);
    freed(helper);
    if (!answer.success) {
      noAnswer(question.kind, 'invalid-answer');
      return question.settle(UNANSWERED);
    }
    question.settle({ kind: 'answered', value: answer.data });
  };

  const started = (): Helper | undefined => {
    let child: ChildProcess;
    try {
      child = options.fork();
    } catch (error) {
      const code = failureCode(error);
      event(
        { event: 'brain-checks.helper-unstarted', code },
        'a brain check helper could not start',
      );
      return undefined;
    }
    const { promise: exited, resolve: resolveExit } = Promise.withResolvers<void>();
    pendingExits.set(exited, { child, startedAt: new Date().toISOString() });
    const exit = () => {
      pendingExits.delete(exited);
      endedWhileAnswering.delete(exited);
      resolveExit();
    };
    const helper: Helper = {
      child,
      exited,
      question: undefined,
      ended: false,
      endedByAsker: false,
    };
    helpers.add(helper);
    child.on('message', (message) => answered(helper, message));
    child.on('exit', (code, signal) => {
      exit();
      ended(helper, code, signal);
    });
    child.on('error', (error) => {
      if (child.pid === undefined) exit();
      if (!helper.ended)
        event(
          { event: 'brain-checks.helper-unstarted', code: failureCode(error) },
          'a brain check helper could not start or be reached',
        );
      ended(helper, null, null);
    });
    event({ event: 'brain-checks.helper-started' }, 'a brain check helper started');
    return helper;
  };

  const send = (question: BrainQuestion): Shared | undefined => {
    if (closed) return undefined;
    const helper = [...helpers].find((candidate) => candidate.question === undefined) ?? started();
    if (helper === undefined) return undefined;
    const { promise, resolve } = Promise.withResolvers<BrainCheckOutcome<unknown>>();
    answering.add(promise);
    void promise.then(() => answering.delete(promise));
    const id = nextId++;
    helper.question = { id, kind: question.kind, settle: resolve };
    try {
      helper.child.send({ id, question });
    } catch {
      end(helper);
    }
    return { id, outcome: promise, helper, waiting: 0, held: false };
  };

  const ask = <Kind extends BrainQuestionKind>(
    question: Extract<BrainQuestion, { readonly kind: Kind }>,
    how: { readonly key?: string; readonly signal?: AbortSignal } = {},
  ): Promise<BrainCheckOutcome<BrainAnswer<Kind>>> => {
    const { key, signal } = how;
    if (signal?.aborted) return Promise.resolve(ABORTED);
    const detachesOver = detachesEnded?.promise;
    if (detachesOver !== undefined)
      return new Promise((resolve) => {
        const leave = () => resolve(ABORTED);
        signal?.addEventListener('abort', leave, { once: true });
        void detachesOver.then(() => {
          signal?.removeEventListener('abort', leave);
          if (!signal?.aborted) resolve(ask(question, how));
        });
      });
    let asked = key === undefined ? undefined : shared.get(key);
    if (asked === undefined) {
      const sent = send(question);
      if (sent === undefined) return Promise.resolve(UNANSWERED);
      asked = sent;
      if (key !== undefined) {
        shared.set(key, sent);
        void sent.outcome.then(() => {
          if (shared.get(key) === sent) shared.delete(key);
        });
      }
    }
    const outcome = asked.outcome as Promise<BrainCheckOutcome<BrainAnswer<Kind>>>;
    if (signal === undefined) {
      asked.held = true;
      return outcome;
    }
    const waited = asked;
    waited.waiting += 1;
    return new Promise((resolve) => {
      const leave = () => {
        waited.waiting -= 1;
        if (waited.waiting === 0 && !waited.held) {
          if (key !== undefined && shared.get(key) === waited) shared.delete(key);
          if (waited.helper.question?.id === waited.id) end(waited.helper);
        }
        resolve(ABORTED);
      };
      signal.addEventListener('abort', leave, { once: true });
      void outcome.then((value) => {
        signal.removeEventListener('abort', leave);
        if (!signal.aborted) {
          waited.waiting -= 1;
          resolve(value);
        }
      });
    });
  };

  const answersSettled = async () => {
    if (answering.size > 0) {
      const timer = startBound();
      try {
        await Promise.race([Promise.all(answering), timer.fired]);
      } finally {
        timer.cancel();
      }
      const unanswered = [...helpers].filter((helper) => helper.question !== undefined);
      for (const helper of unanswered) end(helper);
    }
    if (endedWhileAnswering.size === 0) return;
    const wait = startTimer(BRAIN_CHECK_EXIT_WAIT_MS, options.exitWait);
    try {
      await Promise.race([Promise.all(endedWhileAnswering), wait.fired]);
    } finally {
      wait.cancel();
    }
  };

  const discovery = options.discovery;
  const entryKey = (brainId: string) => `entry:${brainId}`;
  const askEntry = (brainId: string) =>
    ask({ kind: 'entry', discovery, name: brainId }, { key: entryKey(brainId) });

  const nameBrains = async (
    outstanding: Set<{ readonly kind: NamingQuestion }>,
  ): Promise<
    BrainCheckOutcome<{ readonly result: BrainNaming; readonly bindingRefusal?: string }>
  > => {
    const waitFor = async <Answer>(kind: NamingQuestion, asked: Promise<Answer>) => {
      const pending = { kind };
      outstanding.add(pending);
      try {
        return await asked;
      } finally {
        outstanding.delete(pending);
      }
    };
    const listed = await waitFor('name-candidates', ask({ kind: 'name-candidates', discovery }));
    if (listed.kind !== 'answered') return listed;
    const waiting = [...listed.value.candidates];
    const failed: BackfillLocalBrainsResult['failed'][number][] = [];
    let named = 0;
    let unnamed = 0;
    let bindingRefusal = listed.value.bindingRefusal;
    const take = () => {
      if (namingRoots.size >= BRAIN_CHECK_NAMING_HELPERS) return undefined;
      const next = waiting.findIndex(({ rootPath }) => !namingRoots.has(rootPath));
      return next === -1 ? undefined : waiting.splice(next, 1)[0];
    };
    const nameOne = async (brainId: string) => {
      const outcome = await waitFor('entry', askEntry(brainId));
      if (outcome.kind !== 'answered') {
        unnamed += 1;
        return;
      }
      const { checked, binding } = outcome.value;
      if (checked === null || binding === undefined) return;
      const nameable = nameableWhenItClears(checked);
      const answer = await waitFor(
        'name-brains',
        ask({ kind: 'name-brains', discovery, checked: [{ entry: checked.entry, binding }] }),
      );
      if (answer.kind !== 'answered') {
        if (nameable) unnamed += 1;
        return;
      }
      for (const failure of answer.value.result.failed)
        event(
          {
            event: 'brain-checks.naming-failed',
            brainId: failure.projectId,
            failure: boundedFailureCode(failure.code),
          },
          'a brain could not be named because its name could not be written',
        );
      named += answer.value.result.named;
      if (nameable && answer.value.result.named === 0) unnamed += 1;
      failed.push(...answer.value.result.failed);
      bindingRefusal ??= answer.value.bindingRefusal;
    };
    const nameEachChecked = async () => {
      for (let candidate = take(); candidate !== undefined; candidate = take()) {
        namingRoots.add(candidate.rootPath);
        await nameOne(candidate.projectId);
        namingRoots.delete(candidate.rootPath);
      }
    };
    await Promise.all(Array.from({ length: BRAIN_CHECK_NAMING_HELPERS }, nameEachChecked));
    unnamed += waiting.length;
    const result = { named, failed, unnamed };
    return {
      kind: 'answered',
      value: bindingRefusal === undefined ? { result } : { result, bindingRefusal },
    };
  };

  const lateAnswer = (check: Check) => {
    const { outcome } = check;
    if (outcome?.kind !== 'answered') return;
    event({ event: 'brain-checks.late-answer', question: 'entry' }, 'a brain check answered late');
    if (outcome.value.checked === null) return;
    kept.set(check.brain.brainId, outcome.value.checked);
    options.onLateAnswer?.(outcome.value.checked);
  };

  const checkOf = (brain: ToCheck): { check: Check; earlier: boolean } => {
    const inFlight = checks.get(brain.brainId);
    if (inFlight !== undefined) return { check: inFlight, earlier: true };
    if (!shared.has(entryKey(brain.brainId)) && checks.size >= listingHelpers) {
      noAnswer('entry', 'listing-limit');
      const refused: Check = {
        brain,
        outcome: UNANSWERED,
        late: false,
        settled: Promise.resolve(),
      };
      return { check: refused, earlier: false };
    }
    const asked = askEntry(brain.brainId);
    const check: Check = {
      brain,
      outcome: undefined,
      late: false,
      settled: asked.then((outcome) => {
        check.outcome = outcome;
        if (checks.get(brain.brainId) === check) checks.delete(brain.brainId);
        if (check.late) lateAnswer(check);
      }),
    };
    checks.set(brain.brainId, check);
    return { check, earlier: false };
  };

  const answerFor = (
    brain: ToCheck,
    check: Check,
    earlier: boolean,
    round: {
      inTime: Map<string, CheckedBrain>;
      usedKept: Map<string, CheckedBrain>;
      waitedOut: ReadonlySet<string>;
    },
  ): CheckedBrain[] => {
    const outcome = earlier ? undefined : check.outcome;
    if (outcome?.kind === 'answered') {
      if (outcome.value.checked === null) return [];
      round.inTime.set(brain.brainId, outcome.value.checked);
      return [outcome.value.checked];
    }
    if (!earlier && outcome === undefined) {
      check.late = true;
      if (round.waitedOut.has(brain.brainId))
        event(
          { event: 'brain-checks.unanswered', question: 'entry' },
          'a brain check did not answer within the bound',
        );
    }
    const keptAnswer = kept.get(brain.brainId);
    if (keptAnswer === undefined) return [{ entry: brain.unanswered }];
    round.usedKept.set(brain.brainId, keptAnswer);
    return [keptAnswer];
  };

  const roundAnswered = (round: Round) => {
    for (const [brainId, used] of round.usedKept)
      if (kept.get(brainId) === used) kept.delete(brainId);
    for (const brainId of round.inTime.keys()) kept.delete(brainId);
    for (const brainId of kept.keys()) if (!round.brainIds.has(brainId)) kept.delete(brainId);
  };

  const roundDiscarded = (round: Round) => {
    for (const [brainId, checked] of round.inTime) kept.set(brainId, checked);
  };

  const runRound = async (): Promise<Round> => {
    const timer = startBound();
    let expired = false;
    const bound = timer.fired.then(() => {
      expired = true;
    });
    try {
      const records = await ask({ kind: 'records', discovery });
      if (records.kind !== 'answered') throw new BrainListUnreadError();
      if (records.value.bindingRefusal !== undefined)
        options.onBindingRefusal?.(records.value.bindingRefusal);
      const listed = records.value.records.map((record) => ({
        record,
        toCheck: toCheck(record),
      }));
      const asked = new Map<string, { check: Check; earlier: boolean }>();
      const waitedOut = new Set<string>();
      for (const { toCheck: brain } of listed) {
        if (brain === undefined) continue;
        if (expired) break;
        const found = checkOf(brain);
        asked.set(brain.brainId, found);
        if (found.earlier) continue;
        await Promise.race([found.check.settled, bound]);
        if (found.check.outcome === undefined) waitedOut.add(brain.brainId);
      }
      for (const { toCheck: brain } of listed)
        if (brain !== undefined && !asked.has(brain.brainId))
          asked.set(brain.brainId, checkOf(brain));
      const round = {
        inTime: new Map<string, CheckedBrain>(),
        usedKept: new Map<string, CheckedBrain>(),
        waitedOut,
      };
      const entries = listed.flatMap(({ record, toCheck: brain }): CheckedBrain[] => {
        if (brain === undefined) return record.kind === 'recorded' ? [] : [{ entry: record }];
        const found = asked.get(brain.brainId);
        return found === undefined ? [] : answerFor(brain, found.check, found.earlier, round);
      });
      return { entries, brainIds: new Set(asked.keys()), ...round };
    } finally {
      timer.cancel();
    }
  };

  const changes = options.changes ?? (() => 0);
  const runListing = async (): Promise<CheckedBrain[]> => {
    for (;;) {
      const seen = changes();
      const round = await runRound();
      if (changes() === seen) {
        roundAnswered(round);
        return round.entries;
      }
      roundDiscarded(round);
    }
  };

  return {
    processes: () =>
      Array.from(pendingExits.values()).flatMap(({ child, startedAt }) =>
        child.pid === undefined ? [] : [{ pid: child.pid, startedAt }],
      ),
    list: runListing,
    lookup: (brainId, signal) =>
      ask({ kind: 'lookup', discovery, brainId }, { key: `lookup:${brainId}`, signal }),
    async folder(brainId, signal) {
      const listing = checks.get(brainId);
      if (listing !== undefined) {
        const { promise: left, resolve: leave } = Promise.withResolvers<void>();
        signal.addEventListener('abort', () => leave(), { once: true });
        await Promise.race([listing.settled, left]);
        if (signal.aborted) return ABORTED;
      }
      return ask({ kind: 'folder', discovery, brainId }, { key: `folder:${brainId}`, signal });
    },
    place: (folder, signal) =>
      ask({ kind: 'place', folder, discovery }, { key: `place:${folder}`, signal }),
    prepareFolder: ({ folder, source }, signal) =>
      ask({ kind: 'prepare-folder', folder, source, discovery }, { signal }),
    undoFolder: (folder, made, signal) => ask({ kind: 'undo-folder', folder, made }, { signal }),
    async realPath(path) {
      const outcome = await ask({ kind: 'real-path', path }, { key: `real-path:${path}` });
      return outcome.kind === 'answered' ? (outcome.value.path ?? undefined) : undefined;
    },
    async nameBrains() {
      const timer = startBound();
      const outstanding = new Set<{ readonly kind: NamingQuestion }>();
      const run = nameBrains(outstanding);
      try {
        const outcome = await Promise.race([run, timer.fired.then(() => 'expired' as const)]);
        if (outcome === 'expired') {
          event(
            {
              event: 'brain-checks.unanswered',
              question: 'name-brains',
              waitingOn: [...new Set(Array.from(outstanding, ({ kind }) => kind))].toSorted(),
            },
            'naming brains did not answer within the bound',
          );
          return UNANSWERED;
        }
        if (outcome.kind !== 'answered') return outcome;
        if (outcome.value.bindingRefusal !== undefined)
          options.onBindingRefusal?.(outcome.value.bindingRefusal);
        return { kind: 'answered', value: outcome.value.result };
      } finally {
        timer.cancel();
      }
    },
    async startingPlace(cwd, signal) {
      const outcome = await ask(
        { kind: 'starting-place', cwd, stateRoot: discovery.stateRoot },
        { signal },
      );
      return outcome.kind === 'answered' ? outcome.value : undefined;
    },
    async holdChecksDuring(work) {
      detachesEnded ??= Promise.withResolvers<void>();
      const ended = detachesEnded;
      detaches += 1;
      try {
        await answersSettled();
        return await work();
      } finally {
        detaches -= 1;
        if (detaches === 0) {
          detachesEnded = undefined;
          ended.resolve();
        }
      }
    },
    async close() {
      closed = true;
      for (const helper of helpers) end(helper);
      if (pendingExits.size === 0) return;
      const wait = startTimer(BRAIN_CHECK_EXIT_WAIT_MS, options.exitWait);
      try {
        await Promise.race([Promise.all(pendingExits.keys()), wait.fired]);
      } finally {
        wait.cancel();
      }
      if (pendingExits.size > 0)
        event(
          { event: 'brain-checks.helpers-not-exited', count: pendingExits.size },
          'brain check helpers had not exited when closing',
        );
    },
  };
}
