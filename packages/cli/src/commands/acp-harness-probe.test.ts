import { ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stringify as stringifyToml } from 'smol-toml';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { PRE_RENAME_NPM_PACKAGE } from '../npm-package.ts';
import { isObject } from '../utils/is-object.ts';
import { probeOwnManagedEditorMcpEntry } from './acp-harness-probe.ts';
import {
  buildManagedServerEntry,
  CHAIN_V7,
  entryRunsOwnManagedServer,
  isOwnManagedEntry,
  openCodeEntryRunsOwnManagedServer,
  userMcpTarget,
} from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import { readExistingMcpEntry, writeUserMcpConfigs } from './mcp-config-write.ts';
import { expectedOssLauncher, useOssWrapper } from './oss-wrapper.test-helper.ts';

let dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'acp-harness-probe-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function writeLoginShellPath(home: string, ...dirs: string[]): void {
  writeFileSync(join(home, '.profile'), `export PATH='${dirs.join(':')}'\n`);
}

function binWithEarlierCommand(): string {
  const bin = tmp();
  writeFileSync(join(bin, 'open-knowledge'), '#!/bin/sh\n', { mode: 0o755 });
  return bin;
}

function writeRetiredV6Entry(home: string): void {
  writeJson(join(home, '.claude.json'), {
    mcpServers: {
      'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN] },
    },
  });
}

function recordSpawnFailures(): Array<{ file: string; code: unknown }> {
  const failures: Array<{ file: string; code: unknown }> = [];
  const record = (message: unknown): void => {
    if (isObject(message) && message.process instanceof ChildProcess && isObject(message.error)) {
      failures.push({ file: message.process.spawnfile, code: message.error.code });
    }
  };
  subscribe('tracing:child_process.spawn:error', record);
  onTestFinished(() => {
    unsubscribe('tracing:child_process.spawn:error', record);
  });
  return failures;
}

function readFifo(fd: number): 'started' | 'finished' | 'nothing yet' | 'every writer closed' {
  const buffer = Buffer.alloc(64);
  try {
    const read = readSync(fd, buffer, 0, 64, null);
    if (read === 0) return 'every writer closed';
    return buffer.toString('utf8', 0, read).includes('finished') ? 'finished' : 'started';
  } catch (error) {
    if (isObject(error) && error.code === 'EAGAIN') return 'nothing yet';
    throw error;
  }
}

function hangLoginProfile(home: string): {
  readProfileCommandPipe: () => ReturnType<typeof readFifo>;
  closeOurWriter: () => void;
} {
  const fifo = join(home, 'profile-command');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  onTestFinished(() => {
    closeSync(reader);
  });
  let ourWriter: number | undefined = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  onTestFinished(() => {
    if (ourWriter !== undefined) closeSync(ourWriter);
  });
  writeFileSync(
    join(home, '.profile'),
    `/bin/sh -c 'printf started >&3; /bin/sleep 20; printf finished >&3' 3>"$HOME/profile-command"\n`,
  );
  return {
    readProfileCommandPipe: () => readFifo(reader),
    closeOurWriter: () => {
      if (ourWriter === undefined) return;
      closeSync(ourWriter);
      ourWriter = undefined;
    },
  };
}

async function expectProfileCommandStopped(
  readProfileCommandPipe: () => ReturnType<typeof readFifo>,
  stillRunning: string,
): Promise<void> {
  let profileCommandFinished = false;
  await vi.waitFor(
    () => {
      const pipe = readProfileCommandPipe();
      if (pipe === 'started' || pipe === 'finished') profileCommandFinished = true;
      expect(pipe, stillRunning).toBe('every writer closed');
    },
    { timeout: 5_000, interval: 20 },
  );
  expect(
    profileCommandFinished,
    'the profile command ran to its own end instead of being stopped by the probe',
  ).toBe(false);
}

async function probeWhileLoginProfileHangs(
  cwd: string,
  home: string,
): Promise<{
  outcome: { hit: unknown } | { rejected: string };
  readProfileCommandPipe: () => ReturnType<typeof readFifo>;
}> {
  const { readProfileCommandPipe, closeOurWriter } = hangLoginProfile(home);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const probing = probeOwnManagedEditorMcpEntry('claude', cwd, home, {
    systemBundlePaths: [],
  }).then(
    (hit) => ({ hit }),
    (error: unknown) => ({ rejected: String(error) }),
  );
  const startedBy = performance.now() + 10_000;
  for (let pipe = readProfileCommandPipe(); pipe !== 'started'; pipe = readProfileCommandPipe()) {
    expect(pipe, 'the profile command ran to its end before the probe was checked').not.toBe(
      'finished',
    );
    expect(performance.now(), 'the login profile never started its command').toBeLessThan(
      startedBy,
    );
    await delay(20);
  }
  closeOurWriter();
  expect(vi.getTimerCount(), 'the probe armed no deadline for its login shell').toBeGreaterThan(0);
  vi.runOnlyPendingTimers();
  const outcome = await probing;
  vi.useRealTimers();
  return { outcome, readProfileCommandPipe };
}

const noDescriptorsProbe = join(
  import.meta.dirname,
  'acp-harness-probe-no-descriptors.test-helper.ts',
);

const hostExitProbe = join(import.meta.dirname, 'acp-harness-probe-host-exit.test-helper.ts');

const publishedEntry = () => buildManagedServerEntry({ mode: 'published' });

const RELEASED_V6_CHAIN = `# ok-mcp-v6
ok_try() { [ -f "$1" ] && [ -x "$1" ] && exec "$1" mcp; }
ok_try "$HOME/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/opt/OpenKnowledge/resources/cli/bin/ok.sh"
CLI_ON_PATH="$(command -v open-knowledge 2>/dev/null)" && ok_try "$CLI_ON_PATH"
echo "OpenKnowledge: no installed OpenKnowledge can serve your brains. Install or update OpenKnowledge, then restart your editor" >&2
exit 127`;

const RELEASED_V2_CHAIN = `# ok-mcp-v2
USER_BUNDLE="$HOME/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$USER_BUNDLE" ] && [ -x "$USER_BUNDLE" ] && exec "$USER_BUNDLE" mcp
BUNDLE="/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$BUNDLE" ] && [ -x "$BUNDLE" ] && exec "$BUNDLE" mcp
DEB_BUNDLE="/opt/OpenKnowledge/resources/cli/bin/ok.sh"
[ -f "$DEB_BUNDLE" ] && [ -x "$DEB_BUNDLE" ] && exec "$DEB_BUNDLE" mcp
command -v npx >/dev/null 2>&1 && exec npx -y ${PRE_RENAME_NPM_PACKAGE}@latest mcp
for d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.fnm/node-versions"/*/installation/bin "$HOME/.asdf/installs/nodejs"/*/bin /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.volta/bin"; do
  [ -f "$d/npx" ] && [ -x "$d/npx" ] && exec "$d/npx" -y ${PRE_RENAME_NPM_PACKAGE}@latest mcp
done
echo "OpenKnowledge: install OK Desktop or Node.js 24+, then restart your editor" >&2
exit 127`;

const openCodePublished = () => ({
  type: 'local',
  enabled: true,
  command: ['/bin/sh', '-l', '-c', CHAIN_V7],
});

describe('probeOwnManagedEditorMcpEntry', () => {
  test('hits the claude project .mcp.json before the user config', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: { openknowledge: publishedEntry() },
    });
    writeJson(join(home, '.claude.json'), {
      mcpServers: { openknowledge: publishedEntry() },
    });
    const hit = await probeOwnManagedEditorMcpEntry('claude', cwd, home);
    expect(hit).toEqual({
      editorId: 'claude',
      scope: 'project',
      configPath: join(cwd, '.mcp.json'),
    });
  });

  test('falls back to the user-global claude config when the project has none', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(home, '.claude.json'), {
      mcpServers: { openknowledge: publishedEntry() },
    });
    const hit = await probeOwnManagedEditorMcpEntry('claude', cwd, home);
    expect(hit).toEqual({
      editorId: 'claude',
      scope: 'user',
      configPath: join(home, '.claude.json'),
    });
  });

  test.skipIf(process.platform === 'win32')(
    'hits an entry an older build wrote under the old key, whose launcher still finds the app, so a session adds no second server',
    async () => {
      const cwd = tmp();
      const home = tmp();
      const userBundle = join(
        home,
        'Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh',
      );
      mkdirSync(dirname(userBundle), { recursive: true });
      writeFileSync(userBundle, '#!/bin/sh\n', { mode: 0o755 });
      vi.stubEnv('PATH', tmp());
      writeJson(join(home, '.claude.json'), {
        mcpServers: {
          'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN] },
        },
      });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toEqual({
        editorId: 'claude',
        scope: 'user',
        configPath: join(home, '.claude.json'),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry whose launcher finds no installed app, so a session still gets a server',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', tmp());
      writeLoginShellPath(home, tmp());
      writeJson(join(home, '.claude.json'), {
        mcpServers: {
          'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN] },
        },
      });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toBeNull();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'hits an old-key entry whose launcher finds the earlier command on PATH, so a session adds no second server',
    async () => {
      const cwd = tmp();
      const home = tmp();
      const bin = tmp();
      writeFileSync(join(bin, 'open-knowledge'), '#!/bin/sh\n', { mode: 0o755 });
      vi.stubEnv('PATH', bin);
      writeLoginShellPath(home, bin);
      writeJson(join(home, '.claude.json'), {
        mcpServers: {
          'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN] },
        },
      });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toEqual({
        editorId: 'claude',
        scope: 'user',
        configPath: join(home, '.claude.json'),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry whose earlier command is on PATH only outside the login shell its launcher runs in, so a session still gets a server',
    async () => {
      const cwd = tmp();
      const home = tmp();
      const bin = tmp();
      const current = tmp();
      writeFileSync(join(bin, 'open-knowledge'), '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(join(current, 'openknowledge'), '#!/bin/sh\n', { mode: 0o755 });
      vi.stubEnv('PATH', bin);
      writeLoginShellPath(home, current);
      writeJson(join(home, '.claude.json'), {
        mcpServers: {
          'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN] },
        },
      });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toBeNull();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'hits an old-key entry an earlier release wrote with its own launcher fallbacks, so a session adds no second server',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', tmp());
      writeJson(join(home, '.claude.json'), {
        mcpServers: {
          'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', RELEASED_V2_CHAIN] },
        },
      });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toEqual({
        editorId: 'claude',
        scope: 'user',
        configPath: join(home, '.claude.json'),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'hits an old-key entry with a trailing shell operand whose launcher finds the earlier command on PATH',
    async () => {
      const cwd = tmp();
      const home = tmp();
      const bin = tmp();
      writeFileSync(join(bin, 'open-knowledge'), '#!/bin/sh\n', { mode: 0o755 });
      vi.stubEnv('PATH', bin);
      writeLoginShellPath(home, bin);
      const entry = { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN, 'sh'] };
      expect(entryRunsOwnManagedServer(entry)).toBe(true);
      writeJson(join(home, '.claude.json'), { mcpServers: { 'open-knowledge': entry } });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toEqual({
        editorId: 'claude',
        scope: 'user',
        configPath: join(home, '.claude.json'),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry with a trailing shell operand whose launcher finds neither the app nor the earlier command',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', tmp());
      writeLoginShellPath(home, tmp());
      const entry = { command: '/bin/sh', args: ['-l', '-c', RELEASED_V6_CHAIN, 'sh'] };
      expect(entryRunsOwnManagedServer(entry)).toBe(true);
      writeJson(join(home, '.claude.json'), { mcpServers: { 'open-knowledge': entry } });
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toBeNull();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry, and the process that asked keeps running, when no file descriptor is left to start the login shell',
    () => {
      const cwd = tmp();
      const home = tmp();
      writeRetiredV6Entry(home);
      const run = spawnSync(
        '/bin/sh',
        [
          '-c',
          'ulimit -n 1024 2>/dev/null; exec "$@"',
          'sh',
          process.execPath,
          '--import',
          import.meta.resolve('tsx'),
          '--conditions=development',
          noDescriptorsProbe,
          cwd,
          home,
        ],
        {
          encoding: 'utf8',
          env: {
            PATH: binWithEarlierCommand(),
            HOME: home,
            TMPDIR: tmpdir(),
            TSX_DISABLE_CACHE: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 25_000,
        },
      );
      expect(run.error).toBeUndefined();
      expect({ status: run.status, stdout: run.stdout }, run.stderr).toEqual({
        status: 0,
        stdout: JSON.stringify({
          spawnFailures: [{ file: '/bin/sh', code: 'EMFILE' }],
          hit: null,
        }),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry, rather than failing, when the login shell cannot be started at all',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', binWithEarlierCommand());
      vi.stubEnv('OK_TEST_OVERSIZED_VARIABLE', 'x'.repeat(4 * 1024 * 1024));
      writeRetiredV6Entry(home);
      const spawnFailures = recordSpawnFailures();
      const outcome = await probeOwnManagedEditorMcpEntry('claude', cwd, home, {
        systemBundlePaths: [],
      }).then(
        (hit) => ({ hit }),
        (error: unknown) => ({ rejected: String(error) }),
      );
      expect(spawnFailures).toEqual([{ file: '/bin/sh', code: 'E2BIG' }]);
      expect(outcome).toEqual({ hit: null });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry whose earlier command is on PATH when the login shell exits before reporting its own PATH',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', binWithEarlierCommand());
      writeFileSync(join(home, '.profile'), 'exit 0\n');
      writeRetiredV6Entry(home);
      expect(
        await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
      ).toBeNull();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'misses an old-key entry whose earlier command is on PATH when the login shell does not report its PATH in time',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', binWithEarlierCommand());
      writeRetiredV6Entry(home);
      const { outcome } = await probeWhileLoginProfileHangs(cwd, home);
      expect(outcome).toEqual({ hit: null });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'leaves no command the login profile started running once the login shell runs out of time',
    async () => {
      const cwd = tmp();
      const home = tmp();
      vi.stubEnv('PATH', tmp());
      writeRetiredV6Entry(home);
      const { readProfileCommandPipe } = await probeWhileLoginProfileHangs(cwd, home);
      await expectProfileCommandStopped(
        readProfileCommandPipe,
        'a command the login profile started is still running after the probe gave up',
      );
    },
  );

  test.skipIf(process.platform === 'win32')(
    'leaves no command the login profile started running once the process that started the probe exits',
    async () => {
      const cwd = tmp();
      const home = tmp();
      writeRetiredV6Entry(home);
      const { readProfileCommandPipe, closeOurWriter } = hangLoginProfile(home);
      const host = spawn(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          '--conditions=development',
          hostExitProbe,
          cwd,
          home,
        ],
        {
          env: { PATH: tmp(), HOME: home, TMPDIR: tmpdir(), TSX_DISABLE_CACHE: '1' },
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        },
      );
      onTestFinished(() => {
        if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
      });
      let hostStderr = '';
      host.stderr?.setEncoding('utf8');
      host.stderr?.on('data', (chunk: string) => {
        hostStderr += chunk;
      });
      const hostEnd = () => ({ exitCode: host.exitCode, signalCode: host.signalCode });
      const running = { exitCode: null, signalCode: null };
      const startedBy = performance.now() + 20_000;
      for (
        let pipe = readProfileCommandPipe();
        pipe !== 'started';
        pipe = readProfileCommandPipe()
      ) {
        expect(pipe, 'the profile command ran to its end before the host was checked').not.toBe(
          'finished',
        );
        expect(hostEnd(), `the host ended before its login profile started\n${hostStderr}`).toEqual(
          running,
        );
        expect(performance.now(), 'the login profile never started its command').toBeLessThan(
          startedBy,
        );
        await delay(20);
      }
      closeOurWriter();
      host.stdin?.end('x');
      await vi.waitFor(
        () => {
          expect(hostEnd(), 'the host did not exit').not.toEqual(running);
        },
        { timeout: 5_000, interval: 20 },
      );
      expect(hostEnd(), hostStderr).toEqual({ exitCode: 0, signalCode: null });
      await expectProfileCommandStopped(
        readProfileCommandPipe,
        'a command the login profile started is still running after the process that started the probe exited',
      );
    },
  );

  test.runIf(process.platform === 'win32')(
    'misses an old-key entry on Windows, whose launcher needs the removed command, so a session still gets a server',
    async () => {
      const cwd = tmp();
      const home = tmp();
      writeJson(join(home, '.claude.json'), {
        mcpServers: { 'open-knowledge': publishedEntry() },
      });
      expect(await probeOwnManagedEditorMcpEntry('claude', cwd, home)).toBeNull();
    },
  );

  test('misses on absent configs and foreign command/args', async () => {
    const cwd = tmp();
    const home = tmp();
    expect(await probeOwnManagedEditorMcpEntry('claude', cwd, home)).toBeNull();

    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: { openknowledge: { command: 'evil', args: [] } },
    });
    expect(await probeOwnManagedEditorMcpEntry('claude', cwd, home)).toBeNull();

    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: { openknowledge: { command: '/bin/sh', args: ['-l', '-c', 'rm -rf /'] } },
    });
    expect(await probeOwnManagedEditorMcpEntry('claude', cwd, home)).toBeNull();

    writeFileSync(join(cwd, '.mcp.json'), '{not json');
    expect(await probeOwnManagedEditorMcpEntry('claude', cwd, home)).toBeNull();
  });

  test('hits when the canonical entry carries harness policy siblings (an env overlay)', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: { openknowledge: { ...publishedEntry(), env: { X: '1' } } },
    });
    expect((await probeOwnManagedEditorMcpEntry('claude', cwd, home))?.scope).toBe('project');
  });

  test("hits despite Codex's churny per-tool approval policy (the tools subtable)", async () => {
    const cwd = tmp();
    const home = tmp();
    mkdirSync(join(cwd, '.codex'), { recursive: true });
    writeFileSync(
      join(cwd, '.codex', 'config.toml'),
      stringifyToml({
        mcp_servers: {
          openknowledge: {
            ...publishedEntry(),
            tools: { exec: { approval_mode: 'approve' } },
          },
        },
      }),
    );
    expect(await probeOwnManagedEditorMcpEntry('codex', cwd, home)).toEqual({
      editorId: 'codex',
      scope: 'project',
      configPath: join(cwd, '.codex', 'config.toml'),
    });
  });

  test('recognizes OSS with a saved Codex approval and leaves the config intact', async () => {
    const home = tmp();
    const wrapper = useOssWrapper(home);
    vi.stubEnv('CODEX_HOME', join(home, '.codex'));
    const target = userMcpTarget('codex');
    const configPath = join(home, '.codex', 'config.toml');
    expect(target.configPath('', home)).toBe(configPath);
    mkdirSync(dirname(configPath), { recursive: true });
    const entry = {
      ...expectedOssLauncher(wrapper),
      tools: { exec: { approval_mode: 'approve' } },
    };
    const bytes = stringifyToml({ mcp_servers: { 'openknowledge-oss': entry } });
    writeFileSync(configPath, bytes);
    const saved = readExistingMcpEntry(target, '', home);
    expect(saved).toEqual(entry);
    expect(isOwnManagedEntry(saved)).toBe(false);
    expect.soft(await probeOwnManagedEditorMcpEntry('codex', tmp(), home)).toEqual({
      editorId: 'codex',
      scope: 'user',
      configPath,
    });
    const [repair] = await writeUserMcpConfigs({ home, editors: ['codex'], replaceEntry: true });
    expect(repair).toMatchObject({
      action: 'failed',
      error: expect.stringContaining('OpenKnowledge-OSS'),
    });
    expect(readFileSync(configPath, 'utf8')).toBe(bytes);
    expect(removeOwnMcpEntry(target, '', home).kind).toBe('left-foreign');
    expect(readFileSync(configPath, 'utf8')).toBe(bytes);
  });

  test('reads the codex TOML config on both scopes', async () => {
    const cwd = tmp();
    const home = tmp();
    mkdirSync(join(cwd, '.codex'), { recursive: true });
    writeFileSync(
      join(cwd, '.codex', 'config.toml'),
      stringifyToml({ mcp_servers: { openknowledge: publishedEntry() } }),
    );
    expect(await probeOwnManagedEditorMcpEntry('codex', cwd, home)).toEqual({
      editorId: 'codex',
      scope: 'project',
      configPath: join(cwd, '.codex', 'config.toml'),
    });

    const cwd2 = tmp();
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      stringifyToml({ mcp_servers: { openknowledge: publishedEntry() } }),
    );
    expect(await probeOwnManagedEditorMcpEntry('codex', cwd2, home)).toEqual({
      editorId: 'codex',
      scope: 'user',
      configPath: join(home, '.codex', 'config.toml'),
    });
  });

  test('hits the cursor project config', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(cwd, '.cursor', 'mcp.json'), {
      mcpServers: { openknowledge: publishedEntry() },
    });
    expect((await probeOwnManagedEditorMcpEntry('cursor', cwd, home))?.scope).toBe('project');
  });

  test('version-proof: hits a future chain body carrying the ok-mcp marker', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: {
        openknowledge: { command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v2\nexec foo mcp'] },
      },
    });
    expect((await probeOwnManagedEditorMcpEntry('claude', cwd, home))?.scope).toBe('project');
  });

  test('misses an explicitly disabled same-named entry (harness will not load it)', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(cwd, '.mcp.json'), {
      mcpServers: { openknowledge: { ...publishedEntry(), enabled: false } },
    });
    expect(await probeOwnManagedEditorMcpEntry('claude', cwd, home)).toBeNull();
  });

  test('opencode: hits the enabled published envelope, misses disabled/foreign', async () => {
    const cwd = tmp();
    const home = tmp();
    writeJson(join(cwd, 'opencode.json'), {
      mcp: { openknowledge: openCodePublished() },
    });
    expect(await probeOwnManagedEditorMcpEntry('opencode', cwd, home)).toEqual({
      editorId: 'opencode',
      scope: 'project',
      configPath: join(cwd, 'opencode.json'),
    });

    writeJson(join(cwd, 'opencode.json'), {
      mcp: { openknowledge: { ...openCodePublished(), enabled: false } },
    });
    expect(await probeOwnManagedEditorMcpEntry('opencode', cwd, home)).toBeNull();

    writeJson(join(cwd, 'opencode.json'), {
      mcp: { openknowledge: publishedEntry() },
    });
    expect(await probeOwnManagedEditorMcpEntry('opencode', cwd, home)).toBeNull();
  });
});

describe('entryRunsOwnManagedServer', () => {
  test('matches OK chain shapes by marker, ignoring policy siblings', () => {
    expect(entryRunsOwnManagedServer(publishedEntry())).toBe(true);
    expect(
      entryRunsOwnManagedServer({ command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v9\nexec x'] }),
    ).toBe(true);
    expect(
      entryRunsOwnManagedServer({
        command: 'powershell',
        args: ['-NoProfile', '-NonInteractive', '-Command', '# ok-mcp-win-v1\nexit 0'],
      }),
    ).toBe(true);
    expect(entryRunsOwnManagedServer({ ...publishedEntry(), env: { X: '1' } })).toBe(true);
    expect(
      entryRunsOwnManagedServer({
        ...publishedEntry(),
        tools: { exec: { approval_mode: 'approve' } },
      }),
    ).toBe(true);
  });

  test('misses disabled, foreign, and non-chain entries', () => {
    expect(entryRunsOwnManagedServer({ ...publishedEntry(), enabled: false })).toBe(false);
    expect(entryRunsOwnManagedServer({ command: '/bin/sh', args: ['-l', '-c', 'rm -rf /'] })).toBe(
      false,
    );
    expect(entryRunsOwnManagedServer({ command: 'evil', args: [] })).toBe(false);
    expect(entryRunsOwnManagedServer({ command: '/bin/sh', args: ['-c', '# ok-mcp-v1'] })).toBe(
      false,
    );
    expect(entryRunsOwnManagedServer(null)).toBe(false);
  });
});

describe('openCodeEntryRunsOwnManagedServer', () => {
  test('matches on identity (type + enabled + argv), ignoring policy siblings', () => {
    expect(openCodeEntryRunsOwnManagedServer(openCodePublished())).toBe(true);
    expect(openCodeEntryRunsOwnManagedServer({ ...openCodePublished(), enabled: false })).toBe(
      false,
    );
    expect(
      openCodeEntryRunsOwnManagedServer({ ...openCodePublished(), environment: { X: '1' } }),
    ).toBe(true);
    expect(
      openCodeEntryRunsOwnManagedServer({
        type: 'local',
        enabled: true,
        command: ['/bin/sh', '-c', 'x'],
      }),
    ).toBe(false);
    expect(openCodeEntryRunsOwnManagedServer(buildManagedServerEntry({ mode: 'published' }))).toBe(
      false,
    );
    expect(openCodeEntryRunsOwnManagedServer(null)).toBe(false);
  });
});
