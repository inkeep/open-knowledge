import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, existsSync, openSync, writeSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, type MockInstance, onTestFinished, test, vi } from 'vitest';
import { getLogger, PinoLogger } from '../logger.ts';
import { isLockProcessRunning, readProcessState } from '../process-scan.ts';
import { AcpTerminalSet, type TerminalExitStatus } from './terminals.ts';

const log = getLogger('acp-terminals-test');

let sets: AcpTerminalSet[] = [];
function makeSet(events: ThreadEvent[], loginShellPath?: string): AcpTerminalSet {
  const set = new AcpTerminalSet({
    defaultCwd: process.cwd(),
    emit: (event) => events.push(event),
    log,
    ...(loginShellPath !== undefined ? { loginShellPath } : {}),
  });
  sets.push(set);
  return set;
}
afterEach(async () => {
  await Promise.allSettled(sets.map((s) => s.disposeAll()));
  sets = [];
});

function node(code: string): { command: string; args: string[] } {
  return { command: process.execPath, args: ['-e', code] };
}

const SETTLE_DEADLINE_MS = 10_000;
const BACKGROUND_CASE_TIMEOUT_MS = 20_000;
const FIXTURE_EXIT_DEADLINE_MS = 15_000;
const FIXTURE_CASE_TIMEOUT_MS = 30_000;

async function exitWithin(
  set: AcpTerminalSet,
  terminalId: string,
): Promise<TerminalExitStatus | 'not settled'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'not settled'>((resolvePromise) => {
    timer = setTimeout(() => resolvePromise('not settled'), SETTLE_DEADLINE_MS);
  });
  try {
    return await Promise.race([set.waitForExit(terminalId), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const backgroundHolder = {
  command: 'sh',
  args: ['-c', 'sleep 60 & echo "bg:$!"; echo leader-done'],
};

function printedPid(set: AcpTerminalSet, terminalId: string, label: string): number {
  const printed = new RegExp(`${label}:(\\d+)`).exec(set.output(terminalId).output)?.[1];
  if (printed === undefined) throw new Error(`the command did not print its ${label} pid`);
  return Number(printed);
}

async function settledBackgroundHolder(
  set: AcpTerminalSet,
): Promise<{ terminalId: string; backgroundPid: number }> {
  const { terminalId } = set.create(backgroundHolder);
  expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
  const backgroundPid = printedPid(set, terminalId, 'bg');
  expect(isLockProcessRunning(backgroundPid)).toBe(true);
  return { terminalId, backgroundPid };
}

class WarningRecorder extends PinoLogger {
  readonly warnings: Array<{ data: unknown; message: string }> = [];

  override warn(data: unknown, message: string): void {
    this.warnings.push({ data, message });
  }
}

function makeRecordedSet(): { set: AcpTerminalSet; recorder: WarningRecorder } {
  const recorder = new WarningRecorder('acp-terminals-warnings-test');
  const set = new AcpTerminalSet({ defaultCwd: process.cwd(), emit: () => {}, log: recorder });
  sets.push(set);
  return { set, recorder };
}

async function outputMatchesWithin(
  set: AcpTerminalSet,
  terminalId: string,
  pattern: RegExp,
): Promise<boolean> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  while (!pattern.test(set.output(terminalId).output)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

function releaseFifoReader(fifo: string): void {
  try {
    const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    writeSync(fd, '\n');
    closeSync(fd);
  } catch {}
}

async function reapedWithin(pid: number): Promise<boolean> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  while (readProcessState(pid).status !== 'gone') {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

async function stillRunningAfterDeadline(pid: number): Promise<boolean> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  while (isLockProcessRunning(pid)) {
    if (Date.now() > deadline) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

const KILLED_EXIT_SLACK_MS = 500;

async function goneWithin(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isLockProcessRunning(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

async function fileAppearsWithin(path: string): Promise<boolean> {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  while (!existsSync(path)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

function signalsSent(kills: MockInstance<typeof process.kill>): Parameters<typeof process.kill>[] {
  return kills.mock.calls.filter(([, signal]) => signal !== 0);
}

describe('AcpTerminalSet', () => {
  test('runs a command: output captured, exit 0, transcript events in order', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(node("process.stdout.write('hello from terminal')"));
    const status = await set.waitForExit(terminalId);
    expect(status).toEqual({ exitCode: 0, signal: null });

    const out = set.output(terminalId);
    expect(out.output).toBe('hello from terminal');
    expect(out.truncated).toBe(false);
    expect(out.exitStatus).toEqual({ exitCode: 0, signal: null });

    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe('terminal_created');
    expect(kinds).toContain('terminal_output');
    expect(kinds[kinds.length - 1]).toBe('terminal_exit');
    const created = events[0];
    if (created.kind !== 'terminal_created') throw new Error('unreachable');
    expect(created.terminalId).toBe(terminalId);
    expect(created.command).toBe(process.execPath);
  });

  test('a created terminal carries the hosted-agent marker', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(
      node(`process.stdout.write(String(process.env.${OK_HOSTED_AGENT_ENV} ?? 'ABSENT'))`),
    );
    await set.waitForExit(terminalId);
    expect(set.output(terminalId).output).toBe('1');
  });

  test('an explicit env overlay does not displace the hosted-agent marker', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create({
      ...node(
        `process.stdout.write(String(process.env.${OK_HOSTED_AGENT_ENV} ?? 'ABSENT') + ':' + String(process.env.MY_VAR))`,
      ),
      env: [{ name: 'MY_VAR', value: 'kept' }],
    });
    await set.waitForExit(terminalId);
    expect(set.output(terminalId).output).toBe('1:kept');
  });

  test('appends the login-shell PATH to a command env', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events, '/opt/only-in-the-login-shell');
    const { terminalId } = set.create(node('process.stdout.write(String(process.env.PATH))'));
    await set.waitForExit(terminalId);
    const path = set.output(terminalId).output;
    expect(path).toContain('/opt/only-in-the-login-shell');
    expect(path.endsWith('/opt/only-in-the-login-shell')).toBe(true);
  });

  test.skipIf(process.platform === 'win32')(
    'a PATH the agent supplied wins over the login-shell PATH',
    async () => {
      const events: ThreadEvent[] = [];
      const set = makeSet(events, '/opt/only-in-the-login-shell');
      const { terminalId } = set.create({
        ...node('process.stdout.write(String(process.env.PATH))'),
        env: [{ name: 'PATH', value: '/agent/chose/this' }],
      });
      await set.waitForExit(terminalId);
      expect(set.output(terminalId).output).toBe('/agent/chose/this');
    },
  );

  test('captures stderr interleaved and a non-zero exit code', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(node("process.stderr.write('boom'); process.exit(3)"));
    const status = await set.waitForExit(terminalId);
    expect(status.exitCode).toBe(3);
    expect(set.output(terminalId).output).toContain('boom');
    const exit = events[events.length - 1];
    if (exit.kind !== 'terminal_exit') throw new Error('unreachable');
    expect(exit.exitCode).toBe(3);
    expect(exit.signal).toBeNull();
  });

  test('front-truncates retained output at outputByteLimit', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create({
      ...node("process.stdout.write('a'.repeat(500) + 'TAIL-MARKER')"),
      outputByteLimit: 128,
    });
    await set.waitForExit(terminalId);
    const out = set.output(terminalId);
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(out.output, 'utf8')).toBeLessThanOrEqual(128);
    expect(out.output.endsWith('TAIL-MARKER')).toBe(true);
  });

  test('front-truncation lands on a character boundary (multi-byte safe)', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create({
      ...node("process.stdout.write('\\u3042'.repeat(200))"),
      outputByteLimit: 100,
    });
    await set.waitForExit(terminalId);
    const out = set.output(terminalId);
    expect(out.truncated).toBe(true);
    expect(out.output).not.toContain('�');
    expect([...out.output].every((ch) => ch === 'あ')).toBe(true);
  });

  test('kill terminates a long-running command; output stays readable', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(
      node("process.stdout.write('started'); setInterval(() => {}, 1000)"),
    );
    const deadline = Date.now() + 5_000;
    while (!set.output(terminalId).output.includes('started')) {
      if (Date.now() > deadline) throw new Error('command never produced output');
      await new Promise((r) => setTimeout(r, 25));
    }
    await set.kill(terminalId);
    const status = await set.waitForExit(terminalId);
    expect(status.exitCode === null || status.exitCode !== 0).toBe(true);
    expect(set.output(terminalId).output).toContain('started');
    await set.release(terminalId);
    expect(() => set.output(terminalId)).toThrow('unknown terminal');
  });

  test('waitForExit resolves for an already-exited terminal', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(node('process.exit(0)'));
    await set.waitForExit(terminalId);
    const again = await set.waitForExit(terminalId);
    expect(again.exitCode).toBe(0);
  });

  test('a nonexistent command surfaces as exit 127 with the error in output', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create({ command: '/definitely/not/a/real/binary' });
    const status = await set.waitForExit(terminalId);
    expect(status.exitCode).toBe(127);
    expect(set.output(terminalId).output.length).toBeGreaterThan(0);
  });

  test('pauses transcript emission past the cap and replays the tail on exit', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(
      node(
        "for (let i = 0; i < 40; i++) process.stdout.write('x'.repeat(8192)); process.stdout.write('FINAL-MARKER');",
      ),
    );
    await set.waitForExit(terminalId);
    const chunks = events.filter(
      (e): e is Extract<ThreadEvent, { kind: 'terminal_output' }> => e.kind === 'terminal_output',
    );
    const transcriptBytes = chunks.reduce((n, c) => n + Buffer.byteLength(c.chunk, 'utf8'), 0);
    expect(transcriptBytes).toBeLessThan(300 * 1024);
    expect(chunks[chunks.length - 1]?.chunk).toContain('FINAL-MARKER');
    expect(chunks.some((c) => c.chunk.includes('[output truncated'))).toBe(true);
  });

  test('the exit-time tail replay never repeats bytes the live stream carried', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const { terminalId } = set.create(
      node(
        "for (let i = 0; i < 32; i++) process.stdout.write('x'.repeat(8192)); setTimeout(() => { process.stdout.write('UNIQUE-SUFFIX'); }, 50);",
      ),
    );
    await set.waitForExit(terminalId);
    const chunks = events.filter(
      (e): e is Extract<ThreadEvent, { kind: 'terminal_output' }> => e.kind === 'terminal_output',
    );
    const joined = chunks.map((c) => c.chunk).join('');
    expect(joined.split('UNIQUE-SUFFIX')).toHaveLength(2);
    expect(Buffer.byteLength(joined, 'utf8')).toBeLessThan(256 * 1024 + 200);
  });

  test('rejects terminal creation past the per-thread cap', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const ids: string[] = [];
    for (let i = 0; i < 64; i++) {
      ids.push(set.create(node('process.exit(0)')).terminalId);
    }
    expect(() => set.create(node('process.exit(0)'))).toThrow('terminal limit');
    await set.waitForExit(ids[0]);
    await set.release(ids[0]);
    expect(() => set.create(node('process.exit(0)'))).not.toThrow();
  });

  test.skipIf(process.platform === 'win32')(
    'settles when the command exits while a background child still holds its output pipes',
    async () => {
      const set = makeSet([]);
      const { terminalId } = set.create(backgroundHolder);
      expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
      const out = set.output(terminalId);
      expect(out.exitStatus).toEqual({ exitCode: 0, signal: null });
      expect(out.output).toMatch(/^bg:\d+\nleader-done\n$/);
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'kill stops a background child that outlived the command',
    async () => {
      const set = makeSet([]);
      const { terminalId, backgroundPid } = await settledBackgroundHolder(set);
      await set.kill(terminalId);
      expect(
        await stillRunningAfterDeadline(backgroundPid),
        `background pid ${backgroundPid} still running`,
      ).toBe(false);
      expect(set.output(terminalId).exitStatus).toEqual({ exitCode: 0, signal: null });
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'release stops a background child that outlived the command',
    async () => {
      const set = makeSet([]);
      const { terminalId, backgroundPid } = await settledBackgroundHolder(set);
      await set.release(terminalId);
      expect(
        await stillRunningAfterDeadline(backgroundPid),
        `background pid ${backgroundPid} still running`,
      ).toBe(false);
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'disposeAll stops a background child that outlived the command',
    async () => {
      const set = makeSet([]);
      const { backgroundPid } = await settledBackgroundHolder(set);
      await set.disposeAll();
      expect(
        await stillRunningAfterDeadline(backgroundPid),
        `background pid ${backgroundPid} still running`,
      ).toBe(false);
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'release of a finished terminal leaves a group member that redirected its output running',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-redirected-'));
      const hold = join(dir, 'hold');
      let memberPid: number | undefined;
      try {
        const set = makeSet([]);
        const { terminalId } = set.create({
          command: 'sh',
          args: [
            '-c',
            'mkfifo "$1" && { (read -r _ <"$1") </dev/null >/dev/null 2>&1 & echo "member:$!"; }',
            'sh',
            hold,
          ],
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        memberPid = printedPid(set, terminalId, 'member');
        await set.release(terminalId);
        expect(isLockProcessRunning(memberPid), `member pid ${memberPid} was stopped`).toBe(true);
      } finally {
        try {
          const fd = openSync(hold, constants.O_WRONLY | constants.O_NONBLOCK);
          writeSync(fd, '\n');
          closeSync(fd);
        } catch {}
        if (memberPid !== undefined) {
          expect(
            await stillRunningAfterDeadline(memberPid),
            `member pid ${memberPid} still running`,
          ).toBe(false);
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'a server that dies ends the process group of a terminal it still held',
    async () => {
      const terminalsModule = new URL('./terminals.ts', import.meta.url).href;
      const loggerModule = new URL('../logger.ts', import.meta.url).href;
      const server = spawn(
        process.execPath,
        [
          '--conditions=@inkeep/source',
          '--input-type=module',
          '-e',
          `
            const { AcpTerminalSet } = await import(${JSON.stringify(terminalsModule)});
            const { getLogger } = await import(${JSON.stringify(loggerModule)});
            let seen = '';
            let reported = false;
            const set = new AcpTerminalSet({
              defaultCwd: process.cwd(),
              log: getLogger('acp-terminals-crash-fixture'),
              emit: (event) => {
                if (event.kind !== 'terminal_output' || reported) return;
                seen += event.chunk;
                if (!/leader:\\d+/.test(seen)) return;
                reported = true;
                process.stdout.write(seen);
              },
            });
            set.create({ command: 'sh', args: ['-c', 'sleep 60 & echo "bg:$!"; echo "leader:$$"; wait'] });
          `,
        ],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      const serverExited = new Promise<void>((resolvePromise) =>
        server.once('exit', () => resolvePromise()),
      );
      try {
        let printed = '';
        server.stdout.setEncoding('utf8');
        const ready = new Promise<boolean>((resolvePromise) => {
          const timer = setTimeout(() => resolvePromise(false), SETTLE_DEADLINE_MS);
          server.stdout.on('data', (chunk: string) => {
            printed += chunk;
            if (!/leader:\d+/.test(printed)) return;
            clearTimeout(timer);
            resolvePromise(true);
          });
          server.once('exit', () => {
            clearTimeout(timer);
            resolvePromise(/leader:\d+/.test(printed));
          });
        });
        expect(await ready, `the fixture server printed: ${printed}`).toBe(true);
        const pids = ['bg', 'leader'].map((label) => {
          const pid = Number(new RegExp(`${label}:(\\d+)`).exec(printed)?.[1]);
          expect(isLockProcessRunning(pid)).toBe(true);
          return pid;
        });
        server.kill('SIGKILL');
        await serverExited;
        for (const pid of pids) {
          expect(await stillRunningAfterDeadline(pid), `pid ${pid} still running`).toBe(false);
        }
      } finally {
        if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
        await serverExited;
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'output a background child writes after the command settled is not reported',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-late-'));
      try {
        const events: ThreadEvent[] = [];
        const set = makeSet(events);
        const go = join(dir, 'go');
        const wrote = join(dir, 'wrote');
        const { terminalId } = set.create({
          command: 'sh',
          args: [
            '-c',
            'go="$1"; wrote="$2"; (while [ ! -e "$go" ]; do sleep 0.05; done; echo late-output; : > "$wrote") & echo early-output',
            'sh',
            go,
            wrote,
          ],
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        await writeFile(go, '');
        const deadline = Date.now() + SETTLE_DEADLINE_MS;
        while (!existsSync(wrote)) {
          if (Date.now() > deadline) throw new Error('the background child never wrote');
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(set.output(terminalId).output).toBe('early-output\n');
        const exitIndex = events.findIndex((e) => e.kind === 'terminal_exit');
        expect(events.slice(exitIndex + 1).map((e) => e.kind)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test('refuses an empty command before spawning anything', () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    expect(() => set.create({ command: '' })).toThrow('terminal command is empty');
    expect(events).toEqual([]);
    expect(set.liveCount()).toBe(0);
  });

  test.skipIf(process.platform === 'win32')(
    'kill ends a command and its background child that both ignore SIGTERM',
    async () => {
      const { set, recorder } = makeRecordedSet();
      const { terminalId } = set.create({
        command: 'sh',
        args: ['-c', 'trap "" TERM; sleep 60 & echo "bg:$!"; echo "leader:$$"; wait'],
      });
      expect(await outputMatchesWithin(set, terminalId, /leader:\d+/)).toBe(true);
      const backgroundPid = printedPid(set, terminalId, 'bg');
      await set.kill(terminalId);
      expect(await exitWithin(set, terminalId)).toEqual({ exitCode: null, signal: 'SIGKILL' });
      expect(
        await stillRunningAfterDeadline(backgroundPid),
        `background pid ${backgroundPid} still running`,
      ).toBe(false);
      expect(recorder.warnings).toEqual([]);
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'warns when a process that left the group still holds the output after the lifeline kill',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-escaped-'));
      const hold = join(dir, 'hold');
      let escapedPid: number | undefined;
      try {
        execFileSync('mkfifo', [hold]);
        const { set, recorder } = makeRecordedSet();
        const { terminalId } = set.create(
          node(
            `const escaped = require('node:child_process').spawn('sh', ['-c', 'read -r _ <"$1"', 'sh', ${JSON.stringify(hold)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); escaped.unref(); process.stdout.write('escaped:' + escaped.pid + ' leader:' + process.pid + '\\n');`,
          ),
        );
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        escapedPid = printedPid(set, terminalId, 'escaped');
        const leaderPid = printedPid(set, terminalId, 'leader');
        await set.kill(terminalId);
        expect(isLockProcessRunning(escapedPid)).toBe(true);
        expect(recorder.warnings).toEqual([
          {
            data: { terminalId, pid: leaderPid, openOutputs: 2 },
            message:
              '[acp-terminals] terminal output stayed open after its process group was killed',
          },
        ]);
      } finally {
        releaseFifoReader(hold);
        if (escapedPid !== undefined) {
          expect(
            await stillRunningAfterDeadline(escapedPid),
            `escaped pid ${escapedPid} still running`,
          ).toBe(false);
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'once the command has been reaped, the lifeline sends a leftover child TERM and gives it the grace to exit cleanly, and the server signals nothing',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-reaped-'));
      const kills = vi.spyOn(process, 'kill');
      onTestFinished(() => kills.mockRestore());
      try {
        const set = makeSet([]);
        const { terminalId } = set.create({
          command: 'sh',
          args: [
            '-c',
            '( trap \'echo term > "$1/term"; sleep 0.3; echo clean > "$1/clean"; exit 0\' TERM; : > "$1/armed"; sleep 60 & wait ) & echo "bg:$!"',
            'sh',
            dir,
          ],
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        expect(await fileAppearsWithin(join(dir, 'armed'))).toBe(true);
        const backgroundPid = printedPid(set, terminalId, 'bg');
        kills.mockClear();
        await set.kill(terminalId);
        expect(
          await stillRunningAfterDeadline(backgroundPid),
          `background pid ${backgroundPid} still running`,
        ).toBe(false);
        expect(existsSync(join(dir, 'term')), 'the child never received TERM').toBe(true);
        expect(
          existsSync(join(dir, 'clean')),
          'the child was killed before its TERM handler finished',
        ).toBe(true);
        expect(signalsSent(kills)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'once the command has been reaped, a leftover child that ignores TERM keeps running through the grace and is then killed',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-ignores-term-'));
      const kills = vi.spyOn(process, 'kill');
      onTestFinished(() => kills.mockRestore());
      try {
        const set = makeSet([]);
        const { terminalId } = set.create({
          command: 'sh',
          args: [
            '-c',
            [
              '( trap \'echo term > "$1/term"; exit 0\' TERM; : > "$1/armed"; sleep 60 & wait ) &',
              '( trap "" TERM; : > "$1/ignoring"; while :; do [ -e "$1/term" ] && echo beat >> "$1/beats"; sleep 0.1; done ) &',
              'echo "ignorer:$!"',
            ].join(' '),
            'sh',
            dir,
          ],
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        expect(await fileAppearsWithin(join(dir, 'armed'))).toBe(true);
        expect(await fileAppearsWithin(join(dir, 'ignoring'))).toBe(true);
        const ignorerPid = printedPid(set, terminalId, 'ignorer');
        kills.mockClear();
        await set.kill(terminalId);
        expect(
          await stillRunningAfterDeadline(ignorerPid),
          `TERM-ignoring pid ${ignorerPid} still running`,
        ).toBe(false);
        expect(existsSync(join(dir, 'term')), 'the group never received TERM').toBe(true);
        const beats = existsSync(join(dir, 'beats'))
          ? (await readFile(join(dir, 'beats'), 'utf8')).split('\n').filter(Boolean)
          : [];
        expect(
          beats.length,
          'the TERM-ignoring child was killed without a grace after TERM',
        ).toBeGreaterThanOrEqual(3);
        expect(signalsSent(kills)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'once the command has been reaped, a leftover that redirected its output and ignores TERM is dead when kill resolves',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-redirected-ignorer-'));
      try {
        const set = makeSet([]);
        const { terminalId } = set.create({
          command: 'sh',
          args: [
            '-c',
            '( trap "" TERM; : > "$1/ignoring"; while :; do sleep 0.1; done ) </dev/null >/dev/null 2>&1 & echo "ignorer:$!"; sleep 60 &',
            'sh',
            dir,
          ],
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        expect(await fileAppearsWithin(join(dir, 'ignoring'))).toBe(true);
        const ignorerPid = printedPid(set, terminalId, 'ignorer');
        await set.kill(terminalId);
        expect(
          await goneWithin(ignorerPid, KILLED_EXIT_SLACK_MS),
          `TERM-ignoring pid ${ignorerPid} was still running after kill resolved`,
        ).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'the lifeline keeps its grace whatever PATH the agent gives the terminal',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-lifeline-path-'));
      try {
        const set = makeSet([]);
        const { terminalId } = set.create({
          command: '/bin/sh',
          args: [
            '-c',
            'PATH=/usr/bin:/bin; ( trap \'echo term > "$1/term"; sleep 0.3; echo clean > "$1/clean"; exit 0\' TERM; : > "$1/armed"; sleep 60 & wait ) & echo "bg:$!"',
            'sh',
            dir,
          ],
          env: [{ name: 'PATH', value: dir }],
          cwd: dir,
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        expect(await fileAppearsWithin(join(dir, 'armed'))).toBe(true);
        const backgroundPid = printedPid(set, terminalId, 'bg');
        await set.kill(terminalId);
        expect(
          await stillRunningAfterDeadline(backgroundPid),
          `background pid ${backgroundPid} still running`,
        ).toBe(false);
        expect(existsSync(join(dir, 'term')), 'the child never received TERM').toBe(true);
        expect(
          existsSync(join(dir, 'clean')),
          'the child was killed before its TERM handler finished',
        ).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'once its lifeline is gone, stopping a terminal again signals nothing',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-lifeline-gone-'));
      const hold = join(dir, 'hold');
      const kills = vi.spyOn(process, 'kill');
      onTestFinished(() => kills.mockRestore());
      let memberPid: number | undefined;
      try {
        const set = makeSet([]);
        const { terminalId } = set.create({
          command: 'sh',
          args: [
            '-c',
            'mkfifo "$2" && { (trap \'echo term > "$1/term"\' TERM; : > "$1/armed"; read -r _ <"$2") </dev/null >/dev/null 2>&1 & echo "member:$!"; }',
            'sh',
            dir,
            hold,
          ],
        });
        expect(await exitWithin(set, terminalId)).toEqual({ exitCode: 0, signal: null });
        expect(await fileAppearsWithin(join(dir, 'armed'))).toBe(true);
        memberPid = printedPid(set, terminalId, 'member');
        await set.kill(terminalId);
        kills.mockClear();
        await set.kill(terminalId);
        await set.release(terminalId);
        expect(signalsSent(kills)).toEqual([]);
        expect(isLockProcessRunning(memberPid), `member pid ${memberPid} was stopped`).toBe(true);
      } finally {
        releaseFifoReader(hold);
        if (memberPid !== undefined) {
          expect(
            await stillRunningAfterDeadline(memberPid),
            `member pid ${memberPid} still running`,
          ).toBe(false);
          expect(existsSync(join(dir, 'term')), 'the member received TERM').toBe(false);
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'release settles a terminal whose output outlived the group kill, once and before it leaves the set',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-unsettled-'));
      const hold = join(dir, 'hold');
      let escapedPid: number | undefined;
      try {
        execFileSync('mkfifo', [hold]);
        const events: ThreadEvent[] = [];
        const set = new AcpTerminalSet({
          defaultCwd: process.cwd(),
          emit: (event) => events.push(event),
          log,
          exitOutputDrainMs: 60_000,
        });
        sets.push(set);
        const { terminalId } = set.create(
          node(
            `const escaped = require('node:child_process').spawn('sh', ['-c', 'read -r _ <"$1"', 'sh', ${JSON.stringify(hold)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); escaped.unref(); process.stdout.write('escaped:' + escaped.pid + ' leader:' + process.pid + '\\n');`,
          ),
        );
        expect(await outputMatchesWithin(set, terminalId, /leader:\d+/)).toBe(true);
        escapedPid = printedPid(set, terminalId, 'escaped');
        expect(await reapedWithin(printedPid(set, terminalId, 'leader'))).toBe(true);
        const settled = exitWithin(set, terminalId);
        await set.release(terminalId);
        expect(
          events.filter((event) => event.kind === 'terminal_exit').map((event) => event.terminalId),
        ).toEqual([terminalId]);
        expect(await settled).toEqual({ exitCode: 0, signal: null });
        expect(() => set.output(terminalId)).toThrow('unknown terminal');
      } finally {
        releaseFifoReader(hold);
        if (escapedPid !== undefined) {
          expect(
            await stillRunningAfterDeadline(escapedPid),
            `escaped pid ${escapedPid} still running`,
          ).toBe(false);
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
    BACKGROUND_CASE_TIMEOUT_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'a released terminal leaves no handle that keeps its server running, and nothing is emitted for it before that server exits',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'acp-terminal-drain-'));
      const hold = join(dir, 'hold');
      execFileSync('mkfifo', [hold]);
      const terminalsModule = new URL('./terminals.ts', import.meta.url).href;
      const loggerModule = new URL('../logger.ts', import.meta.url).href;
      const escapee = `const e = require('node:child_process').spawn('sh', ['-c', 'read -r _ <"$1"', 'sh', ${JSON.stringify(hold)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); e.unref(); process.stdout.write('escaped:' + e.pid + '\\n');`;
      const server = spawn(
        process.execPath,
        [
          '--conditions=@inkeep/source',
          '--input-type=module',
          '-e',
          `
            const { AcpTerminalSet } = await import(${JSON.stringify(terminalsModule)});
            const { getLogger } = await import(${JSON.stringify(loggerModule)});
            let released = false;
            let seen = '';
            let onEscaped = () => {};
            const escaped = new Promise((resolvePromise) => { onEscaped = resolvePromise; });
            const set = new AcpTerminalSet({
              defaultCwd: process.cwd(),
              log: getLogger('acp-terminals-drain-fixture'),
              exitOutputDrainMs: 60000,
              emit: (event) => {
                if (released) process.stdout.write('late:' + event.kind + '\\n');
                if (event.kind !== 'terminal_output') return;
                seen += event.chunk;
                if (/escaped:\\d+/.test(seen)) onEscaped();
              },
            });
            const { terminalId } = set.create({ command: process.execPath, args: ['-e', ${JSON.stringify(escapee)}] });
            await escaped;
            process.stdout.write(seen);
            await set.release(terminalId);
            released = true;
            process.stdout.write('released\\n');
          `,
        ],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      const serverClosed = new Promise<void>((resolvePromise) =>
        server.once('close', () => resolvePromise()),
      );
      let printed = '';
      server.stdout.setEncoding('utf8');
      server.stdout.on('data', (chunk: string) => {
        printed += chunk;
      });
      let escapedPid: number | undefined;
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const closedInTime = await Promise.race([
          serverClosed.then(() => true),
          new Promise<boolean>((resolvePromise) => {
            timer = setTimeout(() => resolvePromise(false), FIXTURE_EXIT_DEADLINE_MS);
          }),
        ]);
        clearTimeout(timer);
        const printedEscaped = /escaped:(\d+)/.exec(printed)?.[1];
        if (printedEscaped !== undefined) escapedPid = Number(printedEscaped);
        expect(closedInTime, `the fixture server was still running; it printed: ${printed}`).toBe(
          true,
        );
        expect(printed).toContain('released');
        expect(printed).not.toContain('late:');
      } finally {
        if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
        await serverClosed;
        releaseFifoReader(hold);
        if (escapedPid !== undefined) {
          expect(
            await stillRunningAfterDeadline(escapedPid),
            `escaped pid ${escapedPid} still running`,
          ).toBe(false);
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
    FIXTURE_CASE_TIMEOUT_MS,
  );

  test('disposeAll kills every live terminal', async () => {
    const events: ThreadEvent[] = [];
    const set = makeSet(events);
    const a = set.create(node('setInterval(() => {}, 1000)'));
    const b = set.create(node('setInterval(() => {}, 1000)'));
    expect(set.liveCount()).toBe(2);
    const exits = Promise.all([set.waitForExit(a.terminalId), set.waitForExit(b.terminalId)]);
    await set.disposeAll();
    await exits;
    expect(set.liveCount()).toBe(0);
  });
});

describe('AcpTerminalSet × agent CLI env', () => {
  const printEnv = node(
    'process.stdout.write(JSON.stringify({ path: process.env.PATH, project: process.env.OK_BRAIN_ID, agent: process.env.OK_AGENT_NAME }))',
  );
  const cli = { binDir: '/cli/bin', vars: { OK_BRAIN_ID: 'p1', OK_AGENT_NAME: 'codex' } };
  const run = async (set: AcpTerminalSet, params: Parameters<AcpTerminalSet['create']>[0]) => {
    const { terminalId } = set.create(params);
    await set.waitForExit(terminalId);
    return JSON.parse(set.output(terminalId).output) as {
      path: string;
      project?: string;
      agent?: string;
    };
  };

  test.skipIf(process.platform === 'win32')(
    'puts the CLI folder first on PATH, after the login-shell merge, and sets the pin and identity',
    async () => {
      const set = new AcpTerminalSet({
        defaultCwd: process.cwd(),
        emit: () => {},
        log,
        loginShellPath: '/login/bin',
        cli,
      });
      sets.push(set);
      const out = await run(set, printEnv);
      expect(out.path.split(':')[0]).toBe('/cli/bin');
      expect(out.path.split(':')).toContain('/login/bin');
      expect(out.project).toBe('p1');
      expect(out.agent).toBe('codex');
    },
  );

  test('an explicit terminal env from the agent wins over the CLI defaults', async () => {
    const set = new AcpTerminalSet({ defaultCwd: process.cwd(), emit: () => {}, log, cli });
    sets.push(set);
    const out = await run(set, {
      ...printEnv,
      env: [
        { name: 'OK_BRAIN_ID', value: 'other' },
        { name: 'PATH', value: process.env.PATH ?? '' },
      ],
    });
    expect(out.project).toBe('other');
    expect(out.agent).toBe('codex');
    expect(out.path).toBe(process.env.PATH ?? '');
  });
});
