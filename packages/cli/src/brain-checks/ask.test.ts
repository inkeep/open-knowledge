import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  type LocalBrainEntry,
  localBrainEntry,
  localBrainsRoot,
  openLocalBrain,
  recordImportedBrain,
} from '@inkeep/openknowledge-local-brain';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  BRAIN_CHECK_NAMING_HELPERS,
  type BrainChecksEvent,
  BrainListUnreadError,
  createBrainChecks,
} from './ask.ts';
import {
  BUILT_HELPER,
  type HeldBrainChecks,
  type HeldRead,
  heldBrainChecks,
  heldRead,
  STAND_IN_HELPER,
} from './brain-checks.test-helper.ts';
import { AskedSchema, type BrainQuestion, type CheckedBrain } from './questions.ts';
import { STAND_IN_ENV } from './stand-in.test-helper.ts';

const HELPER_START_LIMIT_MS = 30_000;
const QUIET_STORE_LIMIT_MS = 15_000;
const QUIET_STORE_POLL_MS = 250;

let home: string;
let stateRoot: string;
let held: HeldBrainChecks[];
let reads: HeldRead[];
let releases: (() => void)[];

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-brain-checks-')));
  stateRoot = join(home, '.openknowledge');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  held = [];
  reads = [];
  releases = [];
});

afterEach(() => vi.unstubAllEnvs());

afterEach(async () => {
  for (const release of releases) release();
  for (const checks of held) await checks.close();
  for (const read of reads) await read.close();
  rmSync(home, { recursive: true, force: true });
});

interface Brain {
  readonly brainId: string;
  readonly folder: string;
}

async function folderBrain(
  name: string,
  alias: 'named' | 'unnamed' = 'named',
  description?: string,
): Promise<Brain> {
  const folder = join(home, name);
  mkdirSync(join(folder, '.openknowledge'), { recursive: true });
  writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(folder, 'note.md'), `# ${name}\n`);
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  if (description !== undefined) await brain.updateDetails({ description });
  brain.close();
  if (alias === 'named')
    await recordImportedBrain({
      projectsRoot: localBrainsRoot(stateRoot),
      projectId: brain.projectId,
      contentRoot: brain.folder,
    });
  return { brainId: brain.projectId, folder: realpathSync.native(folder) };
}

async function unnameableBrain(name: string): Promise<Brain> {
  const brain = await folderBrain(name, 'unnamed');
  mkdirSync(join(localBrainsRoot(stateRoot), brain.brainId, 'local.json'));
  expect(localBrainEntry(brain.brainId, { stateRoot })).toMatchObject({
    reason: 'not-yet-named',
  });
  return brain;
}

function namingFailures(events: readonly BrainChecksEvent[]): BrainChecksEvent[] {
  return events.filter(({ event }) => event === 'brain-checks.naming-failed');
}

function namingFailureOf(brain: Brain) {
  return {
    event: 'brain-checks.naming-failed',
    brainId: brain.brainId,
    failure: expect.stringMatching(/^E[A-Z]+$/),
  };
}

async function twoBrains(): Promise<[Brain, Brain]> {
  const one = await folderBrain('alpha');
  const two = await folderBrain('beta');
  return one.brainId < two.brainId ? [one, two] : [two, one];
}

const neverEnds = () => new Promise<void>(() => undefined);

function heldBounds() {
  const pending: (() => void)[] = [];
  return {
    bound: () => new Promise<void>((fire) => pending.push(fire)),
    fire: () => {
      const next = pending.shift();
      if (next === undefined) throw new Error('no listing is waiting on its bound');
      next();
    },
  };
}

function checksWith(
  standIn: Record<string, string>,
  extra: {
    bound?: () => Promise<void>;
    exitWait?: () => Promise<void>;
    onLateAnswer?: (checked: CheckedBrain) => void;
    listingHelpers?: number;
    changes?: () => number;
    event?: (fields: BrainChecksEvent) => void;
  } = {},
  helper = STAND_IN_HELPER,
): HeldBrainChecks {
  const checks = heldBrainChecks({
    env: { ...process.env, HOME: home, USERPROFILE: home, ...standIn },
    cwd: home,
    helper,
    discovery: { stateRoot },
    ...extra,
  });
  held.push(checks);
  return checks;
}

async function holdFor(
  brain: Brain,
  question: 'entry' | 'name-brains' = 'entry',
): Promise<{ read: HeldRead; env: Record<string, string> }> {
  const read = await heldRead(home);
  reads.push(read);
  return {
    read,
    env: {
      [STAND_IN_ENV.name]: brain.brainId,
      [STAND_IN_ENV.kind]: question,
      [STAND_IN_ENV.hold]: read.path,
    },
  };
}

function entryOf(listed: readonly CheckedBrain[], brain: Brain): LocalBrainEntry | undefined {
  return listed.find(({ entry }) => entry.projectId === brain.brainId)?.entry;
}

function renameInWal(brain: Brain, name: string): string {
  const file = join(localBrainsRoot(stateRoot), brain.brainId, 'project.sqlite');
  using reader = new DatabaseSync(file, { readOnly: true });
  using writer = new DatabaseSync(file);
  writer.prepare('UPDATE brains SET name = ? WHERE brain_id = ?').run(name, brain.brainId);
  reader.exec('BEGIN');
  expect(reader.prepare('SELECT name FROM brains WHERE brain_id = ?').get(brain.brainId)).toEqual({
    name,
  });
  return file;
}

function recordedCreatedAt(brain: Brain): number {
  using reader = new DatabaseSync(
    join(localBrainsRoot(stateRoot), brain.brainId, 'project.sqlite'),
    { readOnly: true },
  );
  const createdAt = reader
    .prepare('SELECT created_at FROM brains WHERE brain_id = ?')
    .get(brain.brainId)?.created_at;
  if (typeof createdAt !== 'number')
    throw new Error(`No record says when brain ${brain.brainId} was created.`);
  return createdAt;
}

test('repeated checks of a quiescent imported brain leave its WAL index untouched', async () => {
  const brain = await folderBrain('wiki');
  const file = renameInWal(brain, 'From WAL');
  expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
  const { checks } = checksWith({}, { bound: neverEnds }, BUILT_HELPER);
  const expected = { kind: 'imported', projectId: brain.brainId, name: 'From WAL' };
  expect(entryOf(await checks.list(), brain)).toMatchObject(expected);
  const indexModified = () => statSync(`${file}-shm`, { bigint: true }).mtimeNs;
  await vi.waitFor(
    async () => {
      const settled = indexModified();
      expect(entryOf(await checks.list(), brain)).toMatchObject(expected);
      expect(indexModified()).toBe(settled);
    },
    { timeout: QUIET_STORE_LIMIT_MS, interval: QUIET_STORE_POLL_MS },
  );
  const before = indexModified();

  expect(entryOf(await checks.list(), brain)).toMatchObject(expected);
  const signal = new AbortController().signal;
  expect(await checks.lookup(brain.brainId, signal)).toMatchObject({
    kind: 'answered',
    value: { kind: 'imported', contentRoot: brain.folder },
  });
  expect(await checks.folder(brain.brainId, signal)).toMatchObject({
    kind: 'answered',
    value: {
      kind: 'present',
      contentRoot: brain.folder,
      directoryIdentity: expect.stringMatching(/^(full-match|same-without-second-part)$/),
    },
  });
  expect(await checks.place(brain.folder, signal)).toMatchObject({
    kind: 'answered',
    value: { kind: 'found', brainId: brain.brainId },
  });
  expect(indexModified()).toBe(before);
});

test('a fresh listing reads WAL-only changes and notices a missing folder', async () => {
  const brain = await folderBrain('wiki');
  const { checks } = checksWith({}, { bound: neverEnds }, BUILT_HELPER);
  renameInWal(brain, 'First name');
  expect(entryOf(await checks.list(), brain)).toMatchObject({
    kind: 'imported',
    name: 'First name',
  });

  renameInWal(brain, 'Second name');
  expect.soft(entryOf(await checks.list(), brain)).toMatchObject({
    kind: 'imported',
    name: 'Second name',
  });

  renameSync(brain.folder, join(home, 'moved'));
  expect.soft(entryOf(await checks.list(), brain)).toMatchObject({
    kind: 'unavailable',
    reason: 'folder-missing',
  });
});

test("a folder that never answers is listed as not answered, with what its brain's record says, while its check is still held", async () => {
  const brain = await folderBrain('stuck', 'named', 'Runbooks kept in a slow folder');
  const createdAt = recordedCreatedAt(brain);
  const hold = await holdFor(brain);
  const bounds = heldBounds();
  const { checks } = checksWith(hold.env, { bound: bounds.bound });

  const listing = checks.list();
  releases.push((await hold.read.engaged()).release);
  bounds.fire();

  expect(entryOf(await listing, brain)).toEqual({
    kind: 'unavailable',
    reason: 'not-answered',
    directory: join(localBrainsRoot(stateRoot), brain.brainId),
    projectId: brain.brainId,
    alias: 'stuck',
    name: 'stuck',
    description: 'Runbooks kept in a slow folder',
    createdAt,
    contentRoot: brain.folder,
    message: expect.stringContaining('has not answered yet'),
  });
});

test('a late answer is announced, used once by the next listing whose own check is still held, and then dropped', async () => {
  const brain = await folderBrain('slow');
  const hold = await holdFor(brain);
  const bounds = heldBounds();
  const late: CheckedBrain[] = [];
  const { checks } = checksWith(hold.env, {
    bound: bounds.bound,
    onLateAnswer: (checked) => late.push(checked),
  });

  const first = checks.list();
  const firstRead = await hold.read.engaged();
  releases.push(firstRead.release);
  bounds.fire();
  expect(entryOf(await first, brain)).toMatchObject({ reason: 'not-answered' });

  firstRead.release();
  await expect
    .poll(() => late.map(({ entry }) => entry.kind), { timeout: HELPER_START_LIMIT_MS })
    .toEqual(['imported']);

  const second = checks.list();
  releases.push((await hold.read.engaged()).release);
  bounds.fire();
  expect(entryOf(await second, brain)).toMatchObject({
    kind: 'imported',
    projectId: brain.brainId,
  });

  const third = checks.list();
  expect(entryOf(await third, brain)).toMatchObject({ reason: 'not-answered' });
});

test('a late answer is listed by the next listing even when a change heard during that listing makes it list again', async () => {
  const brain = await folderBrain('slow');
  const hold = await holdFor(brain);
  const bounds = heldBounds();
  const late: CheckedBrain[] = [];
  let changes = 0;
  const { checks } = checksWith(hold.env, {
    bound: bounds.bound,
    onLateAnswer: (checked) => late.push(checked),
    changes: () => changes,
  });

  const first = checks.list();
  const firstRead = await hold.read.engaged();
  releases.push(firstRead.release);
  bounds.fire();
  expect(entryOf(await first, brain)).toMatchObject({ reason: 'not-answered' });
  firstRead.release();
  await expect
    .poll(() => late.map(({ entry }) => entry.kind), { timeout: HELPER_START_LIMIT_MS })
    .toEqual(['imported']);

  const second = checks.list();
  releases.push((await hold.read.engaged()).release);
  changes += 1;
  bounds.fire();

  expect(entryOf(await second, brain)).toMatchObject({
    kind: 'imported',
    projectId: brain.brainId,
  });
});

test('an open of a brain whose folder a listing is still checking waits for that check and starts no second helper on the folder', async () => {
  const brain = await folderBrain('opened');
  const hold = await holdFor(brain);
  const bounds = heldBounds();
  const { checks, children } = checksWith(hold.env, { bound: bounds.bound });

  const listing = checks.list();
  const held = await hold.read.engaged();
  releases.push(held.release);
  const opening = checks.folder(brain.brainId, new AbortController().signal);

  expect(children).toHaveLength(1);
  held.release();
  expect(await opening).toMatchObject({ kind: 'answered', value: { kind: 'present' } });
  expect(entryOf(await listing, brain)).toMatchObject({ kind: 'imported' });
});

test("an open waiting on a listing's check of its folder ends as aborted when its window cancels", async () => {
  const brain = await folderBrain('canceled');
  const hold = await holdFor(brain);
  const bounds = heldBounds();
  const { checks, children } = checksWith(hold.env, { bound: bounds.bound });

  void checks.list();
  releases.push((await hold.read.engaged()).release);
  const cancel = new AbortController();
  const opening = checks.folder(brain.brainId, cancel.signal);
  cancel.abort();

  expect(await opening).toEqual({ kind: 'aborted' });
  expect(children).toHaveLength(1);
});

test("one folder that never answers does not stop another folder's check", async () => {
  const [stuck, healthy] = await twoBrains();
  const hold = await holdFor(stuck);
  const bounds = heldBounds();
  const late: CheckedBrain[] = [];
  const { checks } = checksWith(hold.env, {
    bound: bounds.bound,
    onLateAnswer: (checked) => late.push(checked),
  });

  const first = checks.list();
  releases.push((await hold.read.engaged()).release);
  bounds.fire();
  await first;
  await expect
    .poll(() => late.map(({ entry }) => entry.projectId), { timeout: HELPER_START_LIMIT_MS })
    .toEqual([healthy.brainId]);

  const second = await checks.list();
  expect(entryOf(second, stuck)).toMatchObject({ reason: 'not-answered' });
  expect(entryOf(second, healthy)).toMatchObject({ kind: 'imported', projectId: healthy.brainId });
});

test("a window's folder that never answers does not take a listing's helper from another brain's check", async () => {
  const healthy = await folderBrain('healthy');
  const windowFolder = join(home, 'window-folder');
  const read = await heldRead(home);
  reads.push(read);
  const { checks } = checksWith(
    {
      [STAND_IN_ENV.kind]: 'real-path',
      [STAND_IN_ENV.name]: windowFolder,
      [STAND_IN_ENV.hold]: read.path,
    },
    { bound: heldBounds().bound, listingHelpers: 1 },
  );

  void checks.realPath(windowFolder);
  releases.push((await read.engaged()).release);

  expect(entryOf(await checks.list(), healthy)).toMatchObject({
    kind: 'imported',
    projectId: healthy.brainId,
  });
});

test('a helper that dies leaves the brain it was asked about not answered, and a new helper checks the next brain', async () => {
  const [dying, healthy] = await twoBrains();
  const { checks } = checksWith(
    { [STAND_IN_ENV.name]: dying.brainId, [STAND_IN_ENV.die]: 'entry' },
    { bound: heldBounds().bound },
  );

  const listed = await checks.list();

  expect(entryOf(listed, dying)).toMatchObject({ reason: 'not-answered' });
  expect(entryOf(listed, healthy)).toMatchObject({ kind: 'imported', projectId: healthy.brainId });
});

test('a read fails, and never answers an empty list, when the helper asked what the records hold dies; the next read starts a new helper', async () => {
  const brain = await folderBrain('kept');
  const { checks } = checksWith(
    { [STAND_IN_ENV.die]: 'records-once', [STAND_IN_ENV.diedOnce]: join(home, 'died-once') },
    { bound: heldBounds().bound },
  );

  await expect(checks.list()).rejects.toBeInstanceOf(BrainListUnreadError);
  expect(entryOf(await checks.list(), brain)).toMatchObject({ kind: 'imported' });
});

test('a read fails, and never answers an empty list, when no helper can be started', async () => {
  await folderBrain('kept');
  const { checks } = checksWith({}, {}, { entry: join(home, 'no-such-helper.mjs'), args: [] });

  await expect(checks.list()).rejects.toBeInstanceOf(BrainListUnreadError);
});

test('an open that stops waiting leaves another open of the same brain waiting for its answer', async () => {
  const brain = await folderBrain('two-opens');
  const hold = await holdFor(brain);
  const { checks } = checksWith({ ...hold.env, [STAND_IN_ENV.kind]: 'folder' });
  const leaving = new AbortController();
  const staying = new AbortController();

  const left = checks.folder(brain.brainId, leaving.signal);
  const stays = checks.folder(brain.brainId, staying.signal);
  const engaged = await hold.read.engaged();
  releases.push(engaged.release);
  leaving.abort();
  expect(await left).toEqual({ kind: 'aborted' });
  engaged.release();

  expect(await stays).toMatchObject({ kind: 'answered', value: { kind: 'present' } });
});

test('an open that stops waiting ends the helper that was answering only it', async () => {
  const brain = await folderBrain('one-open');
  const hold = await holdFor(brain);
  const { checks, children } = checksWith({ ...hold.env, [STAND_IN_ENV.kind]: 'folder' });
  const leaving = new AbortController();

  const asking = checks.folder(brain.brainId, leaving.signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  const exited = helper === undefined ? undefined : once(helper, 'exit');
  leaving.abort();

  expect(await asking).toEqual({ kind: 'aborted' });
  expect(helper).toBeDefined();
  await exited;
  expect(helper?.exitCode !== null || helper?.signalCode !== null).toBe(true);
});

test('closing waits for a helper that is still checking a folder', async () => {
  const brain = await folderBrain('closing');
  const hold = await holdFor(brain);
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { exitWait: neverEnds },
  );

  const asking = checks.folder(brain.brainId, new AbortController().signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  expect(helper).toMatchObject({ exitCode: null, signalCode: null });

  await checks.close();

  expect(helper).not.toMatchObject({ exitCode: null, signalCode: null });
  expect(await asking).toEqual({ kind: 'unanswered' });
});

test('closing waits for a helper whose only caller canceled', async () => {
  const brain = await folderBrain('canceled');
  const hold = await holdFor(brain);
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { exitWait: neverEnds },
  );
  const leaving = new AbortController();

  const asking = checks.folder(brain.brainId, leaving.signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  leaving.abort();
  expect(await asking).toEqual({ kind: 'aborted' });
  expect(helper).toMatchObject({ killed: true, exitCode: null, signalCode: null });

  await checks.close();

  expect(helper).not.toMatchObject({ exitCode: null, signalCode: null });
});

test('closing stops waiting for a helper that was answering and never exits once its exit wait ends', async () => {
  const stuck = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    kill: () => true,
    send: () => true,
  }) as unknown as ChildProcess;
  const { promise: waited, resolve: endWait } = Promise.withResolvers<void>();
  const events: BrainChecksEvent[] = [];
  const checks = createBrainChecks({
    fork: () => stuck,
    discovery: { stateRoot },
    exitWait: () => waited,
    event: (fields) => events.push(fields),
  });

  const asking = checks.place(home, new AbortController().signal);
  const closing = checks.close();
  expect(await asking).toEqual({ kind: 'unanswered' });
  endWait();
  await closing;

  expect(events).toContainEqual({ event: 'brain-checks.helpers-not-exited', count: 1 });
});

function namingStandIns(
  candidates: readonly string[],
  holds: (question: BrainQuestion) => boolean,
) {
  const rootOf = (brainId: string) => join(home, brainId);
  const answerTo = (question: BrainQuestion): unknown => {
    if (question.kind === 'name-candidates')
      return {
        candidates: candidates.map((brainId) => ({
          projectId: brainId,
          rootPath: rootOf(brainId),
        })),
      };
    if (question.kind === 'entry')
      return {
        checked: { entry: { kind: 'imported', projectId: question.name } },
        binding: {
          bindingId: `binding-${question.name}`,
          projectId: question.name,
          generation: 'generation-1',
          state: 'active',
          rootPath: rootOf(question.name),
        },
      };
    if (question.kind === 'name-brains')
      return { result: { named: question.checked.length, failed: [] } };
    throw new Error(`the naming stand-in was not asked to answer ${question.kind}`);
  };
  const unanswered: BrainQuestion[] = [];
  const holding = Promise.withResolvers<void>();
  let expectedHeld = Number.POSITIVE_INFINITY;
  const fork = (): ChildProcess => {
    const child: EventEmitter & Record<string, unknown> = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill: (signal: NodeJS.Signals) => {
        queueMicrotask(() => child.emit('exit', null, signal));
        return true;
      },
      send: (message: unknown) => {
        const { id, question } = AskedSchema.parse(message);
        if (holds(question)) {
          unanswered.push(question);
          if (unanswered.length >= expectedHeld) holding.resolve();
          return true;
        }
        queueMicrotask(() => child.emit('message', { id, answer: answerTo(question) }));
        return true;
      },
    });
    return child as unknown as ChildProcess;
  };
  return {
    fork,
    unansweredKinds: () => unanswered.map(({ kind }) => kind).toSorted(),
    held(count: number): Promise<void> {
      expectedHeld = count;
      if (unanswered.length >= count) holding.resolve();
      return holding.promise;
    },
  };
}

test.each([
  {
    scenario: 'its only lane is waiting on its name-brains write',
    candidates: 1,
    holds: (question: BrainQuestion) => question.kind === 'name-brains',
    pending: ['name-brains'],
  },
  {
    scenario: 'one lane is waiting on its name-brains write and the other on its folder check',
    candidates: 2,
    holds: (question: BrainQuestion, [, second]: readonly string[]) =>
      question.kind === 'name-brains' || (question.kind === 'entry' && question.name === second),
    pending: ['entry', 'name-brains'],
  },
])(
  'a naming pass that outlasts its bound while $scenario reports every question it was still waiting on and no other',
  async ({ candidates: count, holds, pending }) => {
    const candidates = Array.from({ length: count }, () => generateResourceId('brain')).toSorted();
    const standIns = namingStandIns(candidates, (question) => holds(question, candidates));
    const bound = Promise.withResolvers<void>();
    const events: BrainChecksEvent[] = [];
    const checks = createBrainChecks({
      fork: standIns.fork,
      discovery: { stateRoot },
      bound: () => bound.promise,
      exitWait: () => Promise.resolve(),
      event: (fields) => events.push(fields),
    });
    try {
      const naming = checks.nameBrains();
      await standIns.held(pending.length);
      expect(standIns.unansweredKinds(), 'the questions held when the bound passes').toEqual(
        pending,
      );
      bound.resolve();
      expect(await naming).toEqual({ kind: 'unanswered' });

      const reported = events.filter(({ event }) => event === 'brain-checks.unanswered');
      expect(reported, 'the event names every question naming was still waiting on').toEqual([
        { event: 'brain-checks.unanswered', question: 'name-brains', waitingOn: pending },
      ]);
    } finally {
      await checks.close();
    }
  },
);

test.each([
  { held: 'entry' as const, askedOfHeld: ['entry'] },
  { held: 'name-brains' as const, askedOfHeld: ['entry', 'name-brains'] },
])(
  "naming asked again while a brain's $held question is still held names a brain that became unnamed since, and asks the held brain nothing more",
  async ({ held, askedOfHeld }) => {
    const stuck = generateResourceId('brain');
    const later = generateResourceId('brain');
    const candidates = [stuck];
    const asked: { readonly kind: BrainQuestion['kind']; readonly brainId?: string }[] = [];
    const brainOf = (question: BrainQuestion) => {
      if (question.kind === 'entry') return question.name;
      if (question.kind === 'name-brains') return question.checked[0]?.binding.projectId;
      return undefined;
    };
    const standIns = namingStandIns(candidates, (question) => {
      asked.push({ kind: question.kind, brainId: brainOf(question) });
      return question.kind === held && brainOf(question) === stuck;
    });
    const bounds = heldBounds();
    const checks = createBrainChecks({
      fork: standIns.fork,
      discovery: { stateRoot },
      bound: bounds.bound,
      exitWait: () => Promise.resolve(),
    });
    try {
      const first = checks.nameBrains();
      await standIns.held(1);
      bounds.fire();
      expect(await first).toEqual({ kind: 'unanswered' });

      candidates.push(later);
      let outcome: unknown;
      void checks.nameBrains().then((value) => {
        outcome = value;
      });
      await expect
        .poll(() => outcome, { timeout: HELPER_START_LIMIT_MS })
        .toEqual({ kind: 'answered', value: { named: 1, failed: [], unnamed: 1 } });
      expect(
        asked.filter(({ brainId }) => brainId === stuck).map(({ kind }) => kind),
        'the held brain was asked each question once',
      ).toEqual(askedOfHeld);
      expect(asked.filter(({ brainId }) => brainId === later).map(({ kind }) => kind)).toEqual([
        'entry',
        'name-brains',
      ]);
    } finally {
      await checks.close();
    }
  },
);

test('naming asked again while its folders do not answer holds no more folders across its passes than its helper limit', async () => {
  const candidates = Array.from({ length: 3 * BRAIN_CHECK_NAMING_HELPERS }, () =>
    generateResourceId('brain'),
  );
  let heldChecks = 0;
  const morePassHeld = Promise.withResolvers<void>();
  const standIns = namingStandIns(candidates, (question) => {
    if (question.kind !== 'entry') return false;
    heldChecks += 1;
    if (heldChecks > BRAIN_CHECK_NAMING_HELPERS) morePassHeld.resolve();
    return true;
  });
  const bounds = heldBounds();
  const checks = createBrainChecks({
    fork: standIns.fork,
    discovery: { stateRoot },
    bound: bounds.bound,
    exitWait: () => Promise.resolve(),
  });
  try {
    const first = checks.nameBrains();
    await standIns.held(BRAIN_CHECK_NAMING_HELPERS);
    bounds.fire();
    expect(await first).toEqual({ kind: 'unanswered' });

    const second = checks.nameBrains();
    const settled = await Promise.race([second, morePassHeld.promise.then(() => 'held' as const)]);

    expect(standIns.unansweredKinds(), 'the folder checks naming holds across both passes').toEqual(
      Array.from({ length: BRAIN_CHECK_NAMING_HELPERS }, () => 'entry'),
    );
    expect(settled).toEqual({
      kind: 'answered',
      value: { named: 0, failed: [], unnamed: candidates.length },
    });
  } finally {
    await checks.close();
  }
});

test("naming reports a brain whose name cannot be written by its id and the write's error code, and names its healthy neighbor", async () => {
  const blocked = await unnameableBrain('blocked');
  const healthy = await folderBrain('healthy', 'unnamed');
  expect(localBrainEntry(healthy.brainId, { stateRoot })).toMatchObject({
    reason: 'not-yet-named',
  });
  const events: BrainChecksEvent[] = [];
  const { checks } = checksWith(
    {},
    { bound: neverEnds, event: (fields) => events.push(fields) },
    BUILT_HELPER,
  );

  expect(await checks.nameBrains()).toMatchObject({
    kind: 'answered',
    value: { named: 1, unnamed: 1 },
  });

  expect(namingFailures(events)).toEqual([namingFailureOf(blocked)]);
  expect(localBrainEntry(healthy.brainId, { stateRoot })).toMatchObject({
    kind: 'imported',
    alias: 'healthy',
  });
  expect(localBrainEntry(blocked.brainId, { stateRoot })).toMatchObject({
    reason: 'not-yet-named',
  });
});

test('naming counts as still unnamed an import whose folder is away, and not one whose folder now holds another brain', async () => {
  const earlier = await folderBrain('shared', 'unnamed');
  renameSync(earlier.folder, join(home, 'shared-earlier'));
  const reimported = await folderBrain('shared', 'unnamed');
  const away = await folderBrain('away', 'unnamed');
  renameSync(away.folder, join(home, 'away-elsewhere'));
  expect(localBrainEntry(earlier.brainId, { stateRoot })).toMatchObject({
    reason: 'folder-changed',
  });
  expect(localBrainEntry(away.brainId, { stateRoot })).toMatchObject({
    reason: 'folder-missing',
  });
  const { checks } = checksWith({}, { bound: neverEnds }, BUILT_HELPER);

  expect(await checks.nameBrains()).toEqual({
    kind: 'answered',
    value: { named: 1, failed: [], unnamed: 1 },
  });
  expect(localBrainEntry(reimported.brainId, { stateRoot })).toMatchObject({
    kind: 'imported',
    alias: 'shared',
  });
});

test("naming reports a brain whose name cannot be written as soon as its helper answers, while another brain's folder check is held and before the bound passes", async () => {
  const blocked = await unnameableBrain('blocked');
  const stalled = await folderBrain('stalled', 'unnamed');
  const hold = await holdFor(stalled);
  const bounds = heldBounds();
  const events: BrainChecksEvent[] = [];
  const { checks } = checksWith(hold.env, {
    bound: bounds.bound,
    event: (fields) => events.push(fields),
  });

  let namingEnded = false;
  const naming = checks.nameBrains().finally(() => {
    namingEnded = true;
  });
  releases.push((await hold.read.engaged()).release);
  await expect
    .poll(() => namingFailures(events), { timeout: HELPER_START_LIMIT_MS })
    .toEqual([namingFailureOf(blocked)]);
  expect(namingEnded, 'naming is still waiting on the held folder check').toBe(false);

  bounds.fire();
  expect(await naming).toEqual({ kind: 'unanswered' });
  expect(events).toContainEqual({
    event: 'brain-checks.unanswered',
    question: 'name-brains',
    waitingOn: ['entry'],
  });
});

test('naming reports a brain whose name cannot be written when its helper answers only after the bound has passed', async () => {
  const blocked = await unnameableBrain('blocked');
  const hold = await holdFor(blocked, 'name-brains');
  const bounds = heldBounds();
  const events: BrainChecksEvent[] = [];
  const { checks } = checksWith(hold.env, {
    bound: bounds.bound,
    event: (fields) => events.push(fields),
  });

  const naming = checks.nameBrains();
  const write = await hold.read.engaged();
  releases.push(write.release);
  bounds.fire();
  expect(await naming).toEqual({ kind: 'unanswered' });
  expect(events).toContainEqual({
    event: 'brain-checks.unanswered',
    question: 'name-brains',
    waitingOn: ['name-brains'],
  });
  expect(namingFailures(events), 'the held write has not been tried yet').toEqual([]);

  write.release();
  await expect
    .poll(() => namingFailures(events), { timeout: HELPER_START_LIMIT_MS })
    .toEqual([namingFailureOf(blocked)]);
});

test('a store is detached only once a brain check still being answered has answered', async () => {
  const brain = await folderBrain('reading');
  const hold = await holdFor(brain);
  const { checks } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { bound: heldBounds().bound },
  );

  const asking = checks.folder(brain.brainId, new AbortController().signal);
  let settled = false;
  void asking.then(() => {
    settled = true;
  });
  const engaged = await hold.read.engaged();
  releases.push(engaged.release);
  const detaching = checks.holdChecksDuring(async () => settled);
  engaged.release();

  expect(await detaching, 'the check had settled when the detach began').toBe(true);
  expect(await asking).toMatchObject({ kind: 'answered', value: { kind: 'present' } });
});

test('a brain check asked while a store is being detached reaches a helper only after the detach', async () => {
  const brain = await folderBrain('asked-meanwhile');
  const { checks, children } = checksWith({}, { bound: heldBounds().bound });
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const detaching = checks.holdChecksDuring(async () => {
    began.resolve();
    await finish.promise;
    return children.length;
  });
  await began.promise;

  const asking = checks.folder(brain.brainId, new AbortController().signal);
  finish.resolve();

  expect(await detaching, 'helpers started while the store was being detached').toBe(0);
  expect(await asking).toMatchObject({ kind: 'answered', value: { kind: 'present' } });
  expect(children).toHaveLength(1);
});

test('a brain check with no answer when the bound passes is ended, and the store is detached once its helper has exited', async () => {
  const brain = await folderBrain('never-answers');
  const hold = await holdFor(brain);
  const bound = Promise.withResolvers<void>();
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { bound: () => bound.promise, exitWait: neverEnds },
  );

  const asking = checks.folder(brain.brainId, new AbortController().signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  expect(helper).toMatchObject({ exitCode: null, signalCode: null });
  const detaching = checks.holdChecksDuring(
    async () => helper?.exitCode !== null || helper?.signalCode !== null,
  );
  bound.resolve();

  expect(await detaching, 'the unanswering helper had exited when the detach began').toBe(true);
  expect(await asking).toEqual({ kind: 'unanswered' });
});

function hasExited(child: ChildProcess | undefined): boolean {
  return child !== undefined && (child.exitCode !== null || child.signalCode !== null);
}

test('a store is detached only once a helper whose last waiting caller gave up during the hold has exited', async () => {
  const brain = await folderBrain('left-during-hold');
  const hold = await holdFor(brain);
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { bound: heldBounds().bound, exitWait: neverEnds },
  );
  const leaving = new AbortController();

  const asking = checks.folder(brain.brainId, leaving.signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  expect(helper).toMatchObject({ exitCode: null, signalCode: null });
  const detaching = checks.holdChecksDuring(async () => hasExited(helper));
  leaving.abort();

  expect(await asking).toEqual({ kind: 'aborted' });
  expect(await detaching, 'the ended helper had exited when the detach began').toBe(true);
});

test('a store is detached only once a helper whose last waiting caller gave up before the hold has exited', async () => {
  const brain = await folderBrain('left-before-hold');
  const hold = await holdFor(brain);
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { bound: heldBounds().bound, exitWait: neverEnds },
  );
  const leaving = new AbortController();

  const asking = checks.folder(brain.brainId, leaving.signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  expect(helper).toMatchObject({ exitCode: null, signalCode: null });
  leaving.abort();
  expect(await asking).toEqual({ kind: 'aborted' });
  expect(helper, 'the helper was ended and has not exited yet').toMatchObject({
    killed: true,
    exitCode: null,
    signalCode: null,
  });

  expect(
    await checks.holdChecksDuring(async () => hasExited(helper)),
    'the ended helper had exited when the detach began',
  ).toBe(true);
});

test('a second hold that begins during the first detaches only once the helper the first hold ended has exited', async () => {
  const brain = await folderBrain('second-hold');
  const hold = await holdFor(brain);
  const bounds = heldBounds();
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { bound: bounds.bound, exitWait: neverEnds },
  );

  const asking = checks.folder(brain.brainId, new AbortController().signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  expect(helper).toMatchObject({ exitCode: null, signalCode: null });
  const first = checks.holdChecksDuring(async () => hasExited(helper));
  const second = checks.holdChecksDuring(async () => hasExited(helper));
  bounds.fire();

  expect(await first, 'the helper had exited when the first detach began').toBe(true);
  expect(await second, 'the helper had exited when the second detach began').toBe(true);
  expect(await asking).toEqual({ kind: 'unanswered' });
});

test('closing during a hold lets the detach begin only once the helper closing ended has exited', async () => {
  const brain = await folderBrain('closed-during-hold');
  const hold = await holdFor(brain);
  const { checks, children } = checksWith(
    { ...hold.env, [STAND_IN_ENV.kind]: 'folder' },
    { bound: heldBounds().bound, exitWait: neverEnds },
  );

  const asking = checks.folder(brain.brainId, new AbortController().signal);
  releases.push((await hold.read.engaged()).release);
  const [helper] = children;
  expect(helper).toMatchObject({ exitCode: null, signalCode: null });
  const detaching = checks.holdChecksDuring(async () => hasExited(helper));
  const closing = checks.close();

  expect(await detaching, 'the helper had exited when the detach began').toBe(true);
  await closing;
  expect(await asking).toEqual({ kind: 'unanswered' });
});

test('a store is detached once the exit wait ends when a helper that was answering never exits', async () => {
  const stuck = Object.assign(new EventEmitter(), {
    pid: 4343,
    exitCode: null,
    signalCode: null,
    kill: () => true,
    send: () => true,
  }) as unknown as ChildProcess;
  const bound = Promise.withResolvers<void>();
  const exitWait = Promise.withResolvers<void>();
  const checks = createBrainChecks({
    fork: () => stuck,
    discovery: { stateRoot },
    bound: () => bound.promise,
    exitWait: () => exitWait.promise,
  });

  const asking = checks.place(home, new AbortController().signal);
  let waitEnded = false;
  const detaching = checks.holdChecksDuring(async () => ({
    waitEnded,
    helpers: checks.processes().length,
  }));
  bound.resolve();
  expect(await asking).toEqual({ kind: 'unanswered' });
  waitEnded = true;
  exitWait.resolve();

  expect(
    await detaching,
    'the detach began after the exit wait, with the helper still listed',
  ).toEqual({ waitEnded: true, helpers: 1 });
  await checks.close();
});

test('a brain check asked while a store is being detached ends as aborted when its caller stops waiting, before the detach ends', async () => {
  const brain = await folderBrain('canceled-meanwhile');
  const { checks } = checksWith({}, { bound: heldBounds().bound });
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  releases.push(() => finish.resolve());
  const detaching = checks.holdChecksDuring(async () => {
    began.resolve();
    await finish.promise;
  });
  await began.promise;

  const cancel = new AbortController();
  const asking = checks.folder(brain.brainId, cancel.signal);
  cancel.abort();

  expect(await asking).toEqual({ kind: 'aborted' });
  finish.resolve();
  await detaching;
});
