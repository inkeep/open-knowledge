import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_SERVER_NAME } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import { readConfigProjects } from '../../../../test-support/vitest-configs.test-helper.ts';
import {
  EDITOR_TARGETS,
  resolveAppSupportPath,
  resolveCodexConfigPath,
  resolveCopilotConfigPath,
  resolveOpenCodeConfigPath,
  resolvePiAgentDirPath,
} from '../../src/commands/editors.ts';
import { writeEditorMcpConfig } from '../../src/commands/mcp-config-write.ts';
import { classifyExistingMcpEntry } from '../../src/commands/mcp-entry-classification.ts';
import { buildUninstallPlan, type RemovalOp, runRemoval } from '../../src/commands/removal-plan.ts';
import { cloudSkillRootDir } from '../../src/integrations/cloud-skill-roots.ts';
import { desktopUpdaterCacheDir } from '../../src/integrations/desktop-state.ts';
import { isolatedHomeEnvironment } from '../../vitest.config.ts';
import { TOOL_HOME_ENV_VARIABLES } from './tool-home-env.test-helper.ts';

const OPEN_KNOWLEDGE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CLI_PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SPAWNED_CHILD_DEADLINE_MS = 60_000;

const homes: string[] = [];

function fixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-cli-fixture-home-'));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function openCodeEntry(plan: ReturnType<typeof buildUninstallPlan>) {
  const op = plan.ops.find(
    (candidate): candidate is Extract<RemovalOp, { kind: 'mcp-entry' }> =>
      candidate.kind === 'mcp-entry' && candidate.editorId === 'opencode',
  );
  if (op === undefined) throw new Error('the uninstall plan names no OpenCode MCP entry');
  return op;
}

function uninstallPlanFor(home: string) {
  return buildUninstallPlan({
    home,
    platform: process.platform,
    host: 'github.com',
    lockDirs: [],
    markers: [],
    recentDeinitBrainRoots: [],
    purgeContent: false,
  });
}

interface SpawnedToolPaths {
  opencode: string;
  opencodeContent: string;
  codex: string;
  copilot: string;
  pi: string;
}

const READ_TOOL_PATHS = `
const { readFileSync } = await import('node:fs');
const editors = await import('./src/commands/editors.ts');
const opencode = editors.resolveOpenCodeConfigPath();
process.stdout.write(JSON.stringify({
  opencode,
  opencodeContent: readFileSync(opencode, 'utf8'),
  codex: editors.resolveCodexConfigPath(),
  copilot: editors.resolveCopilotConfigPath(),
  pi: editors.resolvePiAgentDirPath(),
}));
`;

async function spawnedToolPaths(home: string): Promise<SpawnedToolPaths> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--conditions=development', '--input-type=module', '-e', READ_TOOL_PATHS],
    {
      cwd: CLI_PACKAGE_ROOT,
      env: { ...process.env, HOME: home, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: SPAWNED_CHILD_DEADLINE_MS,
      killSignal: 'SIGKILL',
    },
  );
  try {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const [code, signal] = await once(child, 'close');
    expect({ code, signal }, stderr).toEqual({ code: 0, signal: null });
    return JSON.parse(stdout) as SpawnedToolPaths;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

describe('the CLI test process runs in an isolated home environment', () => {
  test('every CLI test project loads the isolation before its tests', async () => {
    const readings = await readConfigProjects(
      OPEN_KNOWLEDGE_ROOT,
      'packages/cli/vitest.config.ts',
      (options) => {
        const setupFiles = options.test?.setupFiles;
        if (setupFiles === undefined) return [];
        return (Array.isArray(setupFiles) ? setupFiles : [setupFiles]).map(String);
      },
    );
    expect(readings.length).toBeGreaterThan(0);
    const missing = readings
      .filter(
        (reading) =>
          reading.kind !== 'resolved' || !reading.values.includes(isolatedHomeEnvironment),
      )
      .map((reading) => reading.project);
    expect(missing).toEqual([]);
  });

  test('no tool home override reaches this process or a process it spawns', () => {
    for (const name of TOOL_HOME_ENV_VARIABLES) expect(process.env[name], name).toBeUndefined();
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `process.stdout.write(JSON.stringify(${JSON.stringify(TOOL_HOME_ENV_VARIABLES)}.map((name) => process.env[name] ?? null)))`,
      ],
      { encoding: 'utf8', timeout: SPAWNED_CHILD_DEADLINE_MS, killSignal: 'SIGKILL' },
    );
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(TOOL_HOME_ENV_VARIABLES.map(() => null));
  });

  test.skipIf(process.platform !== 'linux')(
    'on Linux, a test with no fixture home uses a temporary home distinct from the run home',
    () => {
      const home = process.env.HOME ?? '';
      expect(home.startsWith(tmpdir() + sep)).toBe(true);
      expect(homedir()).toBe(home);
      expect(home).not.toBe(userInfo().homedir);
      expect(resolveOpenCodeConfigPath()).toBe(join(home, '.config', 'opencode', 'opencode.json'));
    },
  );

  test('home-relative tool paths resolve under the home a test supplies', () => {
    const home = fixtureHome();
    expect(resolveOpenCodeConfigPath({ home, platformName: 'linux' })).toBe(
      posix.join(home, '.config', 'opencode', 'opencode.json'),
    );
    expect(resolveAppSupportPath({ home, platformName: 'linux' })).toBe(
      posix.join(home, '.config'),
    );
    expect(dirname(desktopUpdaterCacheDir({ home, platformName: 'linux' }))).toBe(
      posix.join(home, '.cache'),
    );
    expect(cloudSkillRootDir('user', home, '.config/opencode/skills')).toBe(
      join(home, '.config', 'opencode', 'skills'),
    );
    expect(cloudSkillRootDir('user', home, '.pi/agent/skills')).toBe(
      join(home, '.pi', 'agent', 'skills'),
    );
    expect(resolveCodexConfigPath({ home, platformName: 'linux' })).toBe(
      posix.join(home, '.codex', 'config.toml'),
    );
    expect(resolveCopilotConfigPath({ home, platformName: 'linux' })).toBe(
      posix.join(home, '.copilot', 'mcp-config.json'),
    );
    expect(resolvePiAgentDirPath({ home, platformName: 'linux' })).toBe(
      posix.join(home, '.pi', 'agent'),
    );
  });

  test.skipIf(process.platform === 'win32')(
    'two fixture homes in one worker each keep their own OpenCode config',
    () => {
      const first = fixtureHome();
      const second = fixtureHome();
      const firstPath = resolveOpenCodeConfigPath({ home: first });
      const secondPath = resolveOpenCodeConfigPath({ home: second });
      expect(firstPath).toBe(join(first, '.config', 'opencode', 'opencode.json'));
      expect(secondPath).toBe(join(second, '.config', 'opencode', 'opencode.json'));
      mkdirSync(dirname(firstPath), { recursive: true });
      mkdirSync(dirname(secondPath), { recursive: true });
      const duplicate = '{ "mcp": { "a": {} }, "mcp": { "b": {} } }';
      writeFileSync(secondPath, duplicate);

      const written = writeEditorMcpConfig(
        EDITOR_TARGETS.opencode,
        '',
        { skipAvailabilityCheck: true },
        first,
      );

      expect(written.action).toBe('written');
      expect(classifyExistingMcpEntry(EDITOR_TARGETS.opencode, '', first)).toMatchObject({
        kind: 'present',
      });
      expect(classifyExistingMcpEntry(EDITOR_TARGETS.opencode, '', second)).toEqual({
        kind: 'decline',
        reason: 'duplicate-container',
      });
      expect(readFileSync(secondPath, 'utf8')).toBe(duplicate);
      expect(JSON.parse(readFileSync(firstPath, 'utf8')).mcp).toHaveProperty(MCP_SERVER_NAME);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'two processes spawned at once with different homes each read their own tool configs',
    async () => {
      const fixtures = [fixtureHome(), fixtureHome()].map((home) => {
        const opencode = join(home, '.config', 'opencode', 'opencode.json');
        const content = JSON.stringify({ fixture: home });
        mkdirSync(dirname(opencode), { recursive: true });
        writeFileSync(opencode, content);
        return { home, opencode, content };
      });

      const observed = await Promise.all(fixtures.map(({ home }) => spawnedToolPaths(home)));

      expect(observed).toEqual(
        fixtures.map(({ home, opencode, content }) => ({
          opencode,
          opencodeContent: content,
          codex: join(home, '.codex', 'config.toml'),
          copilot: join(home, '.copilot', 'mcp-config.json'),
          pi: join(home, '.pi', 'agent'),
        })),
      );
    },
    2 * SPAWNED_CHILD_DEADLINE_MS,
  );

  test.skipIf(process.platform === 'win32')(
    'uninstall still refuses duplicate OpenKnowledge blocks in the OpenCode config under the supplied home',
    async () => {
      const home = fixtureHome();
      const opencode = openCodeEntry(uninstallPlanFor(home));
      expect(opencode.configPath).toBe(join(home, '.config', 'opencode', 'opencode.json'));
      const entry = JSON.stringify({ type: 'local', command: ['ok', 'mcp'], enabled: true });
      const block = `"mcp": { ${JSON.stringify(MCP_SERVER_NAME)}: ${entry} }`;
      const raw = `{ ${block}, ${block} }\n`;
      mkdirSync(dirname(opencode.configPath), { recursive: true });
      writeFileSync(opencode.configPath, raw);

      const outcome = await runRemoval({ scope: 'uninstall', ops: [opencode] });

      expect(outcome.removed).toEqual([]);
      expect(outcome.failed.map((result) => result.detail)).toEqual([
        expect.stringContaining('duplicate server configuration blocks'),
      ]);
      expect(readFileSync(opencode.configPath, 'utf8')).toBe(raw);
    },
  );
});
