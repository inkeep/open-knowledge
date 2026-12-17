import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPENKNOWLEDGE_DIR } from '../constants.ts';
import { buildPiExtensionSource } from '../integrations/pi-extension.ts';
import {
  ALL_EDITOR_IDS,
  CHAIN_V7,
  EDITOR_TARGETS,
  type EditorMcpTarget,
  isEntryUpToDate,
  isOwnManagedEntry,
  resolveClaudeCodeConfigPath,
  resolveClaudeDesktopConfigPath,
  resolveCodexConfigPath,
  resolveCopilotConfigPath,
  resolveCursorConfigPath,
  resolveLmStudioConfigPath,
  resolveOpenCodeConfigPath,
} from './editors.ts';

const PUBLISHED_CHAIN_ENTRY = { command: '/bin/sh', args: ['-l', '-c', CHAIN_V7] } as const;

import {
  createTomlConfigEngine,
  setTomlConfigEngineForTesting,
} from '../native/toml-config-engine.ts';
import {
  detectInstalledEditors,
  type EditorMcpResult,
  MANAGED_FILE_BUILDERS,
  readExistingMcpEntry,
  type UserMcpConfigsOptions,
  writeEditorMcpConfig,
  writeUserMcpConfigs,
} from './mcp-config-write.ts';
import { classifyExistingMcpEntry } from './mcp-entry-classification.ts';

const NATIVE_TOML_AVAILABLE = createTomlConfigEngine().backend === 'native';

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('writeEditorMcpConfig into a brain folder', () => {
  let testDir: string;
  let fakeHome: string;

  const brainConfigPath = (target: EditorMcpTarget): string => {
    const path = target.projectConfigPath?.(testDir);
    if (path === undefined) throw new Error(`${target.id} has no brain-folder config path`);
    return path;
  };
  const writeIntoBrain = (target: EditorMcpTarget): EditorMcpResult =>
    writeEditorMcpConfig(target, testDir, { mode: 'published' }, fakeHome, brainConfigPath(target));
  const allocOutsideTestDir = (suffix: string): string =>
    resolve(
      tmpdir(),
      `mcp-config-write-escape-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `mcp-config-write-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    testDir = realpathSync(testDir);
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('drops the managed Pi bridge extension at .pi/extensions/openknowledge.ts', () => {
    const result = writeIntoBrain(EDITOR_TARGETS.pi);

    expect(result.action).toBe('written');
    expect(result.configScope).toBe('project');
    expect(result.configPath).toBe(join(testDir, '.pi', 'extensions', 'openknowledge.ts'));
    expect(readFileSync(result.configPath, 'utf-8')).toBe(
      buildPiExtensionSource({ mode: 'published' }),
    );
  });

  it('rewrites an identical Pi bridge byte-for-byte and reports it overwritten', () => {
    const first = writeIntoBrain(EDITOR_TARGETS.pi);
    const bytes = readFileSync(first.configPath, 'utf-8');

    const again = writeIntoBrain(EDITOR_TARGETS.pi);

    expect(again.action).toBe('overwritten');
    expect(readFileSync(again.configPath, 'utf-8')).toBe(bytes);
  });

  it('every format:file target has a registered managed-file builder', () => {
    for (const target of Object.values(EDITOR_TARGETS)) {
      if (target.format === 'file') {
        expect(MANAGED_FILE_BUILDERS[target.id]).toBeDefined();
      }
    }
    expect(MANAGED_FILE_BUILDERS.pi).toBe(buildPiExtensionSource);
  });

  it('refuses a config file that is a symlink and leaves its target untouched', () => {
    const decoyTarget = allocOutsideTestDir('decoy');
    writeFileSync(decoyTarget, 'untouched\n', 'utf-8');
    try {
      symlinkSync(decoyTarget, join(testDir, '.mcp.json'));

      const result = writeIntoBrain(EDITOR_TARGETS.claude);

      expect(result.action).toBe('failed');
      expect(result.configScope).toBe('project');
      expect(result.error).toMatch(/symbolic link/);
      expect(readFileSync(decoyTarget, 'utf-8')).toBe('untouched\n');
      expect(lstatSync(join(testDir, '.mcp.json')).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(decoyTarget, { force: true });
    }
  });

  it('refuses a config whose folder escapes the brain folder through a symlink', () => {
    const escapeTarget = allocOutsideTestDir('cursor-escape');
    mkdirSync(escapeTarget, { recursive: true });
    try {
      symlinkSync(escapeTarget, join(testDir, '.cursor'));

      const result = writeIntoBrain(EDITOR_TARGETS.cursor);

      expect(result.action).toBe('failed');
      expect(result.error).toMatch(/outside the brain folder/);
      expect(existsSync(join(escapeTarget, 'mcp.json'))).toBe(false);
    } finally {
      rmSync(escapeTarget, { recursive: true, force: true });
    }
  });

  it('writes through a symlink that stays inside the brain folder', () => {
    const inBrain = join(testDir, '.cursor-shared');
    mkdirSync(inBrain, { recursive: true });
    symlinkSync(inBrain, join(testDir, '.cursor'));

    const result = writeIntoBrain(EDITOR_TARGETS.cursor);

    expect(result.action).toBe('written');
    expect(existsSync(join(inBrain, 'mcp.json'))).toBe(true);
  });
});

describe('detectInstalledEditors', () => {
  let testDir: string;
  let fakeHome: string;
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const originalCopilotHome = process.env.COPILOT_HOME;

  const cursorConfigPath = () => resolveCursorConfigPath({ home: fakeHome });
  const codexConfigPath = () => resolveCodexConfigPath({ home: fakeHome, env: {} });
  const opencodeConfigPath = () => resolveOpenCodeConfigPath({ home: fakeHome, env: {} });
  const lmStudioConfigPath = () => resolveLmStudioConfigPath({ home: fakeHome });

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `detect-editors-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.COPILOT_HOME;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    if (originalCopilotHome === undefined) {
      delete process.env.COPILOT_HOME;
    } else {
      process.env.COPILOT_HOME = originalCopilotHome;
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('detects Claude when ~/.claude exists', async () => {
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).toContain('claude');
  });

  it('does NOT detect Claude when ~/.claude is absent', async () => {
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).not.toContain('claude');
  });

  it('detects Cursor when ~/.cursor/ exists', async () => {
    mkdirSync(dirname(cursorConfigPath()), { recursive: true });
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).toContain('cursor');
  });

  it('does NOT detect Cursor when ~/.cursor/ is absent', async () => {
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).not.toContain('cursor');
  });

  it('detects Antigravity when ~/.gemini exists', async () => {
    mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).toContain('antigravity');
  });

  it('does NOT detect Antigravity when ~/.gemini is absent', async () => {
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).not.toContain('antigravity');
  });

  it('detects Codex when ~/.codex/ exists', async () => {
    mkdirSync(dirname(codexConfigPath()), { recursive: true });
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).toContain('codex');
  });

  it('detects Copilot when ~/.copilot exists', async () => {
    mkdirSync(join(fakeHome, '.copilot'), { recursive: true });
    expect(detectInstalledEditors(testDir, fakeHome)).toContain('copilot');
  });

  it('does NOT detect Copilot when ~/.copilot is absent', async () => {
    expect(detectInstalledEditors(testDir, fakeHome)).not.toContain('copilot');
  });

  it('never detects Claude Desktop, even with its config directory present', async () => {
    mkdirSync(dirname(resolveClaudeDesktopConfigPath({ home: fakeHome })), { recursive: true });
    expect(detectInstalledEditors(testDir, fakeHome)).not.toContain('claude-desktop');
  });

  it('does NOT detect Claude Desktop when its config dir is absent', async () => {
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).not.toContain('claude-desktop');
  });

  it('returns all supported editors when all editor config dirs exist', async () => {
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(dirname(resolveClaudeDesktopConfigPath({ home: fakeHome })), { recursive: true });
    mkdirSync(dirname(cursorConfigPath()), { recursive: true });
    mkdirSync(dirname(codexConfigPath()), { recursive: true });
    mkdirSync(join(fakeHome, '.copilot'), { recursive: true });
    mkdirSync(dirname(opencodeConfigPath()), { recursive: true });
    mkdirSync(join(fakeHome, '.openclaw'), { recursive: true });
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true });
    mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
    mkdirSync(dirname(lmStudioConfigPath()), { recursive: true });
    mkdirSync(join(fakeHome, '.hermes'), { recursive: true });
    const detected = detectInstalledEditors(testDir, fakeHome);
    const expected = ALL_EDITOR_IDS.filter((id) => id !== 'claude-desktop');
    expect(detected).toEqual(expect.arrayContaining([...expected]));
    expect(detected).toHaveLength(expected.length);
    expect(detected).not.toContain('claude-desktop');
  });

  it('detects Pi via ~/.pi/agent (not the bare ~/.pi dotdir)', async () => {
    mkdirSync(join(fakeHome, '.pi'), { recursive: true });
    expect(detectInstalledEditors(testDir, fakeHome)).not.toContain('pi');
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true });
    expect(detectInstalledEditors(testDir, fakeHome)).toContain('pi');
  });

  it('preserves EDITOR_TARGETS ordering in return value', async () => {
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(dirname(resolveClaudeDesktopConfigPath({ home: fakeHome })), { recursive: true });
    mkdirSync(dirname(cursorConfigPath()), { recursive: true });
    mkdirSync(dirname(codexConfigPath()), { recursive: true });
    const detected = detectInstalledEditors(testDir, fakeHome);
    expect(detected).toEqual(['claude', 'cursor', 'codex']);
  });

  it('returns empty list when the cwd itself does not exist (zero-detected edge case)', () => {
    const missingCwd = join(testDir, 'does-not-exist');
    const missingHome = join(testDir, 'also-not-here');
    const detected = detectInstalledEditors(missingCwd, missingHome);
    expect(detected).toEqual([]);
  });
});

describe('writeUserMcpConfigs', () => {
  let fakeHome: string;
  let testDir: string;
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;
  const CANONICAL = PUBLISHED_CHAIN_ENTRY;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `write-user-mcp-configs-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(testDir, { recursive: true, force: true });
  });

  it('writes the canonical chain shape for every selected editor', async () => {
    mkdirSync(dirname(resolveCursorConfigPath({ home: fakeHome })), { recursive: true });

    const results: EditorMcpResult[] = await writeUserMcpConfigs({
      editors: ['claude', 'cursor'],
      home: fakeHome,
    });

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.action === 'written')).toBe(true);

    const claudeConfig = JSON.parse(
      readFileSync(resolveClaudeCodeConfigPath({ home: fakeHome }), 'utf-8'),
    );
    expect(claudeConfig.mcpServers['openknowledge']).toEqual(CANONICAL);

    const cursorConfig = JSON.parse(
      readFileSync(resolveCursorConfigPath({ home: fakeHome }), 'utf-8'),
    );
    expect(cursorConfig.mcpServers['openknowledge']).toEqual(CANONICAL);
  });

  it('creates OK entry into a blank config with no .broken sidecar', async () => {
    const claudePath = resolveClaudeCodeConfigPath({ home: fakeHome });
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(claudePath, '   \n');

    const results: EditorMcpResult[] = await writeUserMcpConfigs({
      editors: ['claude'],
      home: fakeHome,
    });
    expect(results[0]?.action).toBe('written');

    const config = JSON.parse(readFileSync(claudePath, 'utf-8'));
    expect(config.mcpServers['openknowledge']).toEqual(CANONICAL);

    expect(readdirSync(dirname(claudePath)).some((name) => name.includes('.broken-'))).toBe(false);
  });

  it('does NOT create project-scoped side effects under the fake HOME', async () => {
    await writeUserMcpConfigs({ editors: ['claude', 'cursor'], home: fakeHome });

    expect(existsSync(join(fakeHome, '.git'))).toBe(false);
    expect(existsSync(join(fakeHome, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(fakeHome, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(fakeHome, '.claude', 'launch.json'))).toBe(false);
    expect(existsSync(join(fakeHome, OPENKNOWLEDGE_DIR))).toBe(false);
    expect(existsSync(join(fakeHome, '.mcp.json'))).toBe(false);
  });

  it('unconditionally overwrites a differing existing entry', async () => {
    const claudePath = resolveClaudeCodeConfigPath({ home: fakeHome });
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      JSON.stringify(
        { mcpServers: { openknowledge: { command: 'custom', args: ['old'] } } },
        null,
        2,
      ),
    );

    const results = await writeUserMcpConfigs({ editors: ['claude'], home: fakeHome });

    expect(results[0].action).toBe('overwritten');
    const config = JSON.parse(readFileSync(claudePath, 'utf-8'));
    expect(config.mcpServers['openknowledge']).toEqual(CANONICAL);
  });

  it('adds the Cloud launcher beside the unchanged Stable entry', async () => {
    const claudePath = resolveClaudeCodeConfigPath({ home: fakeHome });
    const options: UserMcpConfigsOptions = { editors: ['claude'], home: fakeHome };
    await writeUserMcpConfigs(options);
    const stableConfig = readFileSync(claudePath, 'utf-8');
    const stableEntry = JSON.parse(stableConfig).mcpServers.openknowledge;
    expect(Object.keys(JSON.parse(stableConfig).mcpServers)).toEqual(['openknowledge']);
    expect(stableEntry).toEqual(CANONICAL);
    expect(stableEntry.args[2]).not.toContain('OpenKnowledge Cloud.app');
    expect(isEntryUpToDate(stableEntry)).toBe(true);
    expect(isOwnManagedEntry(stableEntry)).toBe(true);

    await writeUserMcpConfigs(options);
    expect(readFileSync(claudePath, 'utf-8')).toBe(stableConfig);

    const customizedStable = { command: 'custom', args: ['kept'] };
    writeFileSync(
      claudePath,
      JSON.stringify({ mcpServers: { openknowledge: customizedStable } }, null, 2),
    );
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    await writeUserMcpConfigs(options);
    const cloudConfig = readFileSync(claudePath, 'utf-8');
    const servers = JSON.parse(cloudConfig).mcpServers;
    expect(servers.openknowledge).toEqual(customizedStable);
    const cloudEntry = servers['openknowledge-cloud'];
    expect(cloudEntry).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', expect.stringMatching(/^# ok-mcp-cloud-v7\n/)],
    });
    expect(cloudEntry.args[2]).toContain('/Applications/OpenKnowledge Cloud.app/');
    expect(isEntryUpToDate(cloudEntry)).toBe(true);
    expect(isOwnManagedEntry(cloudEntry)).toBe(true);

    await writeUserMcpConfigs(options);
    expect(readFileSync(claudePath, 'utf-8')).toBe(cloudConfig);
  });

  it('caller controls which editors get overwritten by omitting them from the editors array', async () => {
    const claudePath = resolveClaudeCodeConfigPath({ home: fakeHome });
    const cursorPath = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(claudePath), { recursive: true });
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(
      claudePath,
      JSON.stringify({ mcpServers: { openknowledge: { command: 'custom', args: ['a'] } } }),
    );
    writeFileSync(
      cursorPath,
      JSON.stringify({ mcpServers: { openknowledge: { command: 'custom', args: ['b'] } } }),
    );

    const results = await writeUserMcpConfigs({ editors: ['claude'], home: fakeHome });

    expect(results).toHaveLength(1);
    expect(results[0]?.action).toBe('overwritten');
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers['openknowledge']).toEqual(
      CANONICAL,
    );
    expect(JSON.parse(readFileSync(cursorPath, 'utf-8')).mcpServers['openknowledge']).toEqual({
      command: 'custom',
      args: ['b'],
    });
  });

  it('preserves unrelated mcpServers entries when writing the managed entry', async () => {
    const claudePath = resolveClaudeCodeConfigPath({ home: fakeHome });
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(
      claudePath,
      JSON.stringify({ mcpServers: { other: { command: 'node', args: ['x.js'] } } }, null, 2),
    );

    await writeUserMcpConfigs({ editors: ['claude'], home: fakeHome });

    const config = JSON.parse(readFileSync(claudePath, 'utf-8'));
    expect(config.mcpServers.other).toEqual({ command: 'node', args: ['x.js'] });
    expect(config.mcpServers['openknowledge']).toEqual(CANONICAL);
  });

  it('reports action:failed for unsupported editors without throwing', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    const results = await writeUserMcpConfigs({ editors: ['claude-desktop'], home: fakeHome });

    expect(results[0].action).toBe('failed');
    expect(results[0].error).toMatch(/Claude Desktop is not available on linux/);
  });
});

describe('writeEditorMcpConfig — TOML fallback declines a present config', () => {
  let fakeHome: string;
  let testDir: string;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `toml-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    setTomlConfigEngineForTesting(createTomlConfigEngine(() => null));
  });

  afterEach(() => {
    setTomlConfigEngineForTesting(null);
    rmSync(testDir, { recursive: true, force: true });
  });

  it('declines a present config rather than the lossy whole-file write, byte-unchanged', () => {
    const path = EDITOR_TARGETS.codex.configPath('', fakeHome);
    mkdirSync(dirname(path), { recursive: true });
    const original =
      '# do not clobber my comments\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "node"\n';
    writeFileSync(path, original, 'utf-8');

    const result = writeEditorMcpConfig(
      EDITOR_TARGETS.codex,
      '',
      { skipAvailabilityCheck: true },
      fakeHome,
    );

    expect(result.action).toBe('declined');
    expect(result.declineReason).toBe('no-native-writer');
    expect(readFileSync(path, 'utf-8')).toBe(original);
    expect(readdirSync(dirname(path)).some((n) => n.includes('.broken-'))).toBe(false);
  });

  it('still creates OK’s entry into a blank config on the fallback (nothing to preserve)', () => {
    const path = EDITOR_TARGETS.codex.configPath('', fakeHome);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '   \n', 'utf-8');

    const result = writeEditorMcpConfig(
      EDITOR_TARGETS.codex,
      '',
      { skipAvailabilityCheck: true },
      fakeHome,
    );

    expect(result.action).toBe('written');
    const written = readFileSync(path, 'utf-8');
    expect(written).toContain('mcp_servers');
    expect(written).toContain('openknowledge');
  });
});

describe('writeEditorMcpConfig — a user config it cannot read', () => {
  let fakeHome: string;
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'unreadable-config-'));
    fakeHome = join(testDir, 'home');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it.each(['claude', 'codex', 'hermes'] as const)(
    'reports a %s config directory without changing its contents',
    (editorId) => {
      const configPath = EDITOR_TARGETS[editorId].configPath(testDir, fakeHome);
      mkdirSync(configPath, { recursive: true });
      const childPath = join(configPath, 'keep.txt');
      writeFileSync(childPath, 'keep this file');

      const result = writeEditorMcpConfig(
        EDITOR_TARGETS[editorId],
        testDir,
        { mode: 'published' },
        fakeHome,
      );

      expect(result).toMatchObject({ editorId, action: 'declined', declineReason: 'not-a-file' });
      expect(lstatSync(configPath).isDirectory()).toBe(true);
      expect(readFileSync(childPath, 'utf-8')).toBe('keep this file');
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['claude', '{"mcpServers":{}}\n'],
    ['codex', '[mcp_servers]\n'],
    ['hermes', 'mcp_servers: {}\n'],
  ] as const)(
    'reports unreadable %s config permissions without changing its bytes',
    (editorId, raw) => {
      const configPath = EDITOR_TARGETS[editorId].configPath(testDir, fakeHome);
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, raw);
      chmodSync(configPath, 0o000);
      try {
        const result = writeEditorMcpConfig(
          EDITOR_TARGETS[editorId],
          testDir,
          { mode: 'published' },
          fakeHome,
        );

        expect(result).toMatchObject({
          editorId,
          action: 'declined',
          declineReason: 'permission-denied',
        });
      } finally {
        chmodSync(configPath, 0o600);
      }
      expect(readFileSync(configPath, 'utf-8')).toBe(raw);
    },
  );
});

describe('readExistingMcpEntry (Pass 0 Major #13)', () => {
  let fakeHome: string;
  let testDir: string;
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `read-existing-mcp-entry-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('returns null when the editor config file is absent', () => {
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });

  it('returns null when configPath throws (platform-mismatched target)', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    expect(readExistingMcpEntry(EDITOR_TARGETS['claude-desktop'], '', fakeHome)).toBeNull();
  });

  it('returns null on invalid JSON (corrupt config)', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ this is not valid JSON', 'utf-8');
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });

  it('returns null on invalid TOML (corrupt Codex config)', () => {
    const path = resolveCodexConfigPath({ home: fakeHome, env: {} });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not = valid = toml = at = all', 'utf-8');
    expect(readExistingMcpEntry(EDITOR_TARGETS.codex, '', fakeHome)).toBeNull();
  });

  it('returns null when top-level mcpServers key is not an object (e.g. array)', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: ['not', 'an', 'object'] }), 'utf-8');
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });

  it('returns null when the server entry exists but is not an object', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { openknowledge: 'not-an-object' } }),
      'utf-8',
    );
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });

  it('returns the parsed entry when JSON config is well-formed', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    const entry = { command: 'npx', args: ['-y', '@inkeep/open-knowledge@latest', 'mcp'] };
    writeFileSync(path, JSON.stringify({ mcpServers: { openknowledge: entry } }), 'utf-8');
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual(entry);
  });

  it('returns the parsed entry when TOML config (Codex) is well-formed', () => {
    const path = resolveCodexConfigPath({ home: fakeHome, env: {} });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      '[mcp_servers."openknowledge"]\ncommand = "npx"\nargs = ["-y", "@inkeep/open-knowledge@latest", "mcp"]\n',
      'utf-8',
    );
    const result = readExistingMcpEntry(EDITOR_TARGETS.codex, '', fakeHome);
    expect(result).toEqual({
      command: 'npx',
      args: ['-y', '@inkeep/open-knowledge@latest', 'mcp'],
    });
  });

  it('returns null when config has the top-level key but no entry for our serverName', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { 'some-other-server': { command: 'foo' } } }),
      'utf-8',
    );
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });

  it('returns null when the file exists but is empty', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', 'utf-8');
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });
});

describe('classifyExistingMcpEntry', () => {
  let fakeHome: string;
  let testDir: string;
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `classify-mcp-entry-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('absent when the file does not exist', () => {
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'absent',
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an unreadable file as permission denied rather than malformed JSON',
    () => {
      const path = resolveCursorConfigPath({ home: fakeHome });
      mkdirSync(dirname(path), { recursive: true });
      const raw = '{"mcpServers":{}}';
      writeFileSync(path, raw);
      chmodSync(path, 0o000);
      try {
        expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
          kind: 'decline',
          reason: 'permission-denied',
        });
      } finally {
        chmodSync(path, 0o600);
      }
      expect(readFileSync(path, 'utf8')).toBe(raw);
    },
  );

  it('absent when configPath throws (platform-mismatched target)', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    expect(classifyExistingMcpEntry(EDITOR_TARGETS['claude-desktop'], '', fakeHome)).toEqual({
      kind: 'absent',
    });
  });

  it('absent (creatable) when the file is blank (zero bytes)', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'absent',
    });
  });

  it('absent (creatable) when the file is whitespace-only', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '   \n\n  \t  ', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'absent',
    });
  });

  it('decline with a bounded reason on invalid JSON — never a creatable kind, no raw contents', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ not valid JSON', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'decline',
      reason: 'unparseable',
    });
  });

  it('decline with a bounded reason on invalid TOML (Codex)', () => {
    const path = resolveCodexConfigPath({ home: fakeHome, env: {} });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not = valid = toml = at = all', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.codex, '', fakeHome)).toEqual({
      kind: 'decline',
      reason: 'unparseable',
    });
  });

  it.skipIf(!NATIVE_TOML_AVAILABLE)(
    'no-entry (not decline) on a valid Codex config with a 2^53+ integer',
    () => {
      const path = resolveCodexConfigPath({ home: fakeHome, env: {} });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        '# keep my comments\nmodel = "gpt-5"\n[mcp_servers.other]\ncommand = "node"\nstartup_timeout_ms = 9223372036854775807\n',
        'utf-8',
      );
      expect(classifyExistingMcpEntry(EDITOR_TARGETS.codex, '', fakeHome)).toEqual({
        kind: 'no-entry',
      });
    },
  );

  it('present on a valid Codex config with a microsecond datetime and OK entry', () => {
    const path = resolveCodexConfigPath({ home: fakeHome, env: {} });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      'last_seen = 2026-06-26T12:34:56.123456Z\n[mcp_servers."openknowledge"]\ncommand = "npx"\nargs = ["-y", "@inkeep/open-knowledge@latest", "mcp"]\n',
      'utf-8',
    );
    const result = classifyExistingMcpEntry(EDITOR_TARGETS.codex, '', fakeHome);
    expect(result.kind).toBe('present');
  });

  it('no-entry when JSON parses but has no mcpServers key', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1 }), 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'no-entry',
    });
  });

  it('no-entry when mcpServers exists but our serverName is absent', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { 'other-tool': { command: 'foo' } } }),
      'utf-8',
    );
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'no-entry',
    });
  });

  it('present with the parsed entry when our server entry exists', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    const entry = { command: 'npx', args: ['-y', '@inkeep/open-knowledge@latest', 'mcp'] };
    writeFileSync(path, JSON.stringify({ mcpServers: { openknowledge: entry } }), 'utf-8');
    const result = classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome);
    expect(result).toEqual({ kind: 'present', entry });
  });

  it('decline (not creatable-blank) on a half-written / truncated JSON config', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      '{\n  "mcpServers": {\n    "openknowledge": {\n      "command": "np',
      'utf-8',
    );
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome).kind).toBe('decline');
  });

  it('decline (not creatable-blank) on a half-written / truncated TOML config', () => {
    const path = resolveCodexConfigPath({ home: fakeHome, env: {} });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '[mcp_servers."openknowledge"]\ncommand = "np', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.codex, '', fakeHome).kind).toBe('decline');
  });

  it('leaves a declined config byte-unchanged — classify never modifies or renames it', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    const original = '{ "mcpServers": [ deliberately malformed\n';
    writeFileSync(path, original, 'utf-8');

    const result = classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome);

    expect(result.kind).toBe('decline');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf-8')).toBe(original);
    expect(readExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toBeNull();
  });

  it('no-entry on a JSONC config with // and block comments (not unparseable)', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{\n  // my servers\n  "other": { "command": "x" } /* keep */\n}', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'no-entry',
    });
  });

  it('present on a JSONC config whose comments and trailing commas surround our entry', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    const entry = { command: 'npx', args: ['-y', '@inkeep/open-knowledge@latest', 'mcp'] };
    writeFileSync(
      path,
      `{\n  // managed by ok\n  "mcpServers": {\n    "openknowledge": ${JSON.stringify(entry)}, // ours\n  },\n}`,
      'utf-8',
    );
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'present',
      entry,
    });
  });

  it('present on a config with a leading UTF-8 BOM (InvalidSymbol@0 is not corruption)', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    const entry = { command: 'npx', args: ['-y', '@inkeep/open-knowledge@latest', 'mcp'] };
    writeFileSync(
      path,
      `\uFEFF${JSON.stringify({ mcpServers: { openknowledge: entry } })}`,
      'utf-8',
    );
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'present',
      entry,
    });
  });

  it('decline (duplicate-container) when the mcpServers container appears twice', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      '{ "mcpServers": { "a": { "command": "x" } }, "mcpServers": { "b": { "command": "y" } } }',
      'utf-8',
    );
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'decline',
      reason: 'duplicate-container',
    });
  });

  it('duplicate-container is keyed to each harness container, not a hardcoded mcpServers', () => {
    const path = resolveOpenCodeConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ "mcp": { "a": {} }, "mcp": { "b": {} } }', 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.opencode, '', fakeHome)).toEqual({
      kind: 'decline',
      reason: 'duplicate-container',
    });
  });

  it('no-entry (not duplicate-container) when only an unrelated sibling key repeats', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      '{ "theme": "dark", "theme": "light", "mcpServers": { "other": {} } }',
      'utf-8',
    );
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'no-entry',
    });
  });

  it('decline (oversize) on a config past the size bound — gated before the parse, left byte-unchanged', () => {
    const path = resolveCursorConfigPath({ home: fakeHome });
    mkdirSync(dirname(path), { recursive: true });
    const oversized = `{ "mcpServers": {}, "_history": "${'x'.repeat(11 * 1024 * 1024)}" }`;
    writeFileSync(path, oversized, 'utf-8');
    expect(classifyExistingMcpEntry(EDITOR_TARGETS.cursor, '', fakeHome)).toEqual({
      kind: 'decline',
      reason: 'oversize',
    });
    expect(readFileSync(path, 'utf-8')).toBe(oversized);
  });
});

describe('consent bypass never fabricates its own detection evidence (PRD-8007)', () => {
  let fakeHome: string;
  let testDir: string;
  const originalPlatform = process.platform;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `mcp-fabricated-detection-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    fakeHome = join(testDir, 'homes', 'fakehome');
    mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    vi.stubEnv('CODEX_HOME', undefined);
    vi.stubEnv('COPILOT_HOME', undefined);
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    vi.unstubAllEnvs();
    rmSync(testDir, { recursive: true, force: true });
  });

  const SELF_PROBING = [
    ['cursor', resolveCursorConfigPath],
    ['codex', resolveCodexConfigPath],
    ['claude-desktop', resolveClaudeDesktopConfigPath],
    ['opencode', resolveOpenCodeConfigPath],
    ['copilot', resolveCopilotConfigPath],
  ] as const;

  for (const [editorId, resolvePath] of SELF_PROBING) {
    it(`${editorId}: an explicit tick on an absent tool writes nothing`, () => {
      const configPath = resolvePath({ home: fakeHome });
      expect(configPath).toBe(resolvePath({ home: fakeHome, env: {} }));
      expect(existsSync(dirname(configPath))).toBe(false);

      const result = writeEditorMcpConfig(
        EDITOR_TARGETS[editorId],
        '',
        { skipAvailabilityCheck: true },
        fakeHome,
      );

      expect(result.action).toBe('skipped-missing');
      expect(existsSync(dirname(configPath))).toBe(false);
      expect(detectInstalledEditors('', fakeHome)).not.toContain(editorId);
    });

    it(`${editorId}: the tick is still honoured once the tool is really there`, () => {
      const configPath = resolvePath({ home: fakeHome });
      expect(configPath).toBe(resolvePath({ home: fakeHome, env: {} }));
      mkdirSync(dirname(configPath), { recursive: true });

      const result = writeEditorMcpConfig(
        EDITOR_TARGETS[editorId],
        '',
        { skipAvailabilityCheck: true },
        fakeHome,
      );

      expect(result.action).toBe('written');
      expect(existsSync(configPath)).toBe(true);
    });
  }

  it('refuses when the probe is an ANCESTOR of the config dir, not just equal to it', () => {
    const probeRoot = join(fakeHome, '.synthetic-probe');
    const syntheticTarget = {
      ...EDITOR_TARGETS.cursor,
      id: 'synthetic' as (typeof EDITOR_TARGETS.cursor)['id'],
      configPath: () => join(probeRoot, 'config', 'mcp_config.json'),
      detectPath: () => probeRoot,
    };
    expect(existsSync(probeRoot)).toBe(false);

    const refused = writeEditorMcpConfig(
      syntheticTarget,
      '',
      { skipAvailabilityCheck: true },
      fakeHome,
    );

    expect(refused.action).toBe('skipped-missing');
    expect(existsSync(probeRoot)).toBe(false);

    mkdirSync(probeRoot, { recursive: true });
    const written = writeEditorMcpConfig(
      syntheticTarget,
      '',
      { skipAvailabilityCheck: true },
      fakeHome,
    );
    expect(written.action).toBe('written');
    expect(existsSync(join(probeRoot, 'config', 'mcp_config.json'))).toBe(true);
  });

  it('Claude Code keeps the bypass — its config sits beside the probe, not inside it', () => {
    const configPath = resolveClaudeCodeConfigPath({ home: fakeHome });
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);

    const result = writeEditorMcpConfig(
      EDITOR_TARGETS.claude,
      '',
      { skipAvailabilityCheck: true },
      fakeHome,
    );

    expect(result.action).toBe('written');
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);
  });

  it('the whole consent write leaves an empty home empty apart from Claude Code', async () => {
    const results: EditorMcpResult[] = await writeUserMcpConfigs({
      editors: ['claude', 'cursor', 'codex', 'claude-desktop', 'opencode', 'copilot'],
      home: fakeHome,
    });

    expect(results.filter((r) => r.action === 'written').map((r) => r.editorId)).toEqual([
      'claude',
    ]);
    expect(
      results
        .filter((r) => r.action === 'skipped-missing')
        .map((r) => r.editorId)
        .sort(),
    ).toEqual(['claude-desktop', 'codex', 'copilot', 'cursor', 'opencode']);
    expect(detectInstalledEditors('', fakeHome)).not.toContain('cursor');
    expect(detectInstalledEditors('', fakeHome)).not.toContain('codex');
  });
});
