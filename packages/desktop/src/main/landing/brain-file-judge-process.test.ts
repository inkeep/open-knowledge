import { type ChildProcess, fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GIT_EXCLUDE_PROBES_ALLOWANCE_MS } from '@inkeep/openknowledge-server';
import { assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainFileAdmissionRequest } from '../../shared/brain-file-admission-protocol.ts';
import {
  type BrainFileJudgement,
  type BrainFileJudgeProcess,
  BrainFileJudgeUnanswered,
  createProcessBrainFileJudge,
} from './brain-file-judge-process.ts';

const DEADLINE_MS = 4_000;
const DRAIN_MS = GIT_EXCLUDE_PROBES_ALLOWANCE_MS + DEADLINE_MS;

function scratchBrain(): { readonly folder: string; readonly file: (relative: string) => string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-brain-file-judge-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'brain');
  const file = (relative: string): string => {
    const path = join(folder, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, relative.endsWith('.md') ? '# Title\n' : '');
    return path;
  };
  file('.openknowledge/config.yml');
  writeFileSync(join(folder, '.gitignore'), 'ignored/\n');
  return { folder, file };
}

async function stalledProbeListener(
  folder: string,
): Promise<{ readonly started: Promise<{ release(): void }> }> {
  const server = createServer();
  const sockets = new Set<Socket>();
  const socketErrors: Error[] = [];
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { promise: connected, resolve: probeConnected } = Promise.withResolvers<{
    release(): void;
  }>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', (error) => socketErrors.push(error));
    probeConnected({ release: () => socket.destroy() });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(folder, 'stalled-probe-port'), String((server.address() as AddressInfo).port));
  return { started: connected };
}

function listenOn(emitter: EventEmitter): BrainFileJudgeProcess['on'] {
  return (event: 'spawn' | 'message' | 'exit' | 'error', listener: (...values: never[]) => void) =>
    emitter.on(event, listener as (...args: unknown[]) => void);
}

function standInHelpers() {
  const forked: {
    readonly asked: BrainFileAdmissionRequest[];
    readonly stopsDelivered: string[];
    spawn(): void;
    becomeReady(): void;
    answer(reply: unknown): void;
  }[] = [];
  const forkStandIn = (): BrainFileJudgeProcess => {
    const events = new EventEmitter();
    const asked: BrainFileAdmissionRequest[] = [];
    const stopsDelivered: string[] = [];
    let spawned = false;
    const spawn = (): void => {
      spawned = true;
      events.emit('spawn');
    };
    forked.push({
      asked,
      stopsDelivered,
      spawn,
      becomeReady: () => {
        spawn();
        events.emit('message', { ready: true });
      },
      answer: (reply) => events.emit('message', reply),
    });
    return {
      postMessage: (message) => asked.push(message),
      on: listenOn(events),
      kill: () => {
        if (!spawned) return false;
        stopsDelivered.push('kill');
        return true;
      },
    };
  };
  return { forked, fork: forkStandIn };
}

function watched(verdict: Promise<BrainFileJudgement>): () => BrainFileJudgement | undefined {
  let judgement: BrainFileJudgement | undefined;
  void verdict.then((value) => {
    judgement = value;
  });
  return () => judgement;
}

function watchedStop(stopping: Promise<void>): () => boolean {
  let stopped = false;
  void stopping.then(() => {
    stopped = true;
  });
  return () => stopped;
}

const turnOfTheEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function startJudge() {
  const asked: BrainFileAdmissionRequest[] = [];
  const timeline: string[] = [];
  const children: ChildProcess[] = [];
  const exits: Promise<{ code: number | null; signal: NodeJS.Signals | null }>[] = [];
  const { promise: sent, resolve: questionSent } = Promise.withResolvers<void>();
  const log = { error: vi.fn() };
  const judge = createProcessBrainFileJudge({
    log,
    fork: (): BrainFileJudgeProcess => {
      const child: ChildProcess = fork(
        new URL('./brain-file-admission-host.fixture.test-helper.ts', import.meta.url),
        [],
        {
          execArgv: ['--no-wasm-code-gc', '--conditions=development'],
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        },
      );
      children.push(child);
      exits.push(
        new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
      );
      child.on('message', (message) => timeline.push(`helper sent ${JSON.stringify(message)}`));
      return {
        postMessage: (message) => {
          asked.push(message);
          questionSent();
          child.send(message);
        },
        on: listenOn(child),
        kill: () => {
          timeline.push('helper stopped');
          return child.kill('SIGKILL');
        },
      };
    },
  });
  onTestFinished(async () => {
    void judge.dispose();
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(exits);
  });
  return { judge, asked, sent, exits, log, timeline };
}

describe('judging a file in a brain folder in a helper process', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return () => {
      vi.useRealTimers();
    };
  });

  test('a file the brain ignores is ignored', async () => {
    const brain = scratchBrain();
    const handed = brain.file('ignored/draft.md');
    const { judge, asked } = startJudge();
    await expect(judge.judge(brain.folder, handed)).resolves.toEqual({
      kind: 'ignored',
      by: 'git-rule',
    });
    expect(asked).toEqual([{ brainFolder: brain.folder, file: handed }]);
  });

  test('a file the brain serves is not ignored', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/plan.md');
    const { judge } = startJudge();
    await expect(judge.judge(brain.folder, handed)).resolves.toEqual({ kind: 'not-ignored' });
  });

  test('a helper that never answers is undecided at the deadline, and the helper is stopped', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/never-answers.md');
    const { judge, sent, exits } = startJudge();
    const verdict = judge.judge(brain.folder, handed);
    await sent;
    vi.advanceTimersByTime(DEADLINE_MS);
    const admission = await verdict;
    expect(admission).toMatchObject({ kind: 'undecided' });
    const cause = admission.kind === 'undecided' ? admission.cause : undefined;
    expect(cause).toBeInstanceOf(BrainFileJudgeUnanswered);
    expect(cause).toMatchObject({
      reason: 'deadline',
      message: expect.stringContaining('4000 ms'),
    });
    vi.advanceTimersByTime(DRAIN_MS);
    await expect(exits[0]).resolves.toEqual({ code: null, signal: 'SIGKILL' });
  });

  test('a helper still starting at the deadline is never asked, and is stopped', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/plan.md');
    const { judge, asked, exits } = startJudge();
    const verdict = judge.judge(brain.folder, handed);
    vi.advanceTimersByTime(DEADLINE_MS);
    await expect(verdict).resolves.toMatchObject({
      kind: 'undecided',
      cause: { reason: 'deadline' },
    });
    await expect(exits[0]).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    expect(asked).toEqual([]);
  });

  test('stopping with the app finishes once a helper still working on a question the deadline answered is stopped by its drain', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/never-answers.md');
    const { judge, sent, exits } = startJudge();
    const verdict = judge.judge(brain.folder, handed);
    await sent;
    vi.advanceTimersByTime(DEADLINE_MS);
    await expect(verdict).resolves.toMatchObject({
      kind: 'undecided',
      cause: { reason: 'deadline' },
    });
    const stopping = watchedStop(judge.dispose());
    await turnOfTheEventLoop();
    expect(stopping()).toBe(false);
    vi.advanceTimersByTime(DRAIN_MS);
    await expect(exits[0]).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    await turnOfTheEventLoop();
    expect(stopping()).toBe(true);
  });

  test('when the deadline answers while the helper is blocked in a probe it started, that probe has ended by the time the helper is gone', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/stalls-in-a-probe.md');
    const listener = await stalledProbeListener(brain.folder);
    const { judge, exits, timeline } = startJudge();
    const verdict = judge.judge(brain.folder, handed);
    const [helperGone] = exits;
    expect(helperGone).toBeDefined();
    const probe = await Promise.race([
      listener.started,
      Promise.resolve(helperGone).then(() => {
        throw new Error('the stalled probe never connected');
      }),
    ]);
    vi.advanceTimersByTime(DEADLINE_MS);
    const admission = await verdict;
    expect(admission.kind === 'undecided' ? admission.cause : undefined).toMatchObject({
      reason: 'deadline',
    });
    timeline.push('probe released');
    probe.release();
    await exits[0];
    expect(timeline).toEqual([
      'helper sent {"ready":true}',
      'probe released',
      'helper sent {"kind":"not-ignored"}',
      'helper stopped',
    ]);
  }, 15_000);

  test('a stop the deadline sends before the helper has spawned reaches the helper once it spawns', async () => {
    const standIns = standInHelpers();
    const judge = createProcessBrainFileJudge({ fork: standIns.fork, log: { error: vi.fn() } });
    const verdict = judge.judge('/brain', '/brain/notes/plan.md');
    vi.advanceTimersByTime(DEADLINE_MS);
    await expect(verdict).resolves.toMatchObject({
      kind: 'undecided',
      cause: { reason: 'deadline' },
    });
    const [unspawned] = standIns.forked;
    assert(unspawned);
    expect(unspawned.stopsDelivered).toEqual([]);
    unspawned.spawn();
    expect(unspawned.stopsDelivered).toEqual(['kill']);
  });

  test('questions asked together start no more than four helpers before any answers, and each still gets the brain verdict', async () => {
    const brain = scratchBrain();
    const handed = Array.from({ length: 6 }, (_, n) => brain.file(`notes/plan-${n}.md`));
    const { judge, exits } = startJudge();
    const verdicts = handed.map((path) => judge.judge(brain.folder, path));
    expect(exits.length).toBeGreaterThan(0);
    expect(exits.length).toBeLessThanOrEqual(4);
    await expect(Promise.all(verdicts)).resolves.toEqual(
      handed.map(() => ({ kind: 'not-ignored' })),
    );
    expect(exits).toHaveLength(6);
  });

  test('a question that waits for a helper is answered by its own helper, however long the questions ahead of it took', async () => {
    const standIns = standInHelpers();
    const judge = createProcessBrainFileJudge({ fork: standIns.fork, log: { error: vi.fn() } });
    const verdicts = Array.from({ length: 6 }, (_, n) =>
      watched(judge.judge('/brain', `/brain/notes/plan-${n}.md`)),
    );
    const firstWave = standIns.forked.length;
    expect(firstWave).toBeLessThanOrEqual(4);
    vi.advanceTimersByTime(DEADLINE_MS);
    await turnOfTheEventLoop();
    expect(verdicts.slice(0, firstWave).map((verdict) => verdict())).toMatchObject(
      Array.from({ length: firstWave }, () => ({
        kind: 'undecided',
        cause: { reason: 'deadline' },
      })),
    );
    const answers = standIns.forked[firstWave];
    assert(answers);
    vi.advanceTimersByTime(1_000);
    answers.becomeReady();
    expect(answers.asked).toEqual([
      { brainFolder: '/brain', file: `/brain/notes/plan-${firstWave}.md` },
    ]);
    vi.advanceTimersByTime(DEADLINE_MS - 1_000 - 1);
    answers.answer({ kind: 'ignored', by: 'git-rule' });
    await turnOfTheEventLoop();
    expect(verdicts[firstWave]?.()).toEqual({ kind: 'ignored', by: 'git-rule' });
  });

  test('a question that waits for a helper is undecided 4 s after its own helper starts, even when that helper becomes ready later', async () => {
    let elapsed = 0;
    const advance = (ms: number): void => {
      elapsed += ms;
      vi.advanceTimersByTime(ms);
    };
    const standIns = standInHelpers();
    const forkedAt: number[] = [];
    const judge = createProcessBrainFileJudge({
      fork: () => {
        forkedAt.push(elapsed);
        return standIns.fork();
      },
      log: { error: vi.fn() },
    });
    const verdicts = Array.from({ length: 6 }, (_, n) =>
      watched(judge.judge('/brain', `/brain/notes/plan-${n}.md`)),
    );
    const firstWave = standIns.forked.length;
    expect(firstWave).toBeLessThanOrEqual(4);
    advance(DEADLINE_MS);
    await turnOfTheEventLoop();
    const neverAnswers = standIns.forked[firstWave];
    const neverAnswersForkedAt = forkedAt[firstWave];
    assert(neverAnswers && neverAnswersForkedAt !== undefined);
    advance(1_000);
    neverAnswers.becomeReady();
    expect(neverAnswers.asked).toEqual([
      { brainFolder: '/brain', file: `/brain/notes/plan-${firstWave}.md` },
    ]);
    advance(neverAnswersForkedAt + DEADLINE_MS - 1 - elapsed);
    await turnOfTheEventLoop();
    expect(verdicts[firstWave]?.()).toBeUndefined();
    advance(1);
    await turnOfTheEventLoop();
    expect(verdicts[firstWave]?.()).toMatchObject({
      kind: 'undecided',
      cause: { reason: 'deadline' },
    });
  });

  test('stopping with the app answers questions still waiting for a helper as stopped, and starts no helper for them', async () => {
    const standIns = standInHelpers();
    const judge = createProcessBrainFileJudge({ fork: standIns.fork, log: { error: vi.fn() } });
    const verdicts = Array.from({ length: 5 }, (_, n) =>
      watched(judge.judge('/brain', `/brain/notes/plan-${n}.md`)),
    );
    const startedBeforeStopping = standIns.forked.length;
    expect(startedBeforeStopping).toBeLessThan(5);
    judge.dispose();
    await turnOfTheEventLoop();
    expect(verdicts.map((verdict) => verdict())).toEqual(
      Array.from({ length: 5 }, () => ({ kind: 'stopped' })),
    );
    expect(standIns.forked).toHaveLength(startedBeforeStopping);
  });

  test('stopping with the app waits while an asked helper is still in its probe, and finishes at the drain bound even when that helper never exits', async () => {
    const standIns = standInHelpers();
    const judge = createProcessBrainFileJudge({ fork: standIns.fork, log: { error: vi.fn() } });
    const verdict = watched(judge.judge('/brain', '/brain/notes/plan.md'));
    const [inProbe] = standIns.forked;
    assert(inProbe);
    inProbe.becomeReady();
    expect(inProbe.asked).toEqual([{ brainFolder: '/brain', file: '/brain/notes/plan.md' }]);
    const stopping = watchedStop(judge.dispose());
    await turnOfTheEventLoop();
    expect(verdict()).toEqual({ kind: 'stopped' });
    vi.advanceTimersByTime(DRAIN_MS - 1);
    await turnOfTheEventLoop();
    expect(inProbe.stopsDelivered).toEqual([]);
    expect(stopping()).toBe(false);
    vi.advanceTimersByTime(1);
    await turnOfTheEventLoop();
    expect(inProbe.stopsDelivered).toEqual(['kill']);
    expect(stopping()).toBe(true);
  });

  test("a helper that cannot decide passes on its error's type, code and stack", async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/cannot-decide.md');
    const { judge } = startJudge();
    const admission = await judge.judge(brain.folder, handed);
    const cause = admission.kind === 'undecided' ? admission.cause : undefined;
    expect(cause).toBeInstanceOf(Error);
    expect(cause).toMatchObject({
      name: 'TypeError',
      message: 'the ignore rules could not be read',
      code: 'EACCES',
      stack: expect.stringContaining('brain-file-admission-host.fixture.test-helper'),
    });
  });

  test('a helper that exits before answering is undecided', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/exits-first.md');
    const { judge, asked } = startJudge();
    const admission = await judge.judge(brain.folder, handed);
    expect(asked).toEqual([{ brainFolder: brain.folder, file: handed }]);
    expect(admission.kind === 'undecided' ? admission.cause : undefined).toMatchObject({
      reason: 'exited',
      message: expect.stringContaining('code 3'),
    });
  });

  test('stopping with the app answers a question in flight as stopped at once, and finishes once its helper is stopped within the drain', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/never-answers.md');
    const { judge, sent, exits } = startJudge();
    const verdict = judge.judge(brain.folder, handed);
    await sent;
    const stopping = watchedStop(judge.dispose());
    expect(await verdict).toEqual({ kind: 'stopped' });
    await turnOfTheEventLoop();
    expect(stopping()).toBe(false);
    vi.advanceTimersByTime(DRAIN_MS);
    await expect(exits[0]).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    await turnOfTheEventLoop();
    expect(stopping()).toBe(true);
    await expect(judge.judge(brain.folder, handed)).resolves.toEqual({ kind: 'stopped' });
    expect(exits).toHaveLength(1);
  });

  test('when the app stops while the helper is blocked in a probe it started, the question is answered as stopped at once, and that probe has ended by the time the helper is gone', async () => {
    const brain = scratchBrain();
    const handed = brain.file('notes/stalls-in-a-probe.md');
    const listener = await stalledProbeListener(brain.folder);
    const { judge, exits, timeline } = startJudge();
    const verdict = watched(judge.judge(brain.folder, handed));
    const [helperGone] = exits;
    expect(helperGone).toBeDefined();
    const probe = await Promise.race([
      listener.started,
      Promise.resolve(helperGone).then(() => {
        throw new Error('the stalled probe never connected');
      }),
    ]);
    judge.dispose();
    await turnOfTheEventLoop();
    expect(verdict()).toEqual({ kind: 'stopped' });
    timeline.push('probe released');
    probe.release();
    await exits[0];
    expect(timeline).toEqual([
      'helper sent {"ready":true}',
      'probe released',
      'helper sent {"kind":"not-ignored"}',
      'helper stopped',
    ]);
  }, 15_000);
});
