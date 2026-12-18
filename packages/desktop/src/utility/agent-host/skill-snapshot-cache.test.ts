import assert from 'node:assert/strict';
import { addAbortListener } from 'node:events';
import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, type TestContext, test, vi } from 'vitest';
import type { AgentBrain } from '../../shared/agent-host.ts';
import { prepareThreadWorkbench } from './brains.ts';
import { type MirroredSkill, readBrainSkillBundles, type SkippedSkill } from './skill-mirror.ts';
import { reuseLastSkillSnapshot } from './skill-snapshot-cache.ts';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(): Promise<AgentBrain> {
  const stateDir = await mkdtemp(join(tmpdir(), 'ok-skill-snapshot-'));
  directories.push(stateDir);
  return {
    key: 'cloud:project',
    stateDir,
    workDir: stateDir,
    scratchWorkbench: true,
    note: '',
    scratchNote: '',
    cli: { command: 'ok', commandName: 'ok', pin: {} },
    mcp: { command: join(stateDir, 'missing-ok-cli'), args: [] },
  };
}

function skill(name: string, body = `Follow ${name}.`): MirroredSkill {
  return { name, description: `Use ${name}`, files: new Map([['SKILL.md', body]]) };
}

function recordingLog() {
  const infos: Record<string, unknown>[] = [];
  const warnings: Record<string, unknown>[] = [];
  return {
    infos,
    warnings,
    info: (data: object) => {
      infos.push(data as Record<string, unknown>);
    },
    warn: (data: object) => {
      warnings.push(data as Record<string, unknown>);
    },
  };
}

function scriptedRead() {
  const answers: {
    resolve: (bundles: MirroredSkill[]) => void;
    reject: (err: unknown) => void;
    skipped: SkippedSkill;
  }[] = [];
  const read = ((_brain: AgentBrain, skipped: SkippedSkill) =>
    new Promise<MirroredSkill[]>((resolve, reject) => {
      answers.push({ resolve, reject, skipped });
    })) as typeof readBrainSkillBundles;
  return { read, answers };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !predicate(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(predicate()).toBe(true);
}

const noSkips: SkippedSkill = () => {};

test('a second thread starts on the first thread’s snapshot without waiting for a new read', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const reader = reuseLastSkillSnapshot(read, recordingLog());

  const first = reader(brain, noSkips, new AbortController().signal, recordingLog());
  await waitFor(() => answers.length === 1);
  answers[0]?.resolve([skill('brewing')]);
  expect((await first).map(({ name }) => name)).toEqual(['brewing']);

  const second = await reader(brain, noSkips, new AbortController().signal, recordingLog());

  expect(second.map(({ name }) => name)).toEqual(['brewing']);
  expect(answers).toHaveLength(2);
});

test('the background refresh is what the next thread gets', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const log = recordingLog();
  const reader = reuseLastSkillSnapshot(read, log);
  const first = reader(brain, noSkips, new AbortController().signal, log);
  await waitFor(() => answers.length === 1);
  answers[0]?.resolve([skill('brewing')]);
  await first;

  await reader(brain, noSkips, new AbortController().signal, log);
  answers[1]?.resolve([skill('brewing', 'Brew it cold.'), skill('pouring')]);
  await reader.refreshing(brain);
  const third = await reader(brain, noSkips, new AbortController().signal, log);

  expect(third.map(({ name }) => name)).toEqual(['brewing', 'pouring']);
  expect(third[0]?.files.get('SKILL.md')).toBe('Brew it cold.');
  expect(log.infos).toContainEqual(
    expect.objectContaining({ event: 'brain-skill-snapshot-refreshed', skills: 2 }),
  );
});

test('threads started while a refresh is running share that one refresh', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  const first = reader(brain, noSkips, new AbortController().signal, recordingLog());
  await waitFor(() => answers.length === 1);
  answers[0]?.resolve([skill('brewing')]);
  await first;

  await reader(brain, noSkips, new AbortController().signal, recordingLog());
  await reader(brain, noSkips, new AbortController().signal, recordingLog());
  await reader(brain, noSkips, new AbortController().signal, recordingLog());

  expect(answers).toHaveLength(2);
});

test('the first thread after a restart starts on the snapshot the last run saved', async () => {
  const brain = await fixture();
  const before = scriptedRead();
  const earlier = reuseLastSkillSnapshot(before.read, recordingLog());
  const first = earlier(brain, noSkips, new AbortController().signal, recordingLog());
  await waitFor(() => before.answers.length === 1);
  before.answers[0]?.resolve([
    {
      name: 'pouring',
      description: 'Use pouring',
      files: new Map([
        ['SKILL.md', 'Pour.'],
        ['references/glass.md', 'Tulip'],
      ]),
    },
  ]);
  await first;

  const after = scriptedRead();
  const log = recordingLog();
  const restarted = reuseLastSkillSnapshot(after.read, log);
  const bundles = await restarted(brain, noSkips, new AbortController().signal, log);

  expect(bundles).toEqual([
    {
      name: 'pouring',
      description: 'Use pouring',
      files: new Map([
        ['SKILL.md', 'Pour.'],
        ['references/glass.md', 'Tulip'],
      ]),
    },
  ]);
  expect(after.answers).toHaveLength(1);
  expect(log.infos).toContainEqual(
    expect.objectContaining({
      event: 'brain-skill-snapshot-reused',
      brainKey: 'cloud:project',
      skills: 1,
    }),
  );
});

test('a skill left out of the last snapshot is reported to the thread that reuses it', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  const first = reader(brain, noSkips, new AbortController().signal, recordingLog());
  await waitFor(() => answers.length === 1);
  answers[0]?.skipped({ name: 'pouring', path: '.claude/skills/pouring/SKILL.md' }, new Error('x'));
  answers[0]?.resolve([skill('brewing')]);
  await first;

  const skipped: string[] = [];
  await reader(
    brain,
    ({ name }) => skipped.push(name),
    new AbortController().signal,
    recordingLog(),
  );

  expect(skipped).toEqual(['pouring']);
});

test('a failed refresh keeps the last snapshot for the next thread and is logged', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const log = recordingLog();
  const reader = reuseLastSkillSnapshot(read, log);
  const first = reader(brain, noSkips, new AbortController().signal, log);
  await waitFor(() => answers.length === 1);
  answers[0]?.resolve([skill('brewing')]);
  await first;

  await reader(brain, noSkips, new AbortController().signal, log);
  answers[1]?.reject(new Error('bridge refused'));
  await reader.refreshing(brain);
  const third = await reader(brain, noSkips, new AbortController().signal, log);

  expect(third.map(({ name }) => name)).toEqual(['brewing']);
  expect(log.warnings).toContainEqual(
    expect.objectContaining({ event: 'brain-skill-snapshot-refresh-failed' }),
  );
});

function partialOnAbort(full: MirroredSkill[], cutOff: MirroredSkill[]) {
  const signals: AbortSignal[] = [];
  let reads = 0;
  const read = ((_brain: AgentBrain, skipped: SkippedSkill, signal: AbortSignal) => {
    reads += 1;
    if (reads === 1) return Promise.resolve(full);
    signals.push(signal);
    return new Promise<MirroredSkill[]>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          for (const unread of full.filter((bundle) => !cutOff.includes(bundle)))
            skipped(
              { name: unread.name, path: `.claude/skills/${unread.name}/SKILL.md` },
              signal.reason,
            );
          resolve(cutOff);
        },
        { once: true },
      );
    });
  }) as typeof readBrainSkillBundles;
  return { read, signals, reads: () => reads };
}

async function savedNames(brain: AgentBrain): Promise<string[]> {
  const saved = JSON.parse(await readFile(join(brain.stateDir, 'skill-snapshot.json'), 'utf8'));
  return saved.skills.map(({ name }: { name: string }) => name);
}

test('closing stops a running refresh, keeps the last snapshot on disk and logs nothing', async () => {
  const brain = await fixture();
  const brewing = skill('brewing');
  const { read, signals } = partialOnAbort([brewing, skill('pouring')], [brewing]);
  const log = recordingLog();
  const reader = reuseLastSkillSnapshot(read, log);
  await reader(brain, noSkips, new AbortController().signal, log);
  await reader(brain, noSkips, new AbortController().signal, log);

  await reader.close();

  expect(signals[0]?.aborted).toBe(true);
  expect(reader.refreshing(brain)).toBeUndefined();
  expect(await savedNames(brain)).toEqual(['brewing', 'pouring']);
  expect(log.warnings).toEqual([]);
  expect(log.infos.map(({ event }) => event)).not.toContain('brain-skill-snapshot-refreshed');
});

test('a refresh cut off by its time bound is logged as failed, keeps the last snapshot and frees the next refresh', async () => {
  const brain = await fixture();
  const brewing = skill('brewing');
  const { read, reads } = partialOnAbort([brewing, skill('pouring')], [brewing]);
  const log = recordingLog();
  const reader = reuseLastSkillSnapshot(read, log, 20);
  await reader(brain, noSkips, new AbortController().signal, log);
  await reader(brain, noSkips, new AbortController().signal, log);

  await reader.refreshing(brain);
  expect(log.warnings.map(({ event }) => event)).toEqual(['brain-skill-snapshot-refresh-failed']);

  const next = await reader(brain, noSkips, new AbortController().signal, log);

  expect(next.map(({ name }) => name)).toEqual(['brewing', 'pouring']);
  expect(await savedNames(brain)).toEqual(['brewing', 'pouring']);
  expect(reads()).toBe(3);
  await reader.close();
});

function names(bundles: readonly MirroredSkill[]): string[] {
  return bundles.map(({ name }) => name);
}

function cutOffThenFull(onCutOff: 'partial' | 'reject') {
  const signals: AbortSignal[] = [];
  const firstReadStarted = Promise.withResolvers<void>();
  let finish = (_bundles: MirroredSkill[]) => {};
  let fail = (_err: unknown) => {};
  const read: typeof readBrainSkillBundles = (_brain, skipped, signal) => {
    signals.push(signal);
    if (signals.length === 1)
      return new Promise<MirroredSkill[]>((resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            if (onCutOff === 'reject') {
              reject(new Error('no project skill could be read'));
              return;
            }
            skipped({ name: 'pouring', path: '.claude/skills/pouring/SKILL.md' }, signal.reason);
            resolve([skill('brewing')]);
          },
          { once: true },
        );
        firstReadStarted.resolve();
      });
    return new Promise<MirroredSkill[]>((resolve, reject) => {
      finish = resolve;
      fail = reject;
      signal.addEventListener('abort', () => resolve([]), { once: true });
    });
  };
  return {
    read,
    signals,
    firstReadStarted: firstReadStarted.promise,
    finish: (bundles: MirroredSkill[]) => finish(bundles),
    fail: (err: unknown) => fail(err),
  };
}

async function cutOffFirstRead(
  reader: ReturnType<typeof reuseLastSkillSnapshot>,
  brain: AgentBrain,
  firstReadStarted: Promise<void>,
  { signal, onTestFinished }: Pick<TestContext, 'signal' | 'onTestFinished'>,
) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  let closing: Promise<void> | undefined;
  const stopOnCancellation = addAbortListener(signal, () => {
    closing = reader.close();
    cancelled.reject(signal.reason);
  });
  onTestFinished(() => {
    stopOnCancellation[Symbol.dispose]();
    return closing ?? reader.close();
  });

  const deadline = new AbortController();
  const first = reader(brain, noSkips, deadline.signal, recordingLog());
  await Promise.race([
    firstReadStarted,
    first.then(() => assert.fail('the snapshot reader finished before the scripted read started')),
    cancelled.promise,
  ]);
  signal.throwIfAborted();
  deadline.abort();
  return first;
}

async function startJoinedWaiter(
  reader: ReturnType<typeof reuseLastSkillSnapshot>,
  brain: AgentBrain,
  onTestFinished: TestContext['onTestFinished'],
) {
  const refresh = reader.refreshing(brain);
  assert.ok(refresh);
  const joined = Promise.withResolvers<void>();
  const then = refresh.then.bind(refresh);
  const subscription = vi.spyOn(refresh, 'then').mockImplementation((onFulfilled, onRejected) => {
    const subscribed = then(onFulfilled, onRejected);
    joined.resolve();
    return subscribed;
  });
  onTestFinished(() => subscription.mockRestore());
  const waiting = reader(brain, noSkips, new AbortController().signal, recordingLog());
  await Promise.race([
    joined.promise,
    waiting.then(() => assert.fail('the snapshot waiter finished before joining the refresh')),
  ]);
  subscription.mockRestore();
  return { waiting };
}

test('a first read cut off by the thread deadline gives that thread what it read, and a full read in the background gives the next thread a snapshot', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read, signals, firstReadStarted, finish } = cutOffThenFull('partial');
  const reader = reuseLastSkillSnapshot(read, recordingLog());

  expect(
    names(await cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished })),
  ).toEqual(['brewing']);
  await expect(readFile(join(brain.stateDir, 'skill-snapshot.json'), 'utf8')).rejects.toThrow();
  await waitFor(() => signals.length === 2);
  expect(signals[1]?.aborted).toBe(false);
  finish([skill('brewing'), skill('pouring')]);
  await reader.refreshing(brain);
  const next = await reader(brain, noSkips, new AbortController().signal, recordingLog());

  expect(names(next)).toEqual(['brewing', 'pouring']);
  expect(await savedNames(brain)).toEqual(['brewing', 'pouring']);
  await reader.close();
});

test('a first read that fails once its deadline passes still fails that thread and starts the background read', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read, signals, firstReadStarted, finish } = cutOffThenFull('reject');
  const reader = reuseLastSkillSnapshot(read, recordingLog());

  await expect(
    cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished }),
  ).rejects.toThrow('no project skill could be read');
  await waitFor(() => signals.length === 2);
  finish([skill('brewing')]);
  await reader.refreshing(brain);
  const next = await reader(brain, noSkips, new AbortController().signal, recordingLog());

  expect(names(next)).toEqual(['brewing']);
  await reader.close();
});

test('a thread started while the first snapshot is still being read waits for it instead of reading again', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read, signals, firstReadStarted, finish } = cutOffThenFull('partial');
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  await cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished });
  await waitFor(() => signals.length === 2);

  const { waiting: second } = await startJoinedWaiter(reader, brain, onTestFinished);
  finish([skill('brewing')]);

  expect(names(await second)).toEqual(['brewing']);
  expect(signals).toHaveLength(2);
  expect(reader.refreshing(brain)).toBeUndefined();
  await reader.close();
});

test('a thread whose deadline passes while the first snapshot is still being read fails its snapshot without reading again', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read, signals, firstReadStarted } = cutOffThenFull('partial');
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  await cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished });
  await waitFor(() => signals.length === 2);

  const deadline = new AbortController();
  const second = reader(brain, noSkips, deadline.signal, recordingLog());
  await new Promise((resolve) => setTimeout(resolve, 20));
  deadline.abort();

  await expect(second).rejects.toThrow('still being read for the first snapshot');
  expect(signals).toHaveLength(2);
  expect(signals[1]?.aborted).toBe(false);
  await reader.close();
});

test('a thread waiting on a first snapshot whose background read fails reports that read’s error', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read, signals, firstReadStarted, fail } = cutOffThenFull('partial');
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  await cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished });
  await waitFor(() => signals.length === 2);

  const { waiting: second } = await startJoinedWaiter(reader, brain, onTestFinished);
  fail(new Error('bridge refused'));

  await expect(second).rejects.toMatchObject({
    message: 'the first project skill snapshot could not be read',
    cause: new Error('bridge refused'),
  });
  expect(signals).toHaveLength(2);
  await reader.close();
});

test('a thread waiting on a first snapshot when the host closes says the host closed', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read, signals, firstReadStarted } = cutOffThenFull('partial');
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  await cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished });
  await waitFor(() => signals.length === 2);

  const { waiting: second } = await startJoinedWaiter(reader, brain, onTestFinished);
  await reader.close();

  await expect(second).rejects.toThrow('agent host closed before the first project skill snapshot');
});

test('a first snapshot lookup overtaken by host close does not start another read', async ({
  signal,
  onTestFinished,
}) => {
  const brain = await fixture();
  const { read: scripted, signals, firstReadStarted } = cutOffThenFull('partial');
  const read = vi.fn<typeof readBrainSkillBundles>((...args) =>
    signals.length < 2 ? scripted(...args) : readBrainSkillBundles(...args),
  );
  const log = recordingLog();
  const reader = reuseLastSkillSnapshot(read, log);
  await cutOffFirstRead(reader, brain, firstReadStarted, { signal, onTestFinished });
  await waitFor(() => signals.length === 2);

  const snapshotPath = join(brain.stateDir, 'skill-snapshot.json');
  const lookupEntered = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  const readFileFromDisk = fs.readFile;
  const lookup = vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
    if (args[0] === snapshotPath) {
      lookupEntered.resolve();
      await releaseLookup.promise;
    }
    return readFileFromDisk(...args);
  });
  syncBuiltinESMExports();
  const waiting = reader(brain, noSkips, new AbortController().signal, log);
  const settled = Promise.allSettled([waiting]);
  onTestFinished(async () => {
    releaseLookup.resolve();
    lookup.mockRestore();
    syncBuiltinESMExports();
    await settled;
  });

  await lookupEntered.promise;
  await reader.close();
  releaseLookup.resolve();

  await expect
    .soft(waiting)
    .rejects.toThrow('agent host closed before the first project skill snapshot');
  expect(read).toHaveBeenCalledTimes(2);
});

test.each(['cloud:project', 'projects/wine'])(
  'closing cuts off a %s read still in progress and saves nothing',
  async (key) => {
    const brain = { ...(await fixture()), key };
    const signals: AbortSignal[] = [];
    const read = ((_brain: AgentBrain, _skipped: SkippedSkill, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<MirroredSkill[]>((resolve) => {
        signal.addEventListener('abort', () => resolve([skill('brewing')]), { once: true });
      });
    }) as typeof readBrainSkillBundles;
    const reader = reuseLastSkillSnapshot(read, recordingLog());

    const first = reader(brain, noSkips, new AbortController().signal, recordingLog());
    await waitFor(() => signals.length === 1);
    await reader.close();

    expect(signals[0]?.aborted).toBe(true);
    expect(names(await first)).toEqual(['brewing']);
    expect(signals).toHaveLength(1);
    await expect(readFile(join(brain.stateDir, 'skill-snapshot.json'), 'utf8')).rejects.toThrow();
  },
);

test('closing waits for a refresh bridge to exit', async () => {
  const brain = await fixture();
  let exit = () => {};
  let reads = 0;
  const read = ((
    _brain: AgentBrain,
    _skipped: SkippedSkill,
    _signal: AbortSignal,
    _log: unknown,
    onBridgeExit: (exited: Promise<void>) => void,
  ) => {
    reads += 1;
    if (reads === 2) onBridgeExit(new Promise<void>((resolve) => (exit = resolve)));
    return Promise.resolve([skill('brewing')]);
  }) as typeof readBrainSkillBundles;
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  await reader(brain, noSkips, new AbortController().signal, recordingLog());
  await reader(brain, noSkips, new AbortController().signal, recordingLog());
  await reader.refreshing(brain);

  let closed = false;
  const closing = reader.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(closed).toBe(false);
  exit();
  await closing;
  expect(closed).toBe(true);
});

test('a refresh logs each skill it leaves out with its real error', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const log = recordingLog();
  const reader = reuseLastSkillSnapshot(read, log);
  const first = reader(brain, noSkips, new AbortController().signal, log);
  await waitFor(() => answers.length === 1);
  answers[0]?.resolve([skill('brewing')]);
  await first;

  await reader(brain, noSkips, new AbortController().signal, log);
  const refused = new Error('exec refused');
  answers[1]?.skipped({ name: 'pouring', path: '.claude/skills/pouring/SKILL.md' }, refused);
  answers[1]?.resolve([skill('brewing')]);
  await reader.refreshing(brain);

  expect(log.warnings).toContainEqual(
    expect.objectContaining({
      event: 'brain-skill-snapshot-skill-skipped',
      skill: 'pouring',
      err: refused,
      brainKey: 'cloud:project',
    }),
  );
  expect(log.infos).toContainEqual(
    expect.objectContaining({ event: 'brain-skill-snapshot-refreshed', skills: 1, skipped: 1 }),
  );
});

test('a local project reads its skills for every thread and saves no snapshot', async () => {
  const brain = { ...(await fixture()), key: 'projects/wine' };
  const { read, answers } = scriptedRead();
  const reader = reuseLastSkillSnapshot(read, recordingLog());

  for (const count of [1, 2]) {
    const thread = reader(brain, noSkips, new AbortController().signal, recordingLog());
    await waitFor(() => answers.length === count);
    answers[count - 1]?.resolve([skill('brewing')]);
    await thread;
  }

  expect(answers).toHaveLength(2);
  await expect(readFile(join(brain.stateDir, 'skill-snapshot.json'), 'utf8')).rejects.toThrow();
});

test('with no snapshot yet, a failed read fails the thread’s snapshot as before', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const reader = reuseLastSkillSnapshot(read, recordingLog());

  const first = reader(brain, noSkips, new AbortController().signal, recordingLog());
  await waitFor(() => answers.length === 1);
  answers[0]?.reject(new Error('bridge refused'));

  await expect(first).rejects.toThrow('bridge refused');
});

test.each([
  ['is not JSON', 'not json', 'not-json'],
  [
    'names an invalid skill',
    JSON.stringify({
      version: 1,
      takenAt: 1,
      skills: [{ name: '../x', description: 'd', files: { 'SKILL.md': 'x' } }],
      skipped: [],
    }),
    'invalid-skill-name',
  ],
  [
    'carries an escaping file path',
    JSON.stringify({
      version: 1,
      takenAt: 1,
      skills: [{ name: 'brewing', description: 'd', files: { '../SKILL.md': 'x' } }],
      skipped: [],
    }),
    'unsafe-file-path',
  ],
  [
    'is from another version',
    JSON.stringify({ version: 2, takenAt: 1, skills: [], skipped: [] }),
    'other-version',
  ],
  [
    'carries a backslash path',
    JSON.stringify({
      version: 1,
      takenAt: 1,
      skills: [{ name: 'brewing', description: 'd', files: { '..\\..\\x.md': 'x' } }],
      skipped: [],
    }),
    'unsafe-file-path',
  ],
])(
  'a saved snapshot that %s is ignored and the skills are read fresh',
  async (_, saved, reason) => {
    const brain = await fixture();
    await writeFile(join(brain.stateDir, 'skill-snapshot.json'), saved);
    const { read, answers } = scriptedRead();
    const log = recordingLog();
    const reader = reuseLastSkillSnapshot(read, log);

    const first = reader(brain, noSkips, new AbortController().signal, log);
    await waitFor(() => answers.length === 1);
    answers[0]?.resolve([skill('brewing')]);

    expect((await first).map(({ name }) => name)).toEqual(['brewing']);
    expect(log.warnings).toContainEqual(
      expect.objectContaining({ event: 'brain-skill-snapshot-rejected', reason }),
    );
    expect(
      JSON.parse(await readFile(join(brain.stateDir, 'skill-snapshot.json'), 'utf8')),
    ).toMatchObject({
      version: 1,
      skills: [{ name: 'brewing' }],
    });
  },
);

test('a reused snapshot lands in the new thread’s workbench while its refresh is still running', async () => {
  const brain = await fixture();
  const { read, answers } = scriptedRead();
  const reader = reuseLastSkillSnapshot(read, recordingLog());
  const first = prepareThreadWorkbench(
    brain,
    'thread-one',
    '.claude/skills',
    recordingLog(),
    reader,
  );
  await waitFor(() => answers.length === 1);
  answers[0]?.resolve([skill('brewing')]);
  await first;

  const second = await prepareThreadWorkbench(
    brain,
    'thread-two',
    '.claude/skills',
    recordingLog(),
    reader,
  );

  expect(answers).toHaveLength(2);
  expect(second?.snapshot?.skills.map(({ name }) => name)).toEqual(['brewing']);
  expect(
    await readFile(join(second?.scratch ?? '', '.claude/skills/brewing/SKILL.md'), 'utf8'),
  ).toBe('Follow brewing.');
});
