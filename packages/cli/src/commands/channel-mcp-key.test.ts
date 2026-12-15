import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { classifyMcpLauncherEntry } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPiExtensionSource,
  isOwnPiExtensionSource,
  isPiExtensionSourceUpToDate,
} from '../integrations/pi-extension.ts';
import {
  buildManagedServerEntry,
  CHAIN_V7,
  CHAIN_WIN_V6,
  DEV_CHANNEL_LAUNCHER_REFUSAL,
  EDITOR_TARGETS,
  isEntryUpToDate,
  isOwnManagedEntry,
} from './editors.ts';
import { writeEditorMcpConfig, writeUserMcpConfigs } from './mcp-config-write.ts';

const STABLE_UNIX_CHAIN = `# ok-mcp-v7
ok_try() { [ -f "$1" ] && [ -x "$1" ] && exec "$1" mcp; }
ok_try "$HOME/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/opt/OpenKnowledge/resources/cli/bin/ok.sh"
CLI_ON_PATH="$(command -v openknowledge 2>/dev/null)" && ok_try "$CLI_ON_PATH"
echo "OpenKnowledge: no installed OpenKnowledge can serve your brains. Install or update OpenKnowledge, then restart your editor" >&2
exit 127`;

const STABLE_WIN_CHAIN = `# ok-mcp-win-v6
if ($env:PATHEXT -notmatch 'CMD') { $env:PATHEXT = '.COM;.EXE;.BAT;.CMD;' + $env:PATHEXT }
if ($env:APPDATA) {
  $shim = Join-Path $env:APPDATA 'npm\\openknowledge.cmd'
  if (Test-Path -LiteralPath $shim -PathType Leaf) { & $shim mcp; exit $LASTEXITCODE }
}
$cli = Get-Command openknowledge.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($cli) { & $cli.Source mcp; exit $LASTEXITCODE }
[Console]::Error.WriteLine('OpenKnowledge: no installed OpenKnowledge can serve your brains. Install or update OpenKnowledge, then restart your editor')
exit 127`;

const BETA_UNIX_CHAIN = `# ok-mcp-beta-v7
export OPENKNOWLEDGE_CHANNEL=beta
ok_try() { [ -f "$1" ] && [ -x "$1" ] && exec "$1" mcp; }
ok_try "$HOME/Applications/OpenKnowledge Beta.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/Applications/OpenKnowledge Beta.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/opt/OpenKnowledge Beta/resources/cli/bin/ok.sh"
CLI_ON_PATH="$(command -v openknowledge-beta 2>/dev/null)" && ok_try "$CLI_ON_PATH"
echo "OpenKnowledge: no installed OpenKnowledge Beta can serve your brains. Install or update OpenKnowledge Beta, then restart your editor" >&2
exit 127`;

const BETA_WIN_CHAIN = `# ok-mcp-beta-win-v6
$env:OPENKNOWLEDGE_CHANNEL = 'beta'
if ($env:PATHEXT -notmatch 'CMD') { $env:PATHEXT = '.COM;.EXE;.BAT;.CMD;' + $env:PATHEXT }
if ($env:APPDATA) {
  $shim = Join-Path $env:APPDATA 'npm\\openknowledge-beta.cmd'
  if (Test-Path -LiteralPath $shim -PathType Leaf) { & $shim mcp; exit $LASTEXITCODE }
}
$cli = Get-Command openknowledge-beta.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($cli) { & $cli.Source mcp; exit $LASTEXITCODE }
[Console]::Error.WriteLine('OpenKnowledge: no installed OpenKnowledge Beta can serve your brains. Install or update OpenKnowledge Beta, then restart your editor')
exit 127`;

describe('per-channel MCP registration', () => {
  let home: string;

  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    home = mkdtempSync(join(tmpdir(), 'ok-channel-key-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function writeClaude(): Record<string, unknown> {
    const result = writeEditorMcpConfig(
      EDITOR_TARGETS.claude,
      '',
      { mode: 'published', platformName: 'darwin', skipAvailabilityCheck: true },
      home,
    );
    expect(result.action).not.toBe('failed');
    return JSON.parse(readFileSync(EDITOR_TARGETS.claude.configPath('', home), 'utf-8')).mcpServers;
  }

  it('beta writes its own key and chain, leaving the stable entry byte-for-byte', () => {
    writeClaude();
    const stableEntry = JSON.stringify(
      JSON.parse(readFileSync(EDITOR_TARGETS.claude.configPath('', home), 'utf-8')).mcpServers
        .openknowledge,
    );
    expect(stableEntry).toBeDefined();

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const servers = writeClaude();

    expect(JSON.stringify(servers.openknowledge)).toBe(stableEntry);
    const beta = servers['openknowledge-beta'] as { args: string[] };
    expect(beta.args[2]).toMatch(/^# ok-mcp-beta-v7\n/);
    expect(beta.args[2]).toContain('/Applications/OpenKnowledge Beta.app/');
    expect(beta.args[2]).toContain('command -v openknowledge-beta ');
  });

  it('stable repair leaves the beta entry alone', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    writeClaude();
    const path = EDITOR_TARGETS.claude.configPath('', home);
    const betaEntry = JSON.stringify(
      JSON.parse(readFileSync(path, 'utf-8')).mcpServers['openknowledge-beta'],
    );

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const servers = writeClaude();

    expect(JSON.stringify(servers['openknowledge-beta'])).toBe(betaEntry);
    expect((servers.openknowledge as { args: string[] }).args[2]).toBe(STABLE_UNIX_CHAIN);
  });

  it('stable chains are pinned byte-for-byte to the shipped launcher', () => {
    expect(CHAIN_V7).toBe(STABLE_UNIX_CHAIN);
    expect(CHAIN_WIN_V6).toBe(STABLE_WIN_CHAIN);
    const unix = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' });
    const win = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });
    expect((unix.args as string[])[2]).toBe(STABLE_UNIX_CHAIN);
    expect((win.args as string[])[3]).toBe(STABLE_WIN_CHAIN);
  });

  it('beta chains are pinned byte-for-byte so no launch target falls back to stable', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const unix = buildManagedServerEntry({ mode: 'published', platformName: 'linux' });
    const win = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });
    expect((unix.args as string[])[2]).toBe(BETA_UNIX_CHAIN);
    expect((win.args as string[])[3]).toBe(BETA_WIN_CHAIN);
  });

  it.each(['stable', 'beta'] as const)(
    '%s writes the newest launcher revision its own classifier knows',
    (channel) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      for (const platformName of ['darwin', 'win32'] as const) {
        expect(
          classifyMcpLauncherEntry(buildManagedServerEntry({ mode: 'published', platformName })),
        ).toMatchObject({
          kind: 'recognized',
          disposition: 'keep',
          descriptor: { knowledge: 'known' },
        });
      }
    },
  );

  it('each channel only counts its own chain as current and owned', () => {
    const stableEntry = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' });
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const betaEntry = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' });
    const betaWin = buildManagedServerEntry({ mode: 'published', platformName: 'win32' });

    expect(isEntryUpToDate(betaEntry)).toBe(true);
    expect(isOwnManagedEntry(betaEntry)).toBe(true);
    expect(isEntryUpToDate(stableEntry)).toBe(false);
    expect(isOwnManagedEntry(stableEntry)).toBe(false);
    expect((betaWin.args as string[])[3]).toMatch(/^# ok-mcp-beta-win-v6\n/);
    expect((betaWin.args as string[])[3]).toContain('Get-Command openknowledge-beta.cmd');
    expect((betaWin.args as string[])[3].split('\n')[1]).toBe(
      "$env:OPENKNOWLEDGE_CHANNEL = 'beta'",
    );
    expect((betaEntry.args as string[])[2].split('\n')[1]).toBe(
      'export OPENKNOWLEDGE_CHANNEL=beta',
    );

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(isEntryUpToDate(betaEntry)).toBe(false);
    expect(isOwnManagedEntry(betaEntry)).toBe(false);
  });

  it('beta writes a new entry even when the config already holds stable', () => {
    const path = EDITOR_TARGETS.claude.configPath('', home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { openknowledge: { command: 'custom' } } }),
      'utf-8',
    );
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const servers = writeClaude();
    expect(servers.openknowledge).toEqual({ command: 'custom' });
    expect(servers['openknowledge-beta']).toBeDefined();
  });

  it('each channel owns its own Pi bridge file and never claims the other one', () => {
    const stableSource = buildPiExtensionSource({ mode: 'published' });
    const stablePath = EDITOR_TARGETS.pi.projectConfigPath('/p');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const betaSource = buildPiExtensionSource({ mode: 'published' });
    const betaPath = EDITOR_TARGETS.pi.projectConfigPath('/p');

    expect(stablePath).toBe(join('/p', '.pi', 'extensions', 'openknowledge.ts'));
    expect(betaPath).toBe(join('/p', '.pi', 'extensions', 'openknowledge-beta.ts'));
    expect(betaSource.split('\n')[0]).toBe('// ok-pi-bridge-beta-v4');
    expect(betaSource).toContain('# ok-mcp-beta-v7');
    expect(betaSource).toContain('const TOOL_PREFIX = "ok-beta_"');
    expect(stableSource).toContain('const TOOL_PREFIX = "ok_"');
    expect(isOwnPiExtensionSource(betaSource)).toBe(true);
    expect(isPiExtensionSourceUpToDate(betaSource)).toBe(true);
    expect(isOwnPiExtensionSource(stableSource)).toBe(false);
    expect(isPiExtensionSourceUpToDate(stableSource)).toBe(false);

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(stableSource.split('\n')[0]).toBe('// ok-pi-bridge-v4');
    expect(isOwnPiExtensionSource(stableSource)).toBe(true);
    expect(isOwnPiExtensionSource(betaSource)).toBe(false);
    expect(isPiExtensionSourceUpToDate(betaSource)).toBe(false);
  });

  it('the dev channel never claims a Stable dev-mode bridge, and Stable never claims a dev bridge', () => {
    const stableDevBridge = '// ok-pi-bridge-dev\nbody';
    const devPublishedBridge = '// ok-pi-bridge-dev-v1\nbody';
    const devDevBridge = '// ok-pi-bridge-dev-dev\nbody';

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(isOwnPiExtensionSource(stableDevBridge)).toBe(true);
    expect(isOwnPiExtensionSource(devPublishedBridge)).toBe(false);
    expect(isOwnPiExtensionSource(devDevBridge)).toBe(false);

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'dev');
    expect(EDITOR_TARGETS.pi.projectConfigPath('/p')).toBe(
      join('/p', '.pi', 'extensions', 'openknowledge-dev.ts'),
    );
    expect(isOwnPiExtensionSource(devPublishedBridge)).toBe(true);
    expect(isOwnPiExtensionSource(devDevBridge)).toBe(true);
    expect(isOwnPiExtensionSource(stableDevBridge)).toBe(false);
  });

  it('a dev-channel process builds no launcher for an installed channel and owns none', () => {
    const stableEntry = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' });
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'dev');
    expect(() => buildManagedServerEntry({ mode: 'published', platformName: 'darwin' })).toThrow(
      DEV_CHANNEL_LAUNCHER_REFUSAL,
    );
    expect(() => buildManagedServerEntry({ mode: 'published', platformName: 'win32' })).toThrow(
      DEV_CHANNEL_LAUNCHER_REFUSAL,
    );
    expect(() => buildPiExtensionSource({ mode: 'published' })).toThrow(
      DEV_CHANNEL_LAUNCHER_REFUSAL,
    );
    const opencode = writeEditorMcpConfig(
      EDITOR_TARGETS.opencode,
      home,
      { mode: 'published', skipAvailabilityCheck: true },
      home,
      join(home, 'opencode.json'),
    );
    expect([opencode.action, opencode.error]).toEqual(['failed', DEV_CHANNEL_LAUNCHER_REFUSAL]);
    expect(isOwnManagedEntry(stableEntry)).toBe(false);
  });

  it('a dev-channel process writes no user-global MCP config, and says why', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'dev');
    const results = await writeUserMcpConfigs({ editors: ['claude'], home });
    expect(results.map((r) => [r.serverName, r.action, r.error])).toEqual([
      [
        'openknowledge-dev',
        'failed',
        'A dev build registers no OpenKnowledge MCP entry in user-level editor config. To use this checkout, point your AI tool at `node <checkout>/packages/cli/dist/cli.mjs mcp` with OPENKNOWLEDGE_CHANNEL=dev in its environment, or set OPENKNOWLEDGE_CHANNEL=stable',
      ],
    ]);
    expect(() => readFileSync(join(home, '.claude.json'), 'utf-8')).toThrow();
  });
});
