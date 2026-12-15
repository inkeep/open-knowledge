import { availableParallelism } from 'node:os';
import type { BrainFileAdmission } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { GIT_EXCLUDE_PROBES_ALLOWANCE_MS } from '@inkeep/openknowledge-server';
import {
  type BrainFileAdmissionReply,
  BrainFileAdmissionReplySchema,
  type BrainFileAdmissionRequest,
} from '../../shared/brain-file-admission-protocol.ts';

export interface BrainFileJudgeProcess {
  postMessage(message: BrainFileAdmissionRequest): void;
  on(event: 'spawn', listener: () => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (type: string, location: string) => void): unknown;
  kill(): boolean;
}

export type BrainFileJudgement = BrainFileAdmission | { readonly kind: 'stopped' };

export interface ProcessBrainFileJudge {
  judge(brainFolder: string, file: string): Promise<BrainFileJudgement>;
  dispose(): Promise<void>;
}

interface BrainFileJudgeLog {
  error(fields: Record<string, unknown>, message: string): void;
}

const BRAIN_FILE_JUDGE_DEADLINE_MS = 4_000;
const BRAIN_FILE_JUDGE_DRAIN_MS = GIT_EXCLUDE_PROBES_ALLOWANCE_MS + BRAIN_FILE_JUDGE_DEADLINE_MS;
const BRAIN_FILE_JUDGE_HELPERS = Math.min(4, availableParallelism());

type HelperCause = Extract<BrainFileAdmissionReply, { readonly kind: 'undecided' }>['cause'];

function revived(cause: HelperCause): Error {
  const error = new Error(cause.message);
  if (cause.name !== undefined) error.name = cause.name;
  if (cause.stack !== undefined) error.stack = cause.stack;
  return cause.code === undefined ? error : Object.assign(error, { code: cause.code });
}

export class BrainFileJudgeUnanswered extends Error {
  readonly reason: 'deadline' | 'exited' | 'failed' | 'malformed-reply';
  constructor(reason: BrainFileJudgeUnanswered['reason'], message: string) {
    super(message);
    this.name = 'BrainFileJudgeUnanswered';
    this.reason = reason;
  }
}

const STOPPED_WITH_THE_APP: BrainFileJudgement = { kind: 'stopped' };

export function createProcessBrainFileJudge(options: {
  readonly fork: () => BrainFileJudgeProcess;
  readonly log: BrainFileJudgeLog;
}): ProcessBrainFileJudge {
  const stops = new Set<() => void>();
  const running = new Set<Promise<void>>();
  const waiting: { readonly start: () => void; readonly stop: () => void }[] = [];
  let judging = 0;
  let disposed = false;

  const ask = (brainFolder: string, file: string): Promise<BrainFileJudgement> =>
    new Promise((resolve) => {
      const helper = options.fork();
      const { promise: gone, resolve: helperGone } = Promise.withResolvers<void>();
      running.add(gone);
      let asked = false;
      let exited = false;
      let settled = false;
      let ending = false;
      let killed = false;
      let drain: ReturnType<typeof setTimeout> | undefined;
      const readiness = (): string =>
        asked ? 'after its helper became ready' : 'before its helper became ready';
      const kill = (): void => {
        if (!exited && !killed) killed = helper.kill();
      };
      const end = (): void => {
        if (!ending) {
          ending = true;
          clearTimeout(drain);
        }
        kill();
      };
      const drainUntilEnded = (): void => {
        drain = setTimeout(() => {
          options.log.error(
            {
              event: 'landing.file-check.drain-stopped',
              file,
              folder: brainFolder,
              drainMs: BRAIN_FILE_JUDGE_DRAIN_MS,
            },
            'the brain file check did not end after it was answered; stopped',
          );
          end();
        }, BRAIN_FILE_JUDGE_DRAIN_MS);
      };
      const endOnceAnyProbeEnds = (): void => {
        if (asked) drainUntilEnded();
        else end();
      };
      const deadline = setTimeout(() => {
        unanswered(
          'deadline',
          `the brain file check did not answer within ${BRAIN_FILE_JUDGE_DEADLINE_MS} ms, ${readiness()}`,
        );
        endOnceAnyProbeEnds();
      }, BRAIN_FILE_JUDGE_DEADLINE_MS);
      const settle = (judgement: BrainFileJudgement): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        stops.delete(stop);
        resolve(judgement);
      };
      const unanswered = (reason: BrainFileJudgeUnanswered['reason'], message: string): void =>
        settle({ kind: 'undecided', cause: new BrainFileJudgeUnanswered(reason, message) });
      const stop = (): void => {
        settle(STOPPED_WITH_THE_APP);
        endOnceAnyProbeEnds();
      };
      stops.add(stop);
      helper.on('spawn', () => {
        if (ending) kill();
      });
      helper.on('message', (message) => {
        if (settled) {
          end();
          return;
        }
        const parsed = BrainFileAdmissionReplySchema.safeParse(message);
        if (!parsed.success) {
          options.log.error(
            {
              event: 'landing.file-check.malformed',
              file,
              folder: brainFolder,
              err: parsed.error,
            },
            'the brain file check sent a reply that does not parse',
          );
          unanswered('malformed-reply', 'the brain file check sent a reply that does not parse');
          end();
          return;
        }
        const reply = parsed.data;
        if ('ready' in reply) {
          asked = true;
          helper.postMessage({ brainFolder, file });
          return;
        }
        settle(
          reply.kind === 'undecided' ? { kind: 'undecided', cause: revived(reply.cause) } : reply,
        );
        end();
      });
      helper.on('exit', (code) => {
        exited = true;
        running.delete(gone);
        helperGone();
        unanswered(
          'exited',
          `the brain file check exited with code ${code} before answering, ${readiness()}`,
        );
        end();
      });
      helper.on('error', (type, location) => {
        options.log.error(
          {
            event: 'landing.file-check.error',
            file,
            folder: brainFolder,
            err: { type, location },
          },
          'the brain file check reported a fatal error',
        );
        unanswered('failed', `the brain file check failed with ${type} at ${location}`);
        end();
      });
    });

  return {
    judge(brainFolder, file) {
      if (disposed) return Promise.resolve(STOPPED_WITH_THE_APP);
      return new Promise((resolve) => {
        const start = (): void => {
          judging += 1;
          const verdict = ask(brainFolder, file);
          const release = (): void => {
            judging -= 1;
            waiting.shift()?.start();
          };
          verdict.then(release, release);
          resolve(verdict);
        };
        if (judging < BRAIN_FILE_JUDGE_HELPERS) start();
        else waiting.push({ start, stop: () => resolve(STOPPED_WITH_THE_APP) });
      });
    },
    async dispose() {
      disposed = true;
      for (const queued of waiting.splice(0)) queued.stop();
      for (const stop of stops) stop();
      const { promise: backstop, resolve: backstopReached } = Promise.withResolvers<void>();
      const bound = setTimeout(backstopReached, BRAIN_FILE_JUDGE_DRAIN_MS);
      try {
        await Promise.race([Promise.all(running), backstop]);
      } finally {
        clearTimeout(bound);
      }
    },
  };
}
