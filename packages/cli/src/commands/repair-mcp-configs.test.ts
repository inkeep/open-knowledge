import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildManagedServerEntry,
  canonicalEntryFor,
  EDITOR_TARGETS,
  resolveClaudeCodeConfigPath,
  resolveOpenCodeConfigPath,
} from './editors.ts';
import { writeEditorMcpConfig } from './mcp-config-write.ts';
import { type RepairLogEvent, repairMcpConfigs } from './repair-mcp-configs.ts';

vi.mock('./mcp-config-write.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-config-write.ts')>();
  return { ...actual, writeEditorMcpConfig: vi.fn(actual.writeEditorMcpConfig) };
});

let CHAIN_ENTRY: ReturnType<typeof buildManagedServerEntry>;
let WIN_CHAIN_ENTRY: ReturnType<typeof buildManagedServerEntry>;
const CMD_WORKAROUND = {
  command: 'cmd',
  args: ['/c', 'C:\\Users\\me\\AppData\\Roaming\\npm\\ok.cmd', 'mcp'],
};
const LEGACY_BARE = { command: 'npx', args: ['@inkeep/open-knowledge', 'mcp'] };
const LEGACY_NPX_AT_LATEST = {
  command: 'npx',
  args: ['-y', '@inkeep/open-knowledge@latest', 'mcp'],
};
const BUNDLE_ABSOLUTE = {
  command: '/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh',
  args: ['mcp'],
};
const SYMLINK = { command: '/usr/local/bin/ok', args: ['mcp'] };

function shippedV2UnixChain(head: string, app: string, distTag: string): string {
  return `${head}
USER_BUNDLE="$HOME/Applications/${app}.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$USER_BUNDLE" ] && [ -x "$USER_BUNDLE" ] && exec "$USER_BUNDLE" mcp
BUNDLE="/Applications/${app}.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$BUNDLE" ] && [ -x "$BUNDLE" ] && exec "$BUNDLE" mcp
DEB_BUNDLE="/opt/${app}/resources/cli/bin/ok.sh"
[ -f "$DEB_BUNDLE" ] && [ -x "$DEB_BUNDLE" ] && exec "$DEB_BUNDLE" mcp
command -v npx >/dev/null 2>&1 && exec npx -y @inkeep/open-knowledge@${distTag} mcp
for d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.fnm/node-versions"/*/installation/bin "$HOME/.asdf/installs/nodejs"/*/bin /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.volta/bin"; do
  [ -f "$d/npx" ] && [ -x "$d/npx" ] && exec "$d/npx" -y @inkeep/open-knowledge@${distTag} mcp
done
echo "OpenKnowledge: install OK Desktop or Node.js 24+, then restart your editor" >&2
exit 127`;
}

const SHIPPED_STABLE_V2_ENTRY = {
  command: '/bin/sh',
  args: ['-l', '-c', shippedV2UnixChain('# ok-mcp-v2', 'OpenKnowledge', 'latest')],
};
const BETA_0_80_0_BETA_3_ENTRY = {
  command: '/bin/sh',
  args: [
    '-l',
    '-c',
    shippedV2UnixChain('# ok-mcp-beta-v2\nexport OK_CHANNEL=beta', 'OpenKnowledge Beta', 'beta'),
  ],
};

describe('repairMcpConfigs', () => {
  let testDir: string;
  let fakeHome: string;
  let brainDir: string;
  const originalPlatform = process.platform;
  let logEvents: RepairLogEvent[];

  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    testDir = resolve(
      tmpdir(),
      `repair-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    fakeHome = join(testDir, 'home');
    brainDir = join(testDir, 'project');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    CHAIN_ENTRY = buildManagedServerEntry({ mode: 'published' });
    WIN_CHAIN_ENTRY = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });
    logEvents = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    rmSync(testDir, { recursive: true, force: true });
  });

  function writeClaude(entry: Record<string, unknown>): string {
    const path = resolveClaudeCodeConfigPath({ home: fakeHome });
    writeFileSync(path, JSON.stringify({ mcpServers: { openknowledge: entry } }, null, 2));
    return path;
  }

  function writeProjectClaude(entry: Record<string, unknown>): string {
    const path = join(brainDir, '.mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { openknowledge: entry } }, null, 2));
    return path;
  }

  it('keeps the npm-backed OpenCode registration until the editor has an installed CLI', ({
    onTestFinished,
  }) => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', join(fakeHome, '.config'));
    const configPath = resolveOpenCodeConfigPath({ home: fakeHome });
    const environment = { NOTEBOOK: 'sample' };
    const entry = {
      type: 'local',
      enabled: true,
      command: [SHIPPED_STABLE_V2_ENTRY.command, ...SHIPPED_STABLE_V2_ENTRY.args],
      environment,
    };
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ mcp: { 'open-knowledge': entry } }));

    const cacheModules = join(fakeHome, '.npm', '_npx', '0123456789abcdef', 'node_modules');
    const transientBin = join(cacheModules, '.bin');
    const installedBin = join(fakeHome, '.local', 'bin');
    mkdirSync(transientBin, { recursive: true });
    mkdirSync(installedBin, { recursive: true });
    const executable = { mode: 0o755 };
    writeFileSync(join(transientBin, 'openknowledge'), '#!/bin/sh\nexit 1\n', executable);
    writeFileSync(join(installedBin, 'npx'), '#!/bin/sh\nexit 1\n', executable);
    vi.stubEnv('PATH', [transientBin, installedBin].join(delimiter));
    const previousArgv = process.argv;
    process.argv = [process.execPath, join(transientBin, 'openknowledge'), 'start'];
    onTestFinished(() => {
      process.argv = previousArgv;
    });

    const context = {
      brainDir,
      home: fakeHome,
      systemBundlePaths: [],
      loginShell: editorLoginShell(installedBin),
    };
    const deferred = repairMcpConfigs(context);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).mcp).toEqual({ 'open-knowledge': entry });
    expect(deferred.outcomes).toContainEqual(
      expect.objectContaining({ scope: 'user', editorId: 'opencode', outcome: 'deferred' }),
    );

    writeFileSync(join(installedBin, 'openknowledge'), '#!/bin/sh\nexit 1\n', executable);
    repairMcpConfigs(context);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).mcp).toEqual({
      openknowledge: {
        ...canonicalEntryFor(EDITOR_TARGETS.opencode, ''),
        environment,
      },
    });
  });

  function editorLoginShell(...profileDirs: string[]): string {
    const shell = join(testDir, `login-shell-${Math.random().toString(36).slice(2)}`);
    const profile = profileDirs.map((dir) => `PATH="${dir}:$PATH"\n`).join('');
    writeFileSync(shell, `#!/bin/sh\n${profile}exec /bin/sh -c "$3"\n`, { mode: 0o755 });
    return shell;
  }

  function noCliContext() {
    return { brainDir, home: fakeHome, systemBundlePaths: [], loginShell: editorLoginShell() };
  }

  function seedReleasedClaudeRegistration() {
    const entry = { ...SHIPPED_STABLE_V2_ENTRY, cwd: '/srv/notes' };
    const path = resolveClaudeCodeConfigPath({ home: fakeHome });
    writeFileSync(path, JSON.stringify({ mcpServers: { 'open-knowledge': entry } }));
    return { entry, path };
  }

  it("keeps the released registration when npm exposes only the project's CLI", () => {
    const { entry, path } = seedReleasedClaudeRegistration();
    const projectBin = join(brainDir, 'node_modules', '.bin');
    const userBin = join(fakeHome, 'bin');
    mkdirSync(projectBin, { recursive: true });
    mkdirSync(userBin, { recursive: true });
    writeFileSync(join(projectBin, 'openknowledge'), '', { mode: 0o755 });
    writeFileSync(join(userBin, 'npx'), '', { mode: 0o755 });
    vi.stubEnv('PATH', [projectBin, userBin].join(delimiter));

    const result = repairMcpConfigs(noCliContext());

    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers).toEqual({ 'open-knowledge': entry });
    expect(result.repairedCount).toBe(0);
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({ scope: 'user', editorId: 'claude', outcome: 'deferred' }),
    );
  });

  it("keeps the released registration when only the terminal's PATH reaches the CLI", () => {
    const { entry, path } = seedReleasedClaudeRegistration();
    const terminalBin = join(fakeHome, '.nvm', 'versions', 'node', 'v24.0.0', 'bin');
    mkdirSync(terminalBin, { recursive: true });
    writeFileSync(join(terminalBin, 'openknowledge'), '', { mode: 0o755 });
    writeFileSync(join(terminalBin, 'npx'), '', { mode: 0o755 });
    vi.stubEnv('PATH', terminalBin);

    const result = repairMcpConfigs(noCliContext());

    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers).toEqual({ 'open-knowledge': entry });
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({ scope: 'user', editorId: 'claude', outcome: 'deferred' }),
    );
  });

  it('keeps the released Codex registration in TOML until the editor has an installed CLI', () => {
    const path = EDITOR_TARGETS.codex.configPath('', fakeHome);
    const args = SHIPPED_STABLE_V2_ENTRY.args.map((arg) => JSON.stringify(arg)).join(', ');
    const toml = `[mcp_servers.open-knowledge]\ncommand = "/bin/sh"\nargs = [${args}]\n`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, toml);
    vi.stubEnv('PATH', '');

    const result = repairMcpConfigs(noCliContext());

    expect(readFileSync(path, 'utf8')).toBe(toml);
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({ scope: 'user', editorId: 'codex', outcome: 'deferred' }),
    );
  });

  it("keeps the released registration when the editor's shell cannot be started", () => {
    const { entry, path } = seedReleasedClaudeRegistration();
    const context = {
      brainDir,
      home: fakeHome,
      systemBundlePaths: [],
      loginShell: join(testDir, 'no-such-shell'),
    };

    const result = repairMcpConfigs(context);

    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers).toEqual({ 'open-knowledge': entry });
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({ scope: 'user', editorId: 'claude', outcome: 'deferred' }),
    );
  });

  it.each([
    ['user', 'project'],
    ['project', 'user'],
  ])('keeps the %s released registration and the %s registration under one key', (released) => {
    const userPath = resolveClaudeCodeConfigPath({ home: fakeHome });
    const projectPath = join(brainDir, '.mcp.json');
    const userEntry = released === 'user' ? SHIPPED_STABLE_V2_ENTRY : LEGACY_BARE;
    const projectEntry = released === 'user' ? LEGACY_BARE : SHIPPED_STABLE_V2_ENTRY;
    writeFileSync(userPath, JSON.stringify({ mcpServers: { 'open-knowledge': userEntry } }));
    writeFileSync(projectPath, JSON.stringify({ mcpServers: { 'open-knowledge': projectEntry } }));
    vi.stubEnv('PATH', '');

    repairMcpConfigs(noCliContext());

    expect(JSON.parse(readFileSync(userPath, 'utf8')).mcpServers).toEqual({
      'open-knowledge': userEntry,
    });
    expect(JSON.parse(readFileSync(projectPath, 'utf8')).mcpServers).toEqual({
      'open-knowledge': projectEntry,
    });
  });

  it('upgrades an edited launcher that only shares the released revision marker', () => {
    const { path } = seedReleasedClaudeRegistration();
    const entry = { command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v2\nexit 1'] };
    writeFileSync(path, JSON.stringify({ mcpServers: { 'open-knowledge': entry } }));
    vi.stubEnv('PATH', '');

    repairMcpConfigs({ brainDir, home: fakeHome, systemBundlePaths: [] });

    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers).toEqual({
      openknowledge: CHAIN_ENTRY,
    });
  });

  it('migrates the released registration when the app provides the launcher', () => {
    const { entry, path } = seedReleasedClaudeRegistration();
    const appLauncher = join(
      fakeHome,
      'Applications',
      'OpenKnowledge.app',
      'Contents',
      'Resources',
      'cli',
      'bin',
      'ok.sh',
    );
    mkdirSync(dirname(appLauncher), { recursive: true });
    writeFileSync(appLauncher, '', { mode: 0o755 });
    const userBin = join(fakeHome, 'bin');
    mkdirSync(userBin, { recursive: true });
    writeFileSync(join(userBin, 'npx'), '', { mode: 0o755 });
    vi.stubEnv('PATH', userBin);
    const context = { brainDir, home: fakeHome, systemBundlePaths: [] };

    repairMcpConfigs(context);

    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers).toEqual({
      openknowledge: { ...CHAIN_ENTRY, cwd: entry.cwd },
    });
  });

  it('rewrites legacy bare-npx, npx-@latest, bundle-direct, and symlink entries to the chain', () => {
    for (const entry of [LEGACY_BARE, LEGACY_NPX_AT_LATEST, BUNDLE_ABSOLUTE, SYMLINK]) {
      const configPath = writeClaude(entry);
      logEvents = [];

      const result = repairMcpConfigs({
        brainDir,
        home: fakeHome,
        logger: (event) => logEvents.push(event),
      });

      expect(result.repairedCount).toBe(1);
      expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('repaired');
      const written = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(written.mcpServers['openknowledge']).toEqual(CHAIN_ENTRY);
      expect(logEvents).toContainEqual({
        event: 'mcp-config-migrate',
        severity: 'info',
        scope: 'user',
        surface: 'cli-repair',
        editorId: 'claude',
        configPath,
        priorCommand: typeof entry.command === 'string' ? entry.command : null,
        priorArgs: Array.isArray(entry.args) ? entry.args : null,
      });
    }
  });

  it('idempotent once the entry is the chain (no mtime change on re-run)', async () => {
    const configPath = writeClaude(CHAIN_ENTRY);
    const after1 = statSync(configPath).mtimeMs;

    const first = repairMcpConfigs({ brainDir, home: fakeHome });
    await new Promise<void>((r) => setTimeout(r, 5));
    const second = repairMcpConfigs({ brainDir, home: fakeHome });
    const after2 = statSync(configPath).mtimeMs;

    expect(first.repairedCount).toBe(0);
    expect(second.repairedCount).toBe(0);
    expect(second.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('canonical');
    expect(after2).toBe(after1);
  });

  it('leaves the Windows canonical untouched on a non-Windows host (cross-platform no-clobber)', () => {
    const configPath = writeClaude(WIN_CHAIN_ENTRY);
    const before = readFileSync(configPath, 'utf-8');

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.repairedCount).toBe(0);
    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('canonical');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('leaves a recognized future launcher byte-unchanged', () => {
    const configPath = writeClaude({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      cwd: '/srv/notes',
    });
    const before = readFileSync(configPath, 'utf-8');

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.repairedCount).toBe(0);
    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('canonical');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('prunes a leftover OK debug env from a future launcher without touching its body', () => {
    const events: RepairLogEvent[] = [];
    const configPath = writeClaude({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      cwd: '/srv/notes',
      env: { MCP_DEBUG: '1' },
    });

    const result = repairMcpConfigs({
      brainDir,
      home: fakeHome,
      logger: (e) => events.push(e),
    });

    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('repaired');
    const after = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(after.mcpServers['openknowledge']).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      cwd: '/srv/notes',
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'mcp-config-repair-pruned',
        severity: 'info',
        editorId: 'claude',
        keys: ['env'],
      }),
    );
  });

  it("keeps a user's own env when the launcher is already current", () => {
    const configPath = writeClaude({
      ...CHAIN_ENTRY,
      env: { MCP_DEBUG: '1', HTTPS_PROXY: 'http://proxy.internal:3128' },
    });

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('repaired');
    const after = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(after.mcpServers['openknowledge']).toEqual({
      ...CHAIN_ENTRY,
      env: { HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
  });

  it("reads a current launcher carrying only a user's env as canonical and leaves it alone", () => {
    const configPath = writeClaude({
      ...CHAIN_ENTRY,
      env: { HTTPS_PROXY: 'http://proxy.internal:3128' },
    });
    const before = readFileSync(configPath, 'utf-8');

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('canonical');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('keeps a recognized future project launcher byte-unchanged', () => {
    const configPath = writeProjectClaude({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-v99\nfuture launcher body'],
      unknown: { keep: true },
    });
    const before = readFileSync(configPath, 'utf-8');

    const result = repairMcpConfigs({ brainDir, home: fakeHome });
    const outcome = result.outcomes.find(
      (item) => item.scope === 'project' && item.editorId === 'claude',
    );

    expect(outcome?.outcome).toBe('canonical');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('reads a recognized project launcher on the dev channel without building a launcher for it', () => {
    const previous = process.env.OPENKNOWLEDGE_CHANNEL;
    process.env.OPENKNOWLEDGE_CHANNEL = 'dev';
    try {
      const path = join(brainDir, '.mcp.json');
      writeFileSync(
        path,
        JSON.stringify({
          mcpServers: {
            'openknowledge-dev': {
              command: '/bin/sh',
              args: ['-l', '-c', '# ok-mcp-dev-v99\nfuture launcher body'],
            },
          },
        }),
      );
      const before = readFileSync(path, 'utf-8');

      const result = repairMcpConfigs({ brainDir, home: fakeHome });
      const outcome = result.outcomes.find(
        (item) => item.scope === 'project' && item.editorId === 'claude',
      );

      expect(outcome?.outcome).toBe('canonical');
      expect(readFileSync(path, 'utf-8')).toBe(before);
    } finally {
      if (previous === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
      else process.env.OPENKNOWLEDGE_CHANNEL = previous;
    }
  });

  it('declines a foreign project entry without writing it', () => {
    const configPath = writeProjectClaude({ command: '/usr/bin/foreign', args: ['server.js'] });
    const before = readFileSync(configPath, 'utf-8');

    const result = repairMcpConfigs({ brainDir, home: fakeHome });
    const outcome = result.outcomes.find(
      (item) => item.scope === 'project' && item.editorId === 'claude',
    );

    expect(outcome).toMatchObject({ outcome: 'foreign', reason: 'foreign-command' });
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('rewrites the hand-fixed cmd workaround shape forward to the local canonical', () => {
    const configPath = writeClaude(CMD_WORKAROUND);

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.repairedCount).toBe(1);
    const written = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(written.mcpServers['openknowledge']).toEqual(CHAIN_ENTRY);
  });

  it('leaves configs without an openknowledge entry untouched', () => {
    const configPath = resolveClaudeCodeConfigPath({ home: fakeHome });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.repairedCount).toBe(0);
    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('no-entry');
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).mcpServers.other).toEqual({
      command: 'x',
    });
  });

  it('OPENKNOWLEDGE_RECLAIM_DISABLE=1 short-circuits with a structured event and no IO', () => {
    const configPath = writeClaude(LEGACY_BARE);
    const before = readFileSync(configPath, 'utf-8');

    const result = repairMcpConfigs({
      brainDir,
      home: fakeHome,
      reclaimDisableEnv: '1',
      logger: (event) => logEvents.push(event),
    });

    expect(result.repairedCount).toBe(0);
    expect(result.outcomes).toEqual([]);
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
    expect(logEvents).toEqual([
      { event: 'mcp-config-repair-skipped', severity: 'info', reason: 'reclaim-disabled' },
    ]);
  });

  it('OPENKNOWLEDGE_RECLAIM_DISABLE values other than "1" do NOT disable the sweep', () => {
    writeClaude(LEGACY_BARE);

    for (const env of ['0', 'true', '', null, undefined]) {
      const result = repairMcpConfigs({
        brainDir,
        home: fakeHome,
        reclaimDisableEnv: env as string | null | undefined,
      });
      expect(['repaired', 'canonical']).toContain(
        result.outcomes.find((o) => o.editorId === 'claude')?.outcome,
      );
    }
  });
  it('rewrites our current launcher when the OK debug env was left on it', () => {
    const configPath = writeClaude({
      ...CHAIN_ENTRY,
      env: { MCP_DEBUG: '1' },
    });

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('repaired');
    const after = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(after.mcpServers['openknowledge']).toEqual(CHAIN_ENTRY);
  });

  it('rewrites our current project launcher when the OK debug env was left on it', () => {
    const configPath = writeProjectClaude({
      ...CHAIN_ENTRY,
      cwd: '/srv/notes',
      env: { MCP_DEBUG: '1' },
    });

    const result = repairMcpConfigs({ brainDir, home: fakeHome });
    const outcome = result.outcomes.find(
      (item) => item.scope === 'project' && item.editorId === 'claude',
    );

    expect(outcome?.outcome).toBe('repaired');
    const after = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(after.mcpServers['openknowledge']).toEqual({ ...CHAIN_ENTRY, cwd: '/srv/notes' });
  });
  it('does not claim a prune when the write fails, and reports write-failed', () => {
    const events: RepairLogEvent[] = [];
    const configPath = writeClaude({
      ...CHAIN_ENTRY,
      env: { MCP_DEBUG: '1' },
    });
    const before = readFileSync(configPath, 'utf-8');
    vi.mocked(writeEditorMcpConfig).mockImplementationOnce((target, _cwd, _opts, _home) => ({
      editorId: target.id,
      label: target.label,
      action: 'failed',
      configPath,
      serverName: 'openknowledge',
      error: 'EACCES',
    }));

    const result = repairMcpConfigs({
      brainDir,
      home: fakeHome,
      logger: (e) => events.push(e),
    });

    expect(result.outcomes.find((o) => o.editorId === 'claude')).toMatchObject({
      outcome: 'write-failed',
      error: 'EACCES',
    });
    expect(events.some((e) => e.event === 'mcp-config-repair-pruned')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'mcp-config-repair-write-failed',
        severity: 'warn',
        editorId: 'claude',
      }),
    );
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('reports a planned prune that removed nothing as prune-unchanged, not as canonical or repaired', () => {
    const events: RepairLogEvent[] = [];
    const configPath = writeClaude({
      ...CHAIN_ENTRY,
      env: { MCP_DEBUG: '1' },
    });
    vi.mocked(writeEditorMcpConfig).mockImplementationOnce((target) => ({
      editorId: target.id,
      label: target.label,
      action: 'skipped-flag',
      configPath,
      serverName: 'openknowledge',
    }));

    const result = repairMcpConfigs({
      brainDir,
      home: fakeHome,
      logger: (e) => events.push(e),
    });

    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('prune-unchanged');
    expect(result.repairedCount).toBe(0);
    expect(events.some((e) => e.event === 'mcp-config-repair-pruned')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'mcp-config-repair-prune-unchanged',
        severity: 'warn',
        editorId: 'claude',
        keys: ['env'],
      }),
    );
  });
  it('carries the decline reason and a warn severity when the writer refuses a prune', () => {
    const events: RepairLogEvent[] = [];
    const configPath = writeClaude({
      ...CHAIN_ENTRY,
      env: { MCP_DEBUG: '1' },
    });
    const before = readFileSync(configPath, 'utf-8');
    vi.mocked(writeEditorMcpConfig).mockImplementationOnce((target) => ({
      editorId: target.id,
      label: target.label,
      action: 'declined',
      configPath,
      serverName: 'openknowledge',
      declineReason: 'no-native-writer',
    }));

    const result = repairMcpConfigs({
      brainDir,
      home: fakeHome,
      logger: (e) => events.push(e),
    });

    expect(result.outcomes.find((o) => o.editorId === 'claude')).toMatchObject({
      outcome: 'declined',
      reason: 'no-native-writer',
    });
    expect(result.repairedCount).toBe(0);
    expect(events).toContainEqual({
      event: 'mcp-config-repair-declined',
      severity: 'warn',
      scope: 'user',
      editorId: 'claude',
      configPath,
      reason: 'no-native-writer',
    });
    expect(events.some((e) => e.event === 'mcp-config-repair-pruned')).toBe(false);
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  describe('a config holding both channels as Beta 0.80.0-beta.3 left it', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function writeBothChannels(): string {
      const path = resolveClaudeCodeConfigPath({ home: fakeHome });
      writeFileSync(
        path,
        JSON.stringify(
          {
            mcpServers: {
              openknowledge: SHIPPED_STABLE_V2_ENTRY,
              'openknowledge-beta': BETA_0_80_0_BETA_3_ENTRY,
            },
          },
          null,
          2,
        ),
      );
      return path;
    }

    it('Beta rewrites its entry that still exports OK_CHANNEL and leaves Stable byte-for-byte', () => {
      const configPath = writeBothChannels();
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');

      const result = repairMcpConfigs({ brainDir, home: fakeHome });

      expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('repaired');
      const servers = JSON.parse(readFileSync(configPath, 'utf-8')).mcpServers;
      expect(servers['openknowledge-beta']).toEqual(buildManagedServerEntry({ mode: 'published' }));
      expect(servers['openknowledge-beta'].args[2]).toMatch(
        /^# ok-mcp-beta-v7\nexport OPENKNOWLEDGE_CHANNEL=beta\n/,
      );
      expect(servers['openknowledge']).toEqual(SHIPPED_STABLE_V2_ENTRY);
    });

    it('Stable upgrades its shipped v2 entry to the ready-check revision', () => {
      const configPath = writeBothChannels();
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');

      const result = repairMcpConfigs({ brainDir, home: fakeHome });

      expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('repaired');
      const servers = JSON.parse(readFileSync(configPath, 'utf-8')).mcpServers;
      expect(servers['openknowledge']).toEqual(buildManagedServerEntry({ mode: 'published' }));
    });
  });

  it('leaves an explicit stay-on-v0 @0 MCP entry untouched during repair', () => {
    const configPath = resolveClaudeCodeConfigPath({ home: fakeHome });
    const stayOnV0Entry = {
      command: 'npx',
      args: ['-y', '@inkeep/open-knowledge@0', 'mcp', '--no-bundle-proxy'],
    };
    const before = JSON.stringify(
      {
        mcpServers: {
          openknowledge: stayOnV0Entry,
        },
      },
      null,
      2,
    );
    writeFileSync(configPath, before);

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.outcomes.find((o) => o.editorId === 'claude')?.outcome).toBe('foreign');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('leaves a disabled OpenCode -p @0 ok mcp entry untouched and disabled during repair', () => {
    const configPath = resolveOpenCodeConfigPath({ home: fakeHome });
    mkdirSync(dirname(configPath), { recursive: true });
    const before = JSON.stringify(
      {
        mcp: {
          openknowledge: {
            type: 'local',
            enabled: false,
            command: [
              'npx',
              '-y',
              '-p',
              '@inkeep/open-knowledge@0',
              'ok',
              'mcp',
              '--no-bundle-proxy',
            ],
          },
        },
      },
      null,
      2,
    );
    writeFileSync(configPath, before);

    const result = repairMcpConfigs({ brainDir, home: fakeHome });

    expect(result.outcomes.find((o) => o.editorId === 'opencode')?.outcome).toBe('foreign');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });
});
