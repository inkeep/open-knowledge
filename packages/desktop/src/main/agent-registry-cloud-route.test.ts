import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CENTRAL_SKILL_STORE_PATH_ID,
  DESKTOP_PRODUCTS,
  deriveConnectionStatus,
  type HostSnapshot,
  openKnowledgeSkillTextFor,
  type PlannedStep,
} from '@inkeep/openknowledge-core';
import { BUNDLE_SKILL_NAME } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  ALL_EDITOR_IDS,
  EDITOR_TARGETS,
  userMcpTarget,
} from '../../../cli/src/commands/editors.ts';
import { removeOwnMcpEntry } from '../../../cli/src/commands/mcp-config-removal.ts';
import {
  writeEditorMcpConfig,
  writeUserMcpConfigs,
} from '../../../cli/src/commands/mcp-config-write.ts';
import { cloudSkillDir } from '../../../cli/src/integrations/cloud-skill-roots.ts';
import { createCliProbeResolver } from '../../../cli/src/integrations/registry-probes.ts';
import { removeUserSkill, writeUserSkill } from '../../../cli/src/integrations/write-user-skill.ts';
import type { CliReachability } from '../shared/ipc-channels.ts';
import {
  type AgentRegistryWriterSurfaces,
  applyIntents,
  createDesktopStepExecutor,
} from './agent-registry-apply.ts';
import { collectDesktopHostSnapshot } from './agent-registry-probes.ts';
import { cliRouteEvidence } from './cli-reachability.ts';

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

const COPILOT_PROJECT_SKILL = 'copilot/skill/project/skill-bundle-copy';

let root: string;
let home: string;
let brainDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-desktop-cloud-route-')));
  home = join(root, 'home');
  brainDir = join(root, 'project');
  mkdirSync(home);
  mkdirSync(brainDir);
  for (const name of [
    'PI_CODING_AGENT_DIR',
    'CODEX_HOME',
    'COPILOT_HOME',
    'XDG_CONFIG_HOME',
    'APPDATA',
    'LOCALAPPDATA',
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', BUNDLED_SKILLS_DIR);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const BUNDLED_SKILLS_DIR = join(import.meta.dirname, '../../../server/assets/skills');

const CLOUD_WRITTEN_SKILL = openKnowledgeSkillTextFor(
  readFileSync(join(BUNDLED_SKILLS_DIR, 'discovery', 'SKILL.md'), 'utf8'),
  DESKTOP_PRODUCTS.cloud,
);

const EARLIER_CLOUD_SKILL =
  '---\nname: openknowledge\ndescription: Project access.\nmetadata:\n  openknowledge-channel: cloud\n---\nfixture\n';

function seedEarlierCloudCopy(skillsRoot: string, base = brainDir, name = 'openknowledge'): void {
  const dir = join(base, skillsRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), EARLIER_CLOUD_SKILL);
}

function cloudSnapshot(reachability: () => Promise<CliReachability>): Promise<HostSnapshot> {
  return collectDesktopHostSnapshot({
    resolve: createCliProbeResolver({
      cwd: brainDir,
      home,
      cliCommandEvidence: cliRouteEvidence(reachability),
    }),
    probeEditorPresence: async () => ({
      cliOnPath: { claude: true, codex: true, copilot: true, cursor: true, pi: true },
      schemeHandler: {},
    }),
  });
}

const statusOf = (
  agentId: 'claude' | 'codex' | 'copilot' | 'cursor' | 'pi',
  snapshot: HostSnapshot,
) => deriveConnectionStatus({ agentId, mode: 'external', snapshot });

function projectSurfaces(): AgentRegistryWriterSurfaces {
  const unused = () => {
    throw new Error('no user-level write belongs in this test');
  };
  return {
    global: {
      allEditorIds: [],
      writeUserMcpConfigs: unused,
      removeUserMcpEntry: unused,
      writeUserSkill: unused,
      userSkillPresentAnywhere: () => false,
      removeUserSkill: unused,
    },
    project: {
      projectConfigPath: (id, cwd) => EDITOR_TARGETS[id].projectConfigPath?.(cwd) ?? null,
      writeProjectMcpConfig: unused,
      removeProjectMcpEntry: unused,
    },
  };
}

describe('the Cloud terminal-command route on the desktop host', () => {
  test('asking for a Copilot project skill writes nothing', async () => {
    const reachable = async () => 'reachable' as const;

    const { report } = await applyIntents(
      { intents: [{ satisfierId: COPILOT_PROJECT_SKILL, desired: 'present' }] },
      {
        surfaces: projectSurfaces(),
        projectDir: brainDir,
        snapshot: () => cloudSnapshot(reachable),
      },
    );

    expect(report.actions).toEqual([]);
    expect(report.conflicts).toEqual([expect.objectContaining({ kind: 'unknown-satisfier' })]);
    expect(readdirSync(brainDir)).toEqual([]);
  });

  test('a reachable command plus a project copy is not connected', async () => {
    seedEarlierCloudCopy('.github/skills');
    expect(statusOf('copilot', await cloudSnapshot(async () => 'reachable'))).toBe('not-connected');
  });

  test('turning the terminal command off and on flips the status and writes nothing', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    seedEarlierCloudCopy('.agents/skills', home, BUNDLE_SKILL_NAME.discovery);
    const tree = () => [readdirSync(brainDir, { recursive: true }), readdirSync(home)];
    const before = tree();

    expect(statusOf('codex', await cloudSnapshot(async () => 'reachable'))).toBe('connected');
    expect(statusOf('codex', await cloudSnapshot(async () => 'not-reachable'))).toBe(
      'not-connected',
    );
    expect(statusOf('codex', await cloudSnapshot(async () => 'reachable'))).toBe('connected');
    expect(tree()).toEqual(before);
  });

  test('a consented OK Cloud global MCP entry stays connected with the command off, unrepaired', async () => {
    mkdirSync(join(home, '.codex'));
    const written = writeEditorMcpConfig(
      EDITOR_TARGETS.codex,
      brainDir,
      { mode: 'published', skipAvailabilityCheck: true },
      home,
    );
    expect(written.action).toBe('written');
    const bytes = readFileSync(EDITOR_TARGETS.codex.configPath(brainDir, home));

    expect(statusOf('codex', await cloudSnapshot(async () => 'not-reachable'))).toBe('connected');
    expect(readFileSync(EDITOR_TARGETS.codex.configPath(brainDir, home))).toEqual(bytes);
  });

  test('an outdated OK Cloud global MCP entry reads as needing repair, and one repair rewrites only it', async () => {
    mkdirSync(join(home, '.codex'));
    const configPath = EDITOR_TARGETS.codex.configPath(brainDir, home);
    expect(
      writeEditorMcpConfig(
        EDITOR_TARGETS.codex,
        brainDir,
        { mode: 'published', skipAvailabilityCheck: true },
        home,
      ).action,
    ).toBe('written');
    const current = readFileSync(configPath, 'utf8');
    const olderMarker = process.platform === 'win32' ? 'ok-mcp-cloud-win-v4' : 'ok-mcp-cloud-v5';
    const outdated = `[mcp_servers.other]\ncommand = "other-server"\n\n${current.replace(/ok-mcp-cloud(?:-win)?-v\d+/, olderMarker)}`;
    expect(outdated).toContain(olderMarker);
    expect(current).not.toContain(olderMarker);
    writeFileSync(configPath, outdated);
    const offline = () => cloudSnapshot(async () => 'not-reachable');
    const surfaces: AgentRegistryWriterSurfaces = {
      global: {
        ...projectSurfaces().global,
        allEditorIds: ['codex'],
        writeUserMcpConfigs: (opts) => writeUserMcpConfigs({ ...opts, home, replaceEntry: true }),
      },
      project: projectSurfaces().project,
    };

    const before = await offline();
    expect(before.probes.satisfiers['codex/mcp/user/config-entry']?.state).toBe('drifted');
    expect(statusOf('codex', before)).toBe('not-connected');
    expect(readFileSync(configPath, 'utf8')).toBe(outdated);

    const { report, snapshot } = await applyIntents(
      { intents: [{ satisfierId: 'codex/mcp/user/config-entry', desired: 'present' }] },
      { surfaces, projectDir: brainDir, snapshot: offline },
    );

    expect(report.actions.map((action) => [action.satisfierId, action.action])).toEqual([
      ['codex/mcp/user/config-entry', 'overwritten'],
    ]);
    const repaired = readFileSync(configPath, 'utf8');
    expect(repaired).toContain('[mcp_servers.other]\ncommand = "other-server"');
    expect(repaired).not.toContain(olderMarker);
    expect(repaired.replace(/^\[mcp_servers\.other\]\ncommand = "other-server"\n+/, '')).toBe(
      current,
    );
    expect(statusOf('codex', snapshot)).toBe('connected');
  });

  test('an unparseable Codex config is left byte-identical and Codex stays not set up', async () => {
    mkdirSync(join(home, '.codex'));
    const configPath = EDITOR_TARGETS.codex.configPath(brainDir, home);
    const broken = '[mcp_servers\nthis is = = not toml\n';
    writeFileSync(configPath, broken);
    const offline = () => cloudSnapshot(async () => 'not-reachable');
    const surfaces: AgentRegistryWriterSurfaces = {
      global: {
        ...projectSurfaces().global,
        allEditorIds: ['codex'],
        writeUserMcpConfigs: (opts) => writeUserMcpConfigs({ ...opts, home, replaceEntry: true }),
      },
      project: projectSurfaces().project,
    };

    const { report, snapshot } = await applyIntents(
      { intents: [{ satisfierId: 'codex/mcp/user/config-entry', desired: 'present' }] },
      { surfaces, projectDir: brainDir, snapshot: offline },
    );

    expect(report.actions.map((action) => [action.action, action.errorId])).toEqual([
      ['declined', 'write-declined'],
    ]);
    expect(readFileSync(configPath, 'utf8')).toBe(broken);
    expect(statusOf('codex', snapshot)).toBe('not-connected');
  });

  test('one snapshot holds one answer for the machine-wide command', async () => {
    const answers: CliReachability[] = ['reachable', 'not-reachable'];
    let next = 0;
    const flapping = async () => answers[next++ % answers.length] as CliReachability;

    const { probes } = await cloudSnapshot(flapping);
    const cliStates = Object.entries(probes.satisfiers)
      .filter(([id]) => id.includes('/cli/'))
      .map(([, probe]) => probe?.state);

    expect(cliStates.length).toBeGreaterThan(1);
    expect(new Set(cliStates)).toEqual(new Set(['satisfied']));
  });
});

test('a Stable openknowledge MCP entry is never counted, changed or removed by the Cloud app', async () => {
  mkdirSync(join(home, '.claude'));
  const configPath = EDITOR_TARGETS.claude.configPath(brainDir, home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', '');
  expect(
    writeEditorMcpConfig(
      EDITOR_TARGETS.claude,
      brainDir,
      { mode: 'published', skipAvailabilityCheck: true },
      home,
    ).action,
  ).toBe('written');
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const servers = () =>
    (JSON.parse(readFileSync(configPath, 'utf8')) as { mcpServers: Record<string, unknown> })
      .mcpServers;
  const stable = servers()['openknowledge'];
  expect(stable).toBeDefined();
  const offline = () => cloudSnapshot(async () => 'not-reachable');
  const surfaces: AgentRegistryWriterSurfaces = {
    global: {
      ...projectSurfaces().global,
      allEditorIds: ['claude'],
      writeUserMcpConfigs: (opts) => writeUserMcpConfigs({ ...opts, home, replaceEntry: true }),
      removeUserMcpEntry: (id) => removeOwnMcpEntry(EDITOR_TARGETS[id], '', home),
    },
    project: projectSurfaces().project,
  };
  const apply = (desired: 'present' | 'absent') =>
    applyIntents(
      { intents: [{ satisfierId: 'claude/mcp/user/config-entry', desired }] },
      { surfaces, projectDir: brainDir, snapshot: offline },
    );

  expect(statusOf('claude', await offline())).toBe('not-connected');

  const added = await apply('present');
  expect(added.report.actions.map((action) => action.action)).toEqual(['written']);
  expect(Object.keys(servers()).sort()).toEqual(['openknowledge', 'openknowledge-cloud']);
  expect(servers()['openknowledge']).toEqual(stable);
  expect(statusOf('claude', added.snapshot)).toBe('connected');

  const removed = await apply('absent');
  expect(removed.report.actions.map((action) => action.action)).toEqual(['removed']);
  expect(servers()).toEqual({ openknowledge: stable });
  expect(statusOf('claude', removed.snapshot)).toBe('not-connected');
});

describe("Pi's native global MCP from Settings on the Cloud desktop", () => {
  const PI_USER_MCP = 'pi/mcp/user/config-entry';
  const NOTES = { command: 'uvx', args: ['notes-server'] };
  const piMcpPath = () => join(home, '.pi', 'agent', 'mcp.json');

  function userMcpSurfaces(): AgentRegistryWriterSurfaces {
    const surfaces = projectSurfaces();
    return {
      ...surfaces,
      global: {
        ...surfaces.global,
        allEditorIds: ALL_EDITOR_IDS.filter((id) => userMcpTarget(id, 'cloud').scope === 'global'),
        writeUserMcpConfigs: (opts) => writeUserMcpConfigs({ ...opts, home, replaceEntry: true }),
        removeUserMcpEntry: (id) => removeOwnMcpEntry(userMcpTarget(id, 'cloud'), '', home),
      },
    };
  }

  const apply = (desired: 'present' | 'absent') =>
    applyIntents(
      { intents: [{ satisfierId: PI_USER_MCP, desired }] },
      {
        surfaces: userMcpSurfaces(),
        projectDir: brainDir,
        snapshot: () => cloudSnapshot(async () => 'not-reachable'),
      },
    );

  test('adding it connects Pi, and removing it takes out only its own server', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(piMcpPath(), JSON.stringify({ mcpServers: { notes: NOTES } }));

    const added = await apply('present');

    expect(added.report.conflicts).toEqual([]);
    expect(added.report.actions.map((action) => [action.satisfierId, action.action])).toEqual([
      [PI_USER_MCP, 'written'],
    ]);
    const servers = JSON.parse(readFileSync(piMcpPath(), 'utf8')).mcpServers;
    expect(Object.keys(servers)).toEqual(['notes', 'openknowledge-cloud']);
    expect(statusOf('pi', added.snapshot)).toBe('connected');
    expect(existsSync(join(brainDir, '.pi'))).toBe(false);

    const removed = await apply('absent');

    expect(removed.report.actions.map((action) => [action.satisfierId, action.action])).toEqual([
      [PI_USER_MCP, 'removed'],
    ]);
    expect(JSON.parse(readFileSync(piMcpPath(), 'utf8'))).toEqual({ mcpServers: { notes: NOTES } });
    expect(statusOf('pi', removed.snapshot)).toBe('not-connected');
  });
});

describe("a discovery skill Cursor reads through Claude Code's user folder", () => {
  const cursor = 'cursor/skill/user/skill-bundle-copy';
  const claude = 'claude/skill/user/skill-bundle-copy';

  test.each([false, true])(
    'refuses a single-tool removal and removes the shared copy only after both consent, foreign copy %s',
    async (foreign) => {
      const folder = join(home, '.claude/skills/openknowledge');
      const skill = join(folder, 'SKILL.md');
      const text = CLOUD_WRITTEN_SKILL;
      mkdirSync(folder, { recursive: true });
      mkdirSync(join(home, '.cursor'), { recursive: true });
      writeFileSync(skill, text);
      const foreignSkill = join(home, '.cursor/skills/openknowledge/SKILL.md');
      if (foreign) {
        mkdirSync(join(home, '.cursor/skills/openknowledge'), { recursive: true });
        writeFileSync(foreignSkill, '---\nname: openknowledge\n---\nuser copy\n');
      }
      const surfaces = projectSurfaces();
      const options = {
        surfaces: {
          ...surfaces,
          global: {
            ...surfaces.global,
            removeUserSkill: (id: Parameters<typeof removeUserSkill>[0]) =>
              removeUserSkill(id, home),
          },
        },
        projectDir: brainDir,
        snapshot: () => cloudSnapshot(async () => 'reachable'),
      };
      const before = await options.snapshot();
      expect(before.probes.satisfiers[cursor]).toMatchObject({ state: 'satisfied' });

      const refused = await applyIntents(
        { intents: [{ satisfierId: cursor, desired: 'absent' }] },
        options,
      );

      expect(refused.report.actions).toEqual([]);
      expect(refused.report.conflicts).toEqual([
        expect.objectContaining({ kind: 'unresolved-shared-copy', satisfierIds: [cursor, claude] }),
      ]);
      expect(readFileSync(skill, 'utf8')).toBe(text);

      const ownerRefused = await applyIntents(
        { intents: [{ satisfierId: claude, desired: 'absent' }] },
        options,
      );

      expect(ownerRefused.report.actions).toEqual([]);
      expect(ownerRefused.report.conflicts).toEqual([
        expect.objectContaining({ kind: 'unresolved-shared-copy', satisfierIds: [claude, cursor] }),
      ]);
      expect(readFileSync(skill, 'utf8')).toBe(text);

      const removed = await applyIntents(
        {
          intents: [
            { satisfierId: cursor, desired: 'absent' },
            { satisfierId: claude, desired: 'absent' },
          ],
        },
        options,
      );

      expect(removed.report.conflicts).toEqual([]);
      expect(removed.report.actions.map(({ action }) => action)).toEqual([
        foreign ? 'skipped_foreign' : 'no_op',
        'removed',
      ]);
      expect(existsSync(folder)).toBe(false);
      expect(removed.snapshot.probes.satisfiers[claude]).toMatchObject({ state: 'absent' });
      expect(removed.snapshot.probes.satisfiers[cursor]).toMatchObject({
        state: foreign ? 'foreign' : 'absent',
      });
      if (foreign)
        expect(readFileSync(foreignSkill, 'utf8')).toBe(
          '---\nname: openknowledge\n---\nuser copy\n',
        );
    },
  );

  test('removes Claude discovery without involving Cursor when Cursor reads its own copy', async () => {
    const text = CLOUD_WRITTEN_SKILL;
    const claudeFolder = join(home, '.claude/skills/openknowledge');
    const cursorFolder = join(home, '.cursor/skills/openknowledge');
    for (const folder of [claudeFolder, cursorFolder]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'SKILL.md'), text);
    }
    const surfaces = projectSurfaces();
    const removed = await applyIntents(
      { intents: [{ satisfierId: claude, desired: 'absent' }] },
      {
        surfaces: {
          ...surfaces,
          global: {
            ...surfaces.global,
            removeUserSkill: (id: Parameters<typeof removeUserSkill>[0]) =>
              removeUserSkill(id, home),
          },
        },
        projectDir: brainDir,
        snapshot: () => cloudSnapshot(async () => 'reachable'),
      },
    );

    expect(removed.report.conflicts).toEqual([]);
    expect(removed.report.actions.map(({ action }) => action)).toEqual(['removed']);
    expect(existsSync(claudeFolder)).toBe(false);
    expect(readFileSync(join(cursorFolder, 'SKILL.md'), 'utf8')).toBe(text);
    expect(removed.snapshot.probes.satisfiers[cursor]).toMatchObject({ state: 'satisfied' });
  });
});

describe("OpenClaw's skill from Connect on the desktop", () => {
  const openclaw = 'openclaw/skill/user/central-store-copy';

  function openclawOptions() {
    const surfaces = projectSurfaces();
    return {
      surfaces: {
        ...surfaces,
        global: {
          ...surfaces.global,
          writeUserSkill: (id: Parameters<typeof writeUserSkill>[0]) => writeUserSkill(id, home),
          removeUserSkill: (id: Parameters<typeof removeUserSkill>[0]) => removeUserSkill(id, home),
        },
      },
      projectDir: brainDir,
      snapshot: () =>
        collectDesktopHostSnapshot({
          resolve: createCliProbeResolver({ cwd: brainDir, home }),
          probeEditorPresence: async () => ({ cliOnPath: { openclaw: true }, schemeHandler: {} }),
        }),
    };
  }

  const skillPath = () =>
    join(cloudSkillDir('user', 'openclaw', home, BUNDLE_SKILL_NAME.discovery) ?? '', 'SKILL.md');

  test('adding it writes the skill to the folder OpenClaw reads and reads back satisfied', async () => {
    mkdirSync(join(home, '.openclaw'), { recursive: true });

    const { report, snapshot } = await applyIntents(
      { intents: [{ satisfierId: openclaw, desired: 'present' }] },
      openclawOptions(),
    );

    expect(report.actions.map(({ satisfierId, action }) => [satisfierId, action])).toEqual([
      [openclaw, 'written'],
    ]);
    expect(skillPath()).toBe(join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'));
    expect(readFileSync(skillPath(), 'utf8')).toMatch(/^name: openknowledge$/m);
    expect(snapshot.probes.satisfiers[openclaw]).toMatchObject({ state: 'satisfied' });
  });

  test('a removal step leaves an openknowledge folder OpenKnowledge did not write alone', async () => {
    mkdirSync(join(home, '.openclaw'), { recursive: true });
    const foreign = '---\nname: openknowledge\n---\nmy own notes\n';
    mkdirSync(join(skillPath(), '..'), { recursive: true });
    writeFileSync(skillPath(), foreign);
    const execute = createDesktopStepExecutor({
      surfaces: openclawOptions().surfaces,
      projectDir: brainDir,
      logger: { warn: vi.fn() },
    });

    const outcome = await execute({
      satisfierId: openclaw,
      agentId: 'openclaw',
      piece: 'skill',
      scope: 'user',
      kind: 'central-store-copy',
      pathId: CENTRAL_SKILL_STORE_PATH_ID,
      desired: 'absent',
    } as PlannedStep);

    expect(outcome).toEqual({ action: 'skipped_foreign', errorId: 'foreign-artifact' });
    expect(readFileSync(skillPath(), 'utf8')).toBe(foreign);
  });
});
