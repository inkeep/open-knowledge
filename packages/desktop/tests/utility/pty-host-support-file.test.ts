import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runningAsRoot } from '../../../../test-support/capabilities.test-helper.ts';
import {
  type PtyHostOutgoingMessage,
  type PtyProcessLike,
  setupPtyHost,
} from '../../src/utility/pty-host.ts';

const SUPPORT_RELATIVE_PATH = '.openknowledge/local/terminal/claude-settings-mcp.json';
const REGISTRY_CONTENTS = '{"enabledMcpjsonServers":["open-knowledge"]}';

function makeInertPty(): PtyProcessLike {
  return {
    pid: 4242,
    onData() {},
    onExit() {},
    write() {},
    resize() {},
    kill() {},
    pause() {},
    resume() {},
  };
}

interface WriterHarness {
  spawnArgs: string[] | string | undefined;
  posted: PtyHostOutgoingMessage[];
  warnings: Record<string, unknown>[];
}

function materialize(cwd: string, relativePath = SUPPORT_RELATIVE_PATH): WriterHarness {
  let handler: ((event: { data: unknown }) => void) | null = null;
  const posted: PtyHostOutgoingMessage[] = [];
  const warnings: Record<string, unknown>[] = [];
  const spawnCalls: Array<string[] | string> = [];
  setupPtyHost({
    parentPort: {
      on(_event, h) {
        handler = h;
      },
      postMessage(value) {
        posted.push(value);
      },
    },
    spawn: (_file, args) => {
      spawnCalls.push(args);
      return makeInertPty();
    },
    env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    platform: 'win32',
    shellExists: () => false,
    pathProbe: () => null,
    listDirectory: () => [],
    logger: { warn: (o) => warnings.push(o), info: () => {} },
  });
  handler?.({
    data: {
      type: 'create',
      ptyId: 'p1',
      cwd,
      cols: 80,
      rows: 24,
      launchCommand: {
        executable: 'claude',
        args: ['--settings', relativePath],
        supportFile: { kind: 'claude-settings', relativePath, contents: REGISTRY_CONTENTS },
      },
    },
  });
  return { spawnArgs: spawnCalls[0], posted, warnings };
}

let root: string;
let brain: string;
let outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-support-file-')));
  brain = join(root, 'project');
  outside = join(root, 'outside');
  mkdirSync(brain, { recursive: true });
  mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function expectBareClaudeLaunch(h: WriterHarness): void {
  expect(h.posted.filter((m) => m.type === 'spawn-error')).toHaveLength(0);
  expect(h.spawnArgs).toBe(
    '/K C:\\Windows\\System32\\cmd.exe /d /v:on /c "set "NoDefaultCurrentDirectoryInExePath=openknowledge" & claude"',
  );
  expect(h.warnings.some((w) => w.event === 'pty-host-support-file-materialize-failed')).toBe(true);
}

function expectContainmentRefusal(h: WriterHarness): void {
  expectBareClaudeLaunch(h);
  expect(h.warnings).toContainEqual(
    expect.objectContaining({
      event: 'pty-host-support-file-materialize-failed',
      code: 'ERR_TERMINAL_SUPPORT_FILE_ESCAPE',
    }),
  );
  expect(h.posted).toContainEqual({
    type: 'shell-notice',
    ptyId: 'p1',
    notice: 'support-file-degraded',
    reason: 'containment-refused',
  });
}

function expectWriteFailure(h: WriterHarness): void {
  expectBareClaudeLaunch(h);
  expect(h.posted).toContainEqual({
    type: 'shell-notice',
    ptyId: 'p1',
    notice: 'support-file-degraded',
    reason: 'write-failed',
  });
}

describe('production support-file writer', () => {
  test('creates the settings file when nothing exists yet', () => {
    const h = materialize(brain);

    const target = join(brain, '.openknowledge', 'local', 'terminal', 'claude-settings-mcp.json');
    expect(readFileSync(target, 'utf8')).toBe(REGISTRY_CONTENTS);
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(h.spawnArgs).toBe(
      `/K C:\\Windows\\System32\\cmd.exe /d /v:on /c "set "NoDefaultCurrentDirectoryInExePath=openknowledge" & claude --settings ${SUPPORT_RELATIVE_PATH}"`,
    );
    expect(h.warnings.some((w) => w.event === 'pty-host-support-file-materialize-failed')).toBe(
      false,
    );
  });

  test('overwrites an existing regular settings file in place', () => {
    const dir = join(brain, '.openknowledge', 'local', 'terminal');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'claude-settings-mcp.json'), '{"stale":true}');

    const h = materialize(brain);

    expect(readFileSync(join(dir, 'claude-settings-mcp.json'), 'utf8')).toBe(REGISTRY_CONTENTS);
    expect(h.spawnArgs).toBe(
      `/K C:\\Windows\\System32\\cmd.exe /d /v:on /c "set "NoDefaultCurrentDirectoryInExePath=openknowledge" & claude --settings ${SUPPORT_RELATIVE_PATH}"`,
    );
  });

  test('refuses when the terminal settings directory is a symlink out of the brain', () => {
    const attackerDir = join(outside, 'attacker-dir');
    mkdirSync(attackerDir, { recursive: true });
    mkdirSync(join(brain, '.openknowledge', 'local'), { recursive: true });
    symlinkSync(attackerDir, join(brain, '.openknowledge', 'local', 'terminal'), 'dir');

    const h = materialize(brain);

    expect(existsSync(join(attackerDir, 'claude-settings-mcp.json'))).toBe(false);
    expectContainmentRefusal(h);
  });

  test('refuses when an ancestor segment is a symlink out of the brain', () => {
    const attackerDir = join(outside, 'attacker-ok');
    mkdirSync(attackerDir, { recursive: true });
    symlinkSync(attackerDir, join(brain, '.openknowledge'), 'dir');

    const h = materialize(brain);

    expect(existsSync(join(attackerDir, 'local'))).toBe(false);
    expectContainmentRefusal(h);
  });

  test('refuses to follow a leaf symlink onto an external file', () => {
    const victim = join(outside, 'victim.json');
    writeFileSync(victim, '{"user":"important"}');
    const dir = join(brain, '.openknowledge', 'local', 'terminal');
    mkdirSync(dir, { recursive: true });
    symlinkSync(victim, join(dir, 'claude-settings-mcp.json'));

    const h = materialize(brain);

    expect(readFileSync(victim, 'utf8')).toBe('{"user":"important"}');
    expectContainmentRefusal(h);
  });

  test('refuses a dangling leaf symlink rather than creating its target', () => {
    const victim = join(outside, 'not-yet-there.json');
    const dir = join(brain, '.openknowledge', 'local', 'terminal');
    mkdirSync(dir, { recursive: true });
    symlinkSync(victim, join(dir, 'claude-settings-mcp.json'));

    const h = materialize(brain);

    expect(existsSync(victim)).toBe(false);
    expectContainmentRefusal(h);
  });

  test('refuses a leaf symlink that stays inside the brain', () => {
    const inside = join(brain, 'decoy.json');
    writeFileSync(inside, '{"inside":true}');
    const dir = join(brain, '.openknowledge', 'local', 'terminal');
    mkdirSync(dir, { recursive: true });
    symlinkSync(inside, join(dir, 'claude-settings-mcp.json'));

    const h = materialize(brain);

    expect(readFileSync(inside, 'utf8')).toBe('{"inside":true}');
    expectContainmentRefusal(h);
  });

  test('classifies a dangling directory symlink as a containment refusal', () => {
    mkdirSync(join(brain, '.openknowledge', 'local'), { recursive: true });
    symlinkSync(
      join(outside, 'missing'),
      join(brain, '.openknowledge', 'local', 'terminal'),
      'dir',
    );

    expectContainmentRefusal(materialize(brain));
  });

  test('classifies a directory symlink cycle as a containment refusal', () => {
    mkdirSync(join(brain, '.openknowledge', 'local'), { recursive: true });
    const terminal = join(brain, '.openknowledge', 'local', 'terminal');
    symlinkSync(terminal, terminal, 'dir');

    expectContainmentRefusal(materialize(brain));
  });

  test.skipIf(process.platform === 'win32')(
    'keeps a permission failure distinct from a containment refusal',
    (ctx) => {
      ctx.skip(runningAsRoot, 'root bypasses the chmod refusal this test induces');
      const locked = join(outside, 'locked');
      const target = join(locked, 'target');
      mkdirSync(target, { recursive: true });
      symlinkSync(target, join(brain, '.openknowledge'), 'dir');
      chmodSync(locked, 0o000);
      try {
        expectWriteFailure(materialize(brain));
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  test('refuses when the brain cwd itself does not resolve', () => {
    const h = materialize(join(root, 'no-such-project'));

    expectBareClaudeLaunch(h);
  });
});
