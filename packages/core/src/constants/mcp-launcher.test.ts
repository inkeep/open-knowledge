import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  classifyMcpLauncherEntry,
  type McpLauncherFamily,
  type McpLauncherRevisionCatalog,
} from './mcp-launcher.ts';

const UNIX_V1_HISTORICAL_CHAIN = `# ok-mcp-v1
USER_BUNDLE="$HOME/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$USER_BUNDLE" ] && [ -x "$USER_BUNDLE" ] && exec "$USER_BUNDLE" mcp
BUNDLE="/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
[ -f "$BUNDLE" ] && [ -x "$BUNDLE" ] && exec "$BUNDLE" mcp
command -v npx >/dev/null 2>&1 && exec npx -y @inkeep/open-knowledge@latest mcp
for d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.fnm/node-versions"/*/installation/bin "$HOME/.asdf/installs/nodejs"/*/bin /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.volta/bin"; do
  [ -f "$d/npx" ] && [ -x "$d/npx" ] && exec "$d/npx" -y @inkeep/open-knowledge@latest mcp
done
echo "OpenKnowledge: install OK Desktop or Node.js 24+, then restart your editor" >&2
exit 127`;

const WINDOWS_V1_HISTORICAL_CHAIN = `# ok-mcp-win-v1
if ($env:PATHEXT -notmatch 'CMD') { $env:PATHEXT = '.COM;.EXE;.BAT;.CMD;' + $env:PATHEXT }
if ($env:APPDATA) {
  $shim = Join-Path $env:APPDATA 'npm\\ok.cmd'
  if (Test-Path -LiteralPath $shim -PathType Leaf) { & $shim mcp; exit $LASTEXITCODE }
}
$ok = Get-Command ok.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($ok) { & $ok.Source mcp; exit $LASTEXITCODE }
$npx = Get-Command npx.cmd -CommandType Application -ErrorAction SilentlyContinue
if ($npx) { & $npx.Source -y '@inkeep/open-knowledge@latest' mcp; exit $LASTEXITCODE }
$dirs = @()
if ($env:ProgramFiles) { $dirs += Join-Path $env:ProgramFiles 'nodejs' }
if ($env:NVM_SYMLINK) { $dirs += $env:NVM_SYMLINK }
if ($env:LOCALAPPDATA) {
  $dirs += Join-Path $env:LOCALAPPDATA 'fnm\\aliases\\default'
  $dirs += Join-Path $env:LOCALAPPDATA 'Volta\\bin'
  $dirs += Join-Path $env:LOCALAPPDATA 'pnpm'
}
if ($env:USERPROFILE) { $dirs += Join-Path $env:USERPROFILE 'scoop\\shims' }
foreach ($d in $dirs) {
  $probe = Join-Path $d 'npx.cmd'
  if (Test-Path -LiteralPath $probe -PathType Leaf) { & $probe -y '@inkeep/open-knowledge@latest' mcp; exit $LASTEXITCODE }
}
[Console]::Error.WriteLine('OpenKnowledge: install Node.js 24+ (npm i -g @inkeep/open-knowledge), then restart your editor')
exit 127`;

const TEST_CATALOG_BEFORE_WINDOWS_V2 = {
  'unix-chain': {
    1: ['macos-bundle', 'npx-fallback'],
    2: ['macos-bundle', 'linux-deb-bundle', 'npx-fallback'],
  },
  'windows-chain': {
    1: ['windows-global-cli', 'npx-fallback'],
  },
} as const satisfies McpLauncherRevisionCatalog;

function marker(family: McpLauncherFamily, revision: number): string {
  return family === 'unix-chain' ? `# ok-mcp-v${revision}` : `# ok-mcp-win-v${revision}`;
}

const SHAPES = [
  {
    name: 'split Unix',
    family: 'unix-chain',
    wrap: (body: string): unknown => ({ command: '/bin/sh', args: ['-l', '-c', body] }),
  },
  {
    name: 'split Windows',
    family: 'windows-chain',
    wrap: (body: string): unknown => ({
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command', body],
    }),
  },
  {
    name: 'OpenCode Unix',
    family: 'unix-chain',
    wrap: (body: string): unknown => ({
      type: 'local',
      enabled: true,
      command: ['/bin/sh', '-l', '-c', body],
    }),
  },
  {
    name: 'OpenCode Windows',
    family: 'windows-chain',
    wrap: (body: string): unknown => ({
      type: 'local',
      enabled: true,
      command: ['powershell', '-NoProfile', '-NonInteractive', '-Command', body],
    }),
  },
] as const;

describe('classifyMcpLauncherEntry', () => {
  beforeEach(() => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('keeps the current Unix launcher and describes its recognized contract', () => {
    expect(
      classifyMcpLauncherEntry({
        command: '/bin/sh',
        args: ['-l', '-c', '# ok-mcp-v7\nexit 127'],
      }),
    ).toEqual({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: {
        envelope: 'split-command-args',
        family: 'unix-chain',
        revision: 7,
        knowledge: 'known',
        capabilities: ['macos-bundle', 'linux-deb-bundle'],
      },
    });
  });

  test.each(SHAPES)('$name keeps its family-local current revision', ({ family, wrap }) => {
    const currentRevision = family === 'unix-chain' ? 7 : 6;
    const result = classifyMcpLauncherEntry(wrap(`${marker(family, currentRevision)}\nexit 127`));
    expect(result).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { family, revision: currentRevision, knowledge: 'known' },
    });
  });

  test.each(SHAPES)('$name preserves a strictly recognized future revision', ({ family, wrap }) => {
    const futureRevision = family === 'unix-chain' ? 8 : 7;
    expect(
      classifyMcpLauncherEntry(wrap(`${marker(family, futureRevision)}\nexit 127`)),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: {
        family,
        revision: futureRevision,
        knowledge: 'future',
        capabilities: 'opaque',
      },
    });
  });

  test.each(SHAPES)('$name requires its marker on the first line', ({ family, wrap }) => {
    expect(
      classifyMcpLauncherEntry(wrap(`echo preparing\n${marker(family, 99)}\nexit 127`)),
    ).toEqual({ kind: 'declined', reason: 'malformed-marker' });
  });

  test('upgrades known older revisions within each family', () => {
    expect(
      classifyMcpLauncherEntry({
        command: '/bin/sh',
        args: ['-l', '-c', UNIX_V1_HISTORICAL_CHAIN],
      }),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'unix-chain', revision: 1, knowledge: 'known' },
    });

    expect(
      classifyMcpLauncherEntry({
        command: 'powershell',
        args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_V1_HISTORICAL_CHAIN],
      }),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'windows-chain', revision: 1, knowledge: 'known' },
    });
  });

  test('orders revisions only within a family', () => {
    const unixV1Build = {
      'unix-chain': { 1: ['macos-bundle', 'npx-fallback'] },
      'windows-chain': { 1: ['windows-global-cli', 'npx-fallback'] },
    } as const satisfies McpLauncherRevisionCatalog;

    expect(
      classifyMcpLauncherEntry(
        { command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v2\nexit 127'] },
        unixV1Build,
      ),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { family: 'unix-chain', revision: 2, knowledge: 'future' },
    });
    expect(
      classifyMcpLauncherEntry({
        command: '/bin/sh',
        args: ['-l', '-c', UNIX_V1_HISTORICAL_CHAIN],
      }),
    ).toMatchObject({ kind: 'recognized', disposition: 'upgrade' });
    expect(
      classifyMcpLauncherEntry(
        {
          command: 'powershell',
          args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_V1_HISTORICAL_CHAIN],
        },
        TEST_CATALOG_BEFORE_WINDOWS_V2,
      ),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { family: 'windows-chain', revision: 1 },
    });
  });

  test.each([
    [null, 'not-an-object'],
    [{ command: '/bin/zsh', args: ['-l', '-c', '# ok-mcp-v2'] }, 'foreign-command'],
    [{ command: '/bin/sh', args: ['-c', '# ok-mcp-v2'] }, 'malformed-argv'],
    [{ command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v2', 'extra'] }, 'malformed-argv'],
    [{ type: 'remote', command: ['/bin/sh', '-l', '-c', '# ok-mcp-v2'] }, 'unknown-envelope'],
    [{ command: 'node', args: ['/tmp/cli.mjs', 'mcp'] }, 'dev-mode'],
    [{ type: 'local', command: ['node', '/tmp/cli.mjs', 'mcp'] }, 'dev-mode'],
    [{ type: 'local', command: ['/bin/sh', '-l', '-c', '# ok-mcp-v2', 'extra'] }, 'malformed-argv'],
  ] as const)('declines %j with bounded reason %s', (entry, reason) => {
    expect(classifyMcpLauncherEntry(entry)).toEqual({ kind: 'declined', reason });
  });
});

describe('channel-tagged launcher markers', () => {
  const unixEntry = (body: string) => ({
    command: '/bin/sh',
    args: ['-l', '-c', `${body}\nexit 127`],
  });

  test('beta keeps its current marker and declines the stable one', () => {
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-beta-v7'), undefined, '-beta')).toEqual({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: {
        envelope: 'split-command-args',
        family: 'unix-chain',
        revision: 7,
        knowledge: 'known',
        capabilities: ['macos-bundle', 'linux-deb-bundle'],
      },
    });
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v4'), undefined, '-beta')).toEqual({
      kind: 'declined',
      reason: 'malformed-marker',
    });
  });

  test('beta upgrades the Unix launcher Beta 0.80.0-beta.3 wrote, which exports OK_CHANNEL', () => {
    expect(
      classifyMcpLauncherEntry(
        unixEntry('# ok-mcp-beta-v2\nexport OK_CHANNEL=beta'),
        undefined,
        '-beta',
      ),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'unix-chain', revision: 2, knowledge: 'known' },
    });
  });

  test('beta upgrades the third Unix and second Windows revisions, which skip the readiness check', () => {
    expect(
      classifyMcpLauncherEntry(unixEntry('# ok-mcp-beta-v3'), undefined, '-beta'),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'unix-chain', revision: 3, knowledge: 'known' },
    });
    expect(
      classifyMcpLauncherEntry(
        {
          command: 'powershell',
          args: ['-NoProfile', '-NonInteractive', '-Command', '# ok-mcp-beta-win-v2\nexit 127'],
        },
        undefined,
        '-beta',
      ),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'windows-chain', revision: 2, knowledge: 'known' },
    });
  });

  test('stable upgrades the v4 Unix launcher that ran the Cloud app first, the v5 one with the npx fallback and the v6 one that looked for the open-knowledge command, keeps v7, and treats an eighth revision as future', () => {
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v4'), undefined, '')).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'unix-chain', revision: 4, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v5'), undefined, '')).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'unix-chain', revision: 5, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v6'), undefined, '')).toMatchObject({
      kind: 'recognized',
      disposition: 'upgrade',
      descriptor: { family: 'unix-chain', revision: 6, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v7'), undefined, '')).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { family: 'unix-chain', revision: 7, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v8'), undefined, '')).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { revision: 8, knowledge: 'future' },
    });
  });

  test('cloud keeps its own marker, which only other channels read as the retired early Cloud chain', () => {
    expect(
      classifyMcpLauncherEntry(unixEntry('# ok-mcp-cloud-v7'), undefined, '-cloud'),
    ).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { family: 'unix-chain', revision: 7, knowledge: 'known' },
    });
    for (const revision of [5, 6]) {
      expect(
        classifyMcpLauncherEntry(unixEntry(`# ok-mcp-cloud-v${revision}`), undefined, '-cloud'),
      ).toMatchObject({
        kind: 'recognized',
        disposition: 'upgrade',
        descriptor: { family: 'unix-chain', revision, knowledge: 'known' },
      });
    }
    for (const revision of [5, 6, 7]) {
      expect(
        classifyMcpLauncherEntry(unixEntry(`# ok-mcp-cloud-v${revision}`), undefined, ''),
      ).toMatchObject({
        disposition: 'upgrade',
        descriptor: { family: 'cloud-chain' },
      });
    }
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-v5'), undefined, '-cloud')).toEqual({
      kind: 'declined',
      reason: 'malformed-marker',
    });
  });

  test('every product moves to the launcher without the ready-check or the npx fallback', () => {
    const windows = (body: string) => ({
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command', body],
    });
    expect(
      classifyMcpLauncherEntry(windows('# ok-mcp-cloud-win-v4\n'), undefined, '-cloud'),
    ).toMatchObject({ disposition: 'upgrade', descriptor: { revision: 4 } });
    expect(
      classifyMcpLauncherEntry(windows('# ok-mcp-cloud-win-v5\n'), undefined, '-cloud'),
    ).toMatchObject({ disposition: 'upgrade', descriptor: { revision: 5 } });
    expect(
      classifyMcpLauncherEntry(windows('# ok-mcp-cloud-win-v6\n'), undefined, '-cloud'),
    ).toMatchObject({
      disposition: 'keep',
      descriptor: { revision: 6, capabilities: ['windows-global-cli'] },
    });
    for (const [tag, prefix] of [
      ['', '# ok-mcp'],
      ['-beta', '# ok-mcp-beta'],
    ] as const) {
      expect(classifyMcpLauncherEntry(unixEntry(`${prefix}-v5`), undefined, tag)).toMatchObject({
        disposition: 'upgrade',
        descriptor: { family: 'unix-chain', revision: 5 },
      });
      expect(classifyMcpLauncherEntry(unixEntry(`${prefix}-v6`), undefined, tag)).toMatchObject({
        disposition: 'upgrade',
        descriptor: { family: 'unix-chain', revision: 6 },
      });
      expect(classifyMcpLauncherEntry(unixEntry(`${prefix}-v7`), undefined, tag)).toMatchObject({
        disposition: 'keep',
        descriptor: {
          family: 'unix-chain',
          revision: 7,
          capabilities: ['macos-bundle', 'linux-deb-bundle'],
        },
      });
      expect(classifyMcpLauncherEntry(windows(`${prefix}-win-v4\n`), undefined, tag)).toMatchObject(
        { disposition: 'upgrade', descriptor: { revision: 4 } },
      );
      expect(classifyMcpLauncherEntry(windows(`${prefix}-win-v5\n`), undefined, tag)).toMatchObject(
        { disposition: 'upgrade', descriptor: { revision: 5 } },
      );
      expect(classifyMcpLauncherEntry(windows(`${prefix}-win-v6\n`), undefined, tag)).toMatchObject(
        {
          disposition: 'keep',
          descriptor: { revision: 6, capabilities: ['windows-global-cli'] },
        },
      );
    }
  });

  test('stable declines the beta marker', () => {
    expect(classifyMcpLauncherEntry(unixEntry('# ok-mcp-beta-v2'), undefined, '')).toEqual({
      kind: 'declined',
      reason: 'malformed-marker',
    });
  });
});

describe('the early OpenKnowledge Cloud launcher family', () => {
  const cloud = (body: string) => ({ command: '/bin/sh', args: ['-l', '-c', body] });

  test('the standard unix chain stays in its own family', () => {
    expect(classifyMcpLauncherEntry(cloud('# ok-mcp-v2\n'))).toMatchObject({
      descriptor: { family: 'unix-chain', revision: 2 },
    });
  });

  test('an OpenCode argv carrying a cloud chain is recognized the same way', () => {
    expect(
      classifyMcpLauncherEntry({
        type: 'local',
        command: ['/bin/sh', '-l', '-c', '# ok-mcp-cloud-v1\n'],
      }),
    ).toMatchObject({ descriptor: { envelope: 'opencode-argv', family: 'cloud-chain' } });
  });

  test('a Beta build folds the early Cloud launcher into its own family too', () => {
    expect(
      classifyMcpLauncherEntry(cloud('# ok-mcp-cloud-v1\n'), undefined, '-beta'),
    ).toMatchObject({
      disposition: 'upgrade',
      descriptor: { family: 'cloud-chain', knowledge: 'known' },
    });
  });
});

describe('the unified launcher revisions', () => {
  const unix = (body: string) => ({ command: '/bin/sh', args: ['-l', '-c', body] });
  const windows = (body: string) => ({
    command: 'powershell',
    args: ['-NoProfile', '-NonInteractive', '-Command', body],
  });

  test('upgrades the older standard launchers to their current revisions', () => {
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v2\n'))).toMatchObject({
      disposition: 'upgrade',
    });
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v3\n'))).toMatchObject({
      disposition: 'upgrade',
      descriptor: { revision: 3, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v4\n'))).toMatchObject({
      disposition: 'upgrade',
      descriptor: { revision: 4, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v5\n'))).toMatchObject({
      disposition: 'upgrade',
      descriptor: { revision: 5, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v6\n'))).toMatchObject({
      disposition: 'upgrade',
      descriptor: { revision: 6, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v7\n'))).toMatchObject({
      disposition: 'keep',
      descriptor: { revision: 7, knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(windows('# ok-mcp-win-v1\n'))).toMatchObject({
      disposition: 'upgrade',
    });
    expect(classifyMcpLauncherEntry(windows('# ok-mcp-win-v2\n'))).toMatchObject({
      disposition: 'upgrade',
    });
    expect(classifyMcpLauncherEntry(windows('# ok-mcp-win-v3\n'))).toMatchObject({
      disposition: 'upgrade',
    });
    expect(classifyMcpLauncherEntry(windows('# ok-mcp-win-v4\n'))).toMatchObject({
      disposition: 'upgrade',
    });
    expect(classifyMcpLauncherEntry(windows('# ok-mcp-win-v5\n'))).toMatchObject({
      disposition: 'upgrade',
    });
    expect(classifyMcpLauncherEntry(windows('# ok-mcp-win-v6\n'))).toMatchObject({
      disposition: 'keep',
    });
  });

  test('folds the early Cloud launcher into the standard family, at any revision', () => {
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-cloud-v1\n'))).toMatchObject({
      disposition: 'upgrade',
      descriptor: { family: 'cloud-chain', knowledge: 'known' },
    });
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-cloud-v4\n'))).toMatchObject({
      disposition: 'upgrade',
      descriptor: { family: 'cloud-chain', knowledge: 'future' },
    });
  });

  test('still keeps a revision newer than it knows', () => {
    expect(classifyMcpLauncherEntry(unix('# ok-mcp-v9\n'))).toMatchObject({
      disposition: 'keep',
      descriptor: { knowledge: 'future' },
    });
  });
});
