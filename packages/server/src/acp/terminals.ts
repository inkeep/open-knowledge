import { type ChildProcess, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { PinoLogger } from '../logger.ts';
import {
  type AgentCliEnv,
  envPath,
  hasExited,
  mergedEnv,
  overlaySetsPath,
  resolveWindowsCommand,
  terminateAgentTree,
  windowsCmdWrap,
  withAgentCliEnv,
  withAgentCliVars,
  withHostedAgentMarker,
  withLoginShellPathEnv,
} from './launch.ts';

const DEFAULT_OUTPUT_BYTE_LIMIT = 1024 * 1024;
const TERMINAL_TRANSCRIPT_BYTE_CAP = 256 * 1024;
const TERMINAL_TRANSCRIPT_TAIL_BYTES = 16 * 1024;
const KILL_GRACE_MS = 2_000;
const EXIT_OUTPUT_DRAIN_MS = 500;
const MAX_TERMINALS_PER_THREAD = 64;
const LIFELINE_STOP_MS = 2 * KILL_GRACE_MS;
const LIFELINE_RELEASE_TOKEN = 'release';
const LIFELINE_KILL_TOKEN = 'kill';
const TERMINAL_GROUP_GUARD = [
  "trap '' INT TERM HUP",
  `( trap '' INT TERM HUP QUIT TSTP; read -r token <&3; case "$token" in ${LIFELINE_RELEASE_TOKEN}) ;; ${LIFELINE_KILL_TOKEN}) kill -s KILL 0 ;; *) kill -s TERM 0; command -p sleep ${KILL_GRACE_MS / 1000}; kill -s KILL 0 ;; esac ) </dev/null >/dev/null 2>&1 &`,
  'trap - INT TERM HUP',
  'exec "$@" 3<&-',
].join('\n');

export interface TerminalExitStatus {
  exitCode: number | null;
  signal: string | null;
}

export interface CreateTerminalParams {
  command: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  cwd?: string | null;
  outputByteLimit?: number | null;
}

interface TerminalRecord {
  child: ChildProcess;
  output: string;
  outputBytes: number;
  byteLimit: number;
  truncated: boolean;
  exitStatus: TerminalExitStatus | null;
  exitWaiters: Array<(status: TerminalExitStatus) => void>;
  exitDrainTimer: ReturnType<typeof setTimeout> | null;
  leaderExit: TerminalExitStatus | null;
  openOutputs: number;
  lifeline: Socket | null;
  lifelineEnded: boolean;
  lifelineAlive: boolean;
  stateWaiters: Set<() => void>;
  transcriptBytes: number;
  transcriptPaused: boolean;
  pausedTail: string;
}

function trimToCharBoundary(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length && (buf[start] & 0b1100_0000) === 0b1000_0000) start++;
  return buf.subarray(start);
}

function tailBytes(text: string, limit: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= limit) return text;
  return trimToCharBoundary(buf.subarray(buf.length - limit)).toString('utf8');
}

function trimRecordToLimit(record: TerminalRecord): void {
  if (record.outputBytes <= record.byteLimit) return;
  const kept = trimToCharBoundary(
    Buffer.from(record.output, 'utf8').subarray(record.outputBytes - record.byteLimit),
  );
  record.output = kept.toString('utf8');
  record.outputBytes = kept.length;
  record.truncated = true;
}

function finished(record: TerminalRecord): boolean {
  return record.leaderExit !== null && record.openOutputs === 0;
}

function notifyState(record: TerminalRecord): void {
  for (const waiter of record.stateWaiters) waiter();
}

function holdsWithin(
  record: TerminalRecord,
  condition: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (condition()) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const check = (): void => {
      if (!condition()) return;
      clearTimeout(timer);
      record.stateWaiters.delete(check);
      resolvePromise(true);
    };
    const timer = setTimeout(() => {
      record.stateWaiters.delete(check);
      resolvePromise(false);
    }, timeoutMs);
    record.stateWaiters.add(check);
  });
}

function endLifeline(record: TerminalRecord, token: string | null): void {
  if (record.lifeline === null || record.lifelineEnded) return;
  record.lifelineEnded = true;
  if (token === null) record.lifeline.end();
  else record.lifeline.end(`${token}\n`);
}

export class AcpTerminalSet {
  private readonly terminals = new Map<string, TerminalRecord>();
  private readonly emit: (event: ThreadEvent) => void;
  private readonly defaultCwd: string;
  private readonly log: PinoLogger;
  private readonly loginShellPath: string | null;
  private readonly cli: AgentCliEnv | null;
  private readonly exitOutputDrainMs: number;
  private disposed = false;

  constructor(opts: {
    defaultCwd: string;
    emit: (event: ThreadEvent) => void;
    log: PinoLogger;
    loginShellPath?: string | null;
    cli?: AgentCliEnv | null;
    exitOutputDrainMs?: number;
  }) {
    this.defaultCwd = opts.defaultCwd;
    this.emit = opts.emit;
    this.log = opts.log;
    this.loginShellPath = opts.loginShellPath ?? null;
    this.cli = opts.cli ?? null;
    this.exitOutputDrainMs = opts.exitOutputDrainMs ?? EXIT_OUTPUT_DRAIN_MS;
  }

  liveCount(): number {
    let count = 0;
    for (const record of this.terminals.values()) {
      if (record.exitStatus === null) count++;
    }
    return count;
  }

  create(params: CreateTerminalParams): { terminalId: string } {
    if (this.disposed) {
      throw new Error('thread is closing — no new terminals');
    }
    if (params.command === '') {
      throw new Error('terminal command is empty');
    }
    if (this.terminals.size >= MAX_TERMINALS_PER_THREAD) {
      throw new Error(
        `terminal limit reached (${MAX_TERMINALS_PER_THREAD} per thread) — release finished terminals first`,
      );
    }
    const terminalId = crypto.randomUUID();
    const overlay: Record<string, string> = {};
    for (const entry of params.env ?? []) overlay[entry.name] = entry.value;
    const env = withHostedAgentMarker(this.spawnEnv(overlay));
    const cwd =
      params.cwd != null
        ? isAbsolute(params.cwd)
          ? params.cwd
          : resolve(this.defaultCwd, params.cwd)
        : this.defaultCwd;

    const win = process.platform === 'win32';
    const resolved = win ? resolveWindowsCommand(params.command, envPath(env)) : params.command;
    const wrap = win && /\.(cmd|bat)$/i.test(resolved);
    const { cmd, args } = wrap
      ? windowsCmdWrap(resolved, params.args ?? [])
      : { cmd: resolved, args: params.args ?? [] };
    const child = win
      ? spawn(cmd, args, {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          detached: false,
          windowsHide: true,
          windowsVerbatimArguments: wrap,
        })
      : spawn('/bin/sh', ['-c', TERMINAL_GROUP_GUARD, 'sh', cmd, ...args], {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
          shell: false,
          detached: true,
          windowsHide: true,
        });
    const outputs = [child.stdout, child.stderr].filter((stream) => stream !== null);
    const lifelineStream = child.stdio[3];
    const lifeline = lifelineStream instanceof Socket ? lifelineStream : null;

    const rawLimit = params.outputByteLimit;
    const record: TerminalRecord = {
      child,
      output: '',
      outputBytes: 0,
      byteLimit:
        typeof rawLimit === 'number' && rawLimit > 0
          ? Math.floor(rawLimit)
          : DEFAULT_OUTPUT_BYTE_LIMIT,
      truncated: false,
      exitStatus: null,
      exitWaiters: [],
      exitDrainTimer: null,
      leaderExit: null,
      openOutputs: outputs.length,
      lifeline,
      lifelineEnded: false,
      lifelineAlive: lifeline !== null,
      stateWaiters: new Set(),
      transcriptBytes: 0,
      transcriptPaused: false,
      pausedTail: '',
    };
    this.terminals.set(terminalId, record);
    this.safeEmit({
      kind: 'terminal_created',
      terminalId,
      command: params.command,
      args: params.args ?? [],
      ts: Date.now(),
    });

    const onChunk = (chunk: string): void => {
      if (record.exitStatus === null) this.ingestChunk(terminalId, record, chunk);
    };
    const onProgress = (): void => {
      const exit = record.leaderExit;
      if (exit !== null && record.openOutputs === 0) {
        if (record.exitDrainTimer !== null) clearTimeout(record.exitDrainTimer);
        this.settleExit(terminalId, record, exit);
        endLifeline(record, LIFELINE_RELEASE_TOKEN);
      }
      notifyState(record);
    };
    const onOutputClosed = (): void => {
      record.openOutputs--;
      onProgress();
    };
    for (const stream of outputs) {
      stream.setEncoding('utf8');
      stream.on('data', onChunk);
      stream.once('close', onOutputClosed);
    }
    lifeline?.on('error', (err) => {
      this.log.debug({ err, terminalId }, '[acp-terminals] terminal lifeline pipe error');
    });
    lifeline?.once('close', () => {
      record.lifelineAlive = false;
      notifyState(record);
    });
    lifeline?.resume();
    let spawned = false;
    child.on('spawn', () => {
      spawned = true;
    });
    child.on('error', (err) => {
      if (spawned) {
        this.log.warn({ err, terminalId }, '[acp-terminals] child error after spawn');
        return;
      }
      onChunk(`${err.message}\n`);
      this.settleExit(terminalId, record, { exitCode: 127, signal: null });
      lifeline?.destroy();
    });
    child.on('exit', (code, signal) => {
      record.leaderExit = { exitCode: code, signal };
      if (record.openOutputs > 0) {
        record.exitDrainTimer = setTimeout(() => {
          setImmediate(() => this.settleExit(terminalId, record, { exitCode: code, signal }));
        }, this.exitOutputDrainMs);
        record.exitDrainTimer.unref();
      }
      onProgress();
    });
    return { terminalId };
  }

  output(terminalId: string): {
    output: string;
    truncated: boolean;
    exitStatus: TerminalExitStatus | null;
  } {
    const record = this.mustGet(terminalId);
    trimRecordToLimit(record);
    return {
      output: record.output,
      truncated: record.truncated,
      exitStatus: record.exitStatus,
    };
  }

  waitForExit(terminalId: string): Promise<TerminalExitStatus> {
    const record = this.mustGet(terminalId);
    if (record.exitStatus !== null) return Promise.resolve(record.exitStatus);
    return new Promise((resolvePromise) => {
      record.exitWaiters.push(resolvePromise);
    });
  }

  async kill(terminalId: string): Promise<void> {
    await this.stop(terminalId, this.mustGet(terminalId));
  }

  async release(terminalId: string): Promise<void> {
    const record = this.terminals.get(terminalId);
    if (record === undefined) return;
    await this.stop(terminalId, record);
    this.settleExit(terminalId, record, record.leaderExit ?? { exitCode: null, signal: 'SIGKILL' });
    this.terminals.delete(terminalId);
    if (record.exitDrainTimer !== null) clearTimeout(record.exitDrainTimer);
    record.child.stdout?.destroy();
    record.child.stderr?.destroy();
    record.lifeline?.unref();
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const ids = [...this.terminals.keys()];
    await Promise.allSettled(ids.map((id) => this.release(id)));
  }

  private async stop(terminalId: string, record: TerminalRecord): Promise<void> {
    if (record.lifeline === null) {
      if (record.exitStatus === null) {
        await this.terminateLeaderTree(terminalId, record);
      }
      return;
    }
    const pid = record.child.pid;
    if (!finished(record) && pid !== undefined) {
      if (record.lifelineAlive && !record.lifelineEnded) {
        const leaderRunning = !hasExited(record.child);
        if (leaderRunning) {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch (err) {
            this.log.debug({ err, pid }, '[acp-terminals] SIGTERM to the terminal group failed');
          }
          await holdsWithin(record, () => finished(record), KILL_GRACE_MS);
        }
        if (!finished(record)) {
          endLifeline(record, leaderRunning ? LIFELINE_KILL_TOKEN : null);
          const killWithinMs = leaderRunning ? KILL_GRACE_MS : LIFELINE_STOP_MS;
          if (!(await holdsWithin(record, () => finished(record), killWithinMs))) {
            this.log.warn(
              { terminalId, pid, openOutputs: record.openOutputs },
              '[acp-terminals] terminal output stayed open after its process group was killed',
            );
          }
        }
      } else if (!hasExited(record.child)) {
        await this.terminateLeaderTree(terminalId, record);
      }
    }
    if (!(await holdsWithin(record, () => !record.lifelineAlive, LIFELINE_STOP_MS))) {
      this.log.warn(
        { terminalId, pid: record.child.pid },
        '[acp-terminals] terminal lifeline had not finished stopping its process group when the stop returned',
      );
    }
  }

  private async terminateLeaderTree(terminalId: string, record: TerminalRecord): Promise<void> {
    if (!(await terminateAgentTree(record.child, { graceMs: KILL_GRACE_MS }))) {
      this.log.warn(
        { terminalId, pid: record.child.pid },
        '[acp-terminals] terminal command was still running after its stop',
      );
    }
  }

  private spawnEnv(overlay: Record<string, string>): Record<string, string> {
    const env = mergedEnv(overlay);
    if (overlaySetsPath(overlay)) {
      return this.cli === null ? env : { ...withAgentCliVars(env, this.cli), ...overlay };
    }
    const withLogin =
      this.loginShellPath === null ? env : withLoginShellPathEnv(env, this.loginShellPath);
    if (this.cli === null) return withLogin;
    return { ...withAgentCliEnv(withLogin, this.cli), ...overlay };
  }

  private mustGet(terminalId: string): TerminalRecord {
    const record = this.terminals.get(terminalId);
    if (record === undefined) throw new Error(`unknown terminal '${terminalId}'`);
    return record;
  }

  private safeEmit(event: ThreadEvent): void {
    try {
      this.emit(event);
    } catch (err) {
      this.log.warn({ err, kind: event.kind }, '[acp-terminals] transcript emit failed');
    }
  }

  private ingestChunk(terminalId: string, record: TerminalRecord, chunk: string): void {
    if (chunk === '') return;
    record.output += chunk;
    record.outputBytes += Buffer.byteLength(chunk, 'utf8');
    if (record.outputBytes > record.byteLimit * 2) {
      trimRecordToLimit(record);
    } else if (record.outputBytes > record.byteLimit) {
      record.truncated = true;
    }
    if (!record.transcriptPaused) {
      const bytes = Buffer.byteLength(chunk, 'utf8');
      if (record.transcriptBytes + bytes <= TERMINAL_TRANSCRIPT_BYTE_CAP) {
        record.transcriptBytes += bytes;
        this.safeEmit({ kind: 'terminal_output', terminalId, chunk, ts: Date.now() });
        return;
      }
      record.transcriptPaused = true;
    }
    record.pausedTail = tailBytes(record.pausedTail + chunk, TERMINAL_TRANSCRIPT_TAIL_BYTES);
  }

  private settleExit(terminalId: string, record: TerminalRecord, status: TerminalExitStatus): void {
    if (record.exitStatus !== null) return;
    record.exitStatus = status;
    trimRecordToLimit(record);
    if (record.transcriptPaused && record.pausedTail !== '') {
      this.safeEmit({
        kind: 'terminal_output',
        terminalId,
        chunk: `\n… [output truncated — resuming at the end]\n${record.pausedTail}`,
        ts: Date.now(),
      });
    }
    this.safeEmit({
      kind: 'terminal_exit',
      terminalId,
      exitCode: status.exitCode,
      signal: status.signal,
      ts: Date.now(),
    });
    const waiters = record.exitWaiters;
    record.exitWaiters = [];
    for (const waiter of waiters) {
      try {
        waiter(status);
      } catch (err) {
        this.log.warn({ err, terminalId }, '[acp-terminals] exit waiter threw');
      }
    }
  }
}
