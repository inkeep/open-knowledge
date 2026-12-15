import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { buildPiExtensionSource } from '../integrations/pi-extension.ts';
import {
  createTomlConfigEngine,
  getTomlConfigEngine,
  setTomlConfigEngineForTesting,
} from '../native/toml-config-engine.ts';
import {
  ALL_EDITOR_IDS,
  buildManagedServerEntry,
  EDITOR_TARGETS,
  type EditorId,
  type EditorMcpTarget,
  userMcpTarget,
} from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import { writeEditorMcpConfig } from './mcp-config-write.ts';
import { repairMcpConfigs } from './repair-mcp-configs.ts';

const TODAYS_UNIX_CHAIN = `# ok-mcp-v6
ok_try() { [ -f "$1" ] && [ -x "$1" ] && exec "$1" mcp; }
ok_try "$HOME/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh"
ok_try "/opt/OpenKnowledge/resources/cli/bin/ok.sh"
CLI_ON_PATH="$(command -v open-knowledge 2>/dev/null)" && ok_try "$CLI_ON_PATH"
echo "OpenKnowledge: no installed OpenKnowledge can serve your brains. Install or update OpenKnowledge, then restart your editor" >&2
exit 127`;

const TODAYS_ENTRY = { command: '/bin/sh', args: ['-l', '-c', TODAYS_UNIX_CHAIN] };
const SIBLING = { command: 'linear-mcp', args: ['--stdio'] };
const USER_ENV = { USER_TOKEN: 'keep-me' };

type EntryTarget = Extract<EditorMcpTarget, { format: 'json' | 'toml' | 'yaml' }>;

function entryTargets(): EntryTarget[] {
  return ALL_EDITOR_IDS.map((id) => userMcpTarget(id)).filter(
    (target): target is EntryTarget => target.format !== 'file',
  );
}

function servers(target: EntryTarget, raw: string): Record<string, Record<string, unknown>> {
  if (target.format === 'toml') {
    const engine = getTomlConfigEngine();
    if (engine.backend !== 'native') {
      throw new Error('the native toml_edit addon must be built to check Codex configs');
    }
    return engine.parseToObject(raw)[target.topLevelKey] as Record<string, Record<string, unknown>>;
  }
  const root =
    target.format === 'yaml'
      ? parseYaml(raw)
      : parseJsonc(raw, [], { allowTrailingComma: true, disallowComments: false });
  const top = root[target.topLevelKey];
  return target.serverMapSubKey === undefined ? top : top[target.serverMapSubKey];
}

function todaysConfig(target: EntryTarget): string {
  if (target.format === 'toml') {
    return `model = "gpt-5"

[mcp_servers.linear]
command = "linear-mcp"
args = ["--stdio"]

# OpenKnowledge, with my own settings
[mcp_servers.open-knowledge]
command = "/bin/sh"
args = ${JSON.stringify(TODAYS_ENTRY.args)}
cwd = "/srv/notes"
enabled = false

[mcp_servers.open-knowledge.env]
USER_TOKEN = "keep-me"

[mcp_servers.open-knowledge.tools.exec]
approval_mode = "approve"
`;
  }
  if (target.format === 'yaml') {
    return `mcp_servers:
  linear:
    command: linear-mcp
    args: [--stdio]
  open-knowledge:
    command: /bin/sh
    args: ${JSON.stringify(TODAYS_ENTRY.args)}
    env:
      USER_TOKEN: keep-me
    timeout: 30
`;
  }
  const ours =
    target.topLevelKey === 'mcp' && target.serverMapSubKey === undefined
      ? {
          type: 'local',
          enabled: false,
          command: ['/bin/sh', ...TODAYS_ENTRY.args],
          environment: USER_ENV,
        }
      : { ...TODAYS_ENTRY, env: USER_ENV, cwd: '/srv/notes', timeout: 30 };
  const map = { linear: SIBLING, 'open-knowledge': ours };
  const container = target.serverMapSubKey === undefined ? map : { [target.serverMapSubKey]: map };
  return `${JSON.stringify({ theme: 'dark', [target.topLevelKey]: container }, null, 2)}\n`;
}

function userKeysOf(target: EntryTarget): Record<string, unknown> {
  if (target.format === 'toml') {
    return {
      cwd: '/srv/notes',
      enabled: false,
      env: USER_ENV,
      tools: { exec: { approval_mode: 'approve' } },
    };
  }
  if (target.format === 'yaml') return { env: USER_ENV, timeout: 30 };
  if (target.topLevelKey === 'mcp' && target.serverMapSubKey === undefined) {
    return { enabled: false, environment: USER_ENV };
  }
  return { env: USER_ENV, cwd: '/srv/notes', timeout: 30 };
}

function managedKeysOf(entry: Record<string, unknown>): Record<string, unknown> {
  return Array.isArray(entry.command)
    ? { type: entry.type, command: entry.command }
    : { command: entry.command, args: entry.args };
}

describe('moving OpenKnowledge entries from the retired MCP server key', () => {
  let testDir: string;
  let home: string;
  let brainDir: string;
  const originalPlatform = process.platform;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `mcp-key-move-${process.pid}-${Math.random().toString(36).slice(2)}`,
    );
    home = join(testDir, 'home');
    brainDir = join(testDir, 'brain');
    mkdirSync(home, { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    setTomlConfigEngineForTesting(createTomlConfigEngine());
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    for (const name of [
      'APPDATA',
      'CODEX_HOME',
      'COPILOT_HOME',
      'PI_CODING_AGENT_DIR',
      'XDG_CONFIG_HOME',
    ]) {
      vi.stubEnv(name, undefined);
    }
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    setTomlConfigEngineForTesting(null);
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    rmSync(testDir, { recursive: true, force: true });
  });

  function seed(target: EditorMcpTarget, text: string, path = target.configPath('', home)): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  it.each(entryTargets().map((target) => [target.id, target] as const))(
    '%s: start moves the entry today wrote to openknowledge, keeping the user keys and siblings',
    (_id, target) => {
      const path = seed(target, todaysConfig(target));

      const first = repairMcpConfigs({ brainDir, home, logger: () => {} });

      expect(
        first.outcomes.find((o) => o.editorId === target.id && o.scope === 'user')?.outcome,
      ).toBe('repaired');
      const after = readFileSync(path, 'utf-8');
      const map = servers(target, after);
      expect(Object.keys(map).sort()).toEqual(['linear', 'openknowledge']);
      expect(map.linear).toEqual(SIBLING);
      const moved = map.openknowledge ?? {};
      expect(managedKeysOf(moved)).toEqual(managedKeysOf(target.buildEntry('', {})));
      expect(moved).toMatchObject(userKeysOf(target));

      const second = repairMcpConfigs({ brainDir, home, logger: () => {} });
      expect(
        second.outcomes.find((o) => o.editorId === target.id && o.scope === 'user')?.outcome,
      ).toBe('canonical');
      expect(readFileSync(path, 'utf-8')).toBe(after);
    },
  );

  it('keeps the comment and position of a moved Codex entry', () => {
    const target = entryTargets().find((candidate) => candidate.id === 'codex');
    if (target === undefined) throw new Error('codex target missing');
    const path = seed(target, todaysConfig(target));

    repairMcpConfigs({ brainDir, home, logger: () => {} });

    const after = readFileSync(path, 'utf-8');
    expect(after).toContain('# OpenKnowledge, with my own settings\n[mcp_servers.openknowledge]\n');
    expect(after).toContain('[mcp_servers.openknowledge.tools.exec]');
    expect(after).not.toContain('open-knowledge]');
    expect(after.indexOf('[mcp_servers.linear]')).toBeLessThan(
      after.indexOf('[mcp_servers.openknowledge]'),
    );
  });

  it('moves the project files a brain commits', () => {
    const projectPaths: Partial<Record<EditorId, string>> = {};
    for (const id of ['claude', 'cursor', 'codex', 'opencode'] as const) {
      const target = EDITOR_TARGETS[id] as EntryTarget;
      const projectPath = target.projectConfigPath?.(brainDir);
      if (projectPath === undefined) throw new Error(`${id} has no project config`);
      projectPaths[id] = seed(target, todaysConfig(target), projectPath);
    }

    repairMcpConfigs({ brainDir, home, logger: () => {} });

    for (const [id, path] of Object.entries(projectPaths)) {
      const target = EDITOR_TARGETS[id as EditorId] as EntryTarget;
      const map = servers(target, readFileSync(path, 'utf-8'));
      expect(Object.keys(map).sort()).toEqual(['linear', 'openknowledge']);
      expect(map.openknowledge).toMatchObject(userKeysOf(target));
    }
  });

  it('replaces the Pi bridge file the old name held', () => {
    const managed = EDITOR_TARGETS.pi.projectConfigPath(brainDir);
    const retired = join(dirname(managed), 'open-knowledge.ts');
    const todaysBridge = buildPiExtensionSource().replace(
      /^\/\/ ok-pi-bridge-v\d+/,
      '// ok-pi-bridge-v3',
    );
    seed(EDITOR_TARGETS.pi, todaysBridge, retired);

    const result = repairMcpConfigs({ brainDir, home, logger: () => {} });

    expect(result.outcomes.find((o) => o.editorId === 'pi' && o.scope === 'project')?.outcome).toBe(
      'repaired',
    );
    expect(existsSync(retired)).toBe(false);
    expect(readFileSync(managed, 'utf-8')).toBe(buildPiExtensionSource());
  });

  it('leaves a Pi extension of the old name that OpenKnowledge did not write', () => {
    const retired = join(
      dirname(EDITOR_TARGETS.pi.projectConfigPath(brainDir)),
      'open-knowledge.ts',
    );
    seed(EDITOR_TARGETS.pi, 'export default function myExtension() {}\n', retired);

    repairMcpConfigs({ brainDir, home, logger: () => {} });

    expect(readFileSync(retired, 'utf-8')).toBe('export default function myExtension() {}\n');
    expect(existsSync(EDITOR_TARGETS.pi.projectConfigPath(brainDir))).toBe(false);
  });

  it("keeps OpenKnowledge's old Pi bridge and the person's own file when the new name holds that file", () => {
    const managed = EDITOR_TARGETS.pi.projectConfigPath(brainDir);
    const retired = join(dirname(managed), 'open-knowledge.ts');
    seed(EDITOR_TARGETS.pi, buildPiExtensionSource(), retired);
    seed(EDITOR_TARGETS.pi, 'export default function mine() {}\n', managed);

    const result = repairMcpConfigs({ brainDir, home, logger: () => {} });

    expect(result.outcomes.find((o) => o.editorId === 'pi' && o.scope === 'project')?.outcome).toBe(
      'foreign',
    );
    expect(readFileSync(managed, 'utf-8')).toBe('export default function mine() {}\n');
    expect(readFileSync(retired, 'utf-8')).toBe(buildPiExtensionSource());
  });

  it('drops the old entry when the new key already holds OpenKnowledge, leaving one server', () => {
    const target = userMcpTarget('claude') as EntryTarget;
    const path = seed(
      target,
      JSON.stringify({
        mcpServers: { 'open-knowledge': TODAYS_ENTRY, openknowledge: buildManagedServerEntry() },
      }),
    );

    const result = repairMcpConfigs({ brainDir, home, logger: () => {} });

    expect(
      result.outcomes.find((o) => o.editorId === 'claude' && o.scope === 'user')?.outcome,
    ).toBe('repaired');
    const servers = JSON.parse(readFileSync(path, 'utf-8')).mcpServers;
    expect(Object.keys(servers)).toEqual(['openknowledge']);
    expect(servers.openknowledge).toEqual(buildManagedServerEntry());
  });

  it('leaves a file that repeats a server key untouched rather than guess which copy is meant', () => {
    const target = userMcpTarget('cursor') as EntryTarget;
    const foreign = JSON.stringify({ command: 'my-own-server' });
    const raw = `{\n  "mcpServers": {\n    "open-knowledge": ${foreign},\n    "open-knowledge": ${JSON.stringify(TODAYS_ENTRY)}\n  }\n}\n`;
    const path = seed(target, raw);

    repairMcpConfigs({ brainDir, home, logger: () => {} });
    expect(readFileSync(path, 'utf-8')).toBe(raw);

    expect(
      writeEditorMcpConfig(target, '', { mode: 'published', skipAvailabilityCheck: true }, home)
        .action,
    ).toBe('declined');
    expect(readFileSync(path, 'utf-8')).toBe(raw);
  });

  it('never moves or creates anything for an old-named entry that is not OpenKnowledge', () => {
    const target = userMcpTarget('cursor') as EntryTarget;
    const raw = `${JSON.stringify({ mcpServers: { 'open-knowledge': { command: 'my-own-server', args: ['--port', '9'] } } }, null, 2)}\n`;
    const path = seed(target, raw);

    const result = repairMcpConfigs({ brainDir, home, logger: () => {} });

    expect(
      result.outcomes.find((o) => o.editorId === 'cursor' && o.scope === 'user')?.outcome,
    ).toBe('no-entry');
    expect(readFileSync(path, 'utf-8')).toBe(raw);
  });

  it('connecting an editor moves the old entry instead of adding a second server', () => {
    const target = userMcpTarget('cursor') as EntryTarget;
    const path = seed(target, todaysConfig(target));

    const result = writeEditorMcpConfig(
      target,
      '',
      { mode: 'published', skipAvailabilityCheck: true },
      home,
    );

    expect(result.action).toBe('overwritten');
    const map = servers(target, readFileSync(path, 'utf-8'));
    expect(Object.keys(map).sort()).toEqual(['linear', 'openknowledge']);
    expect(map.openknowledge).toMatchObject(userKeysOf(target));
  });

  it('uninstall removes OpenKnowledge under both keys and keeps every other server', () => {
    for (const target of entryTargets()) {
      const original = todaysConfig(target);
      const withBoth =
        target.format === 'json'
          ? JSON.stringify(
              (() => {
                const root = JSON.parse(original);
                const map =
                  target.serverMapSubKey === undefined
                    ? root[target.topLevelKey]
                    : root[target.topLevelKey][target.serverMapSubKey];
                map.openknowledge = target.buildEntry('', {});
                return root;
              })(),
              null,
              2,
            )
          : original;
      const path = seed(target, withBoth);

      expect(removeOwnMcpEntry(target, '', home).kind).toBe('removed');

      expect(Object.keys(servers(target, readFileSync(path, 'utf-8')))).toEqual(['linear']);
    }
  });

  it('uninstall leaves an old-named entry OpenKnowledge did not write', () => {
    const target = userMcpTarget('claude') as EntryTarget;
    const raw = JSON.stringify({ mcpServers: { 'open-knowledge': { command: 'mine', args: [] } } });
    const path = seed(target, raw);

    expect(removeOwnMcpEntry(target, '', home).kind).toBe('left-foreign');
    expect(readFileSync(path, 'utf-8')).toBe(raw);
  });

  it("uninstall removes OpenKnowledge's old Pi bridge and keeps the person's own file at the new name", () => {
    const managed = EDITOR_TARGETS.pi.projectConfigPath(brainDir);
    const retired = join(dirname(managed), 'open-knowledge.ts');
    seed(EDITOR_TARGETS.pi, buildPiExtensionSource(), retired);
    seed(EDITOR_TARGETS.pi, 'export default function mine() {}\n', managed);

    expect(removeOwnMcpEntry(EDITOR_TARGETS.pi, brainDir, home, managed).kind).toBe('left-foreign');
    expect(existsSync(retired)).toBe(false);
    expect(readFileSync(managed, 'utf-8')).toBe('export default function mine() {}\n');
  });

  it('uninstall removes the Pi bridge file under the old name', () => {
    const managed = EDITOR_TARGETS.pi.projectConfigPath(brainDir);
    const retired = join(dirname(managed), 'open-knowledge.ts');
    seed(EDITOR_TARGETS.pi, buildPiExtensionSource(), retired);

    expect(removeOwnMcpEntry(EDITOR_TARGETS.pi, brainDir, home, managed).kind).toBe('removed');
    expect(existsSync(retired)).toBe(false);
    expect(existsSync(managed)).toBe(false);
  });
});
