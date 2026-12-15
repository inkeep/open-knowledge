import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ApplyReport,
  buildConnectionsView,
  CENTRAL_SKILL_STORE_PATH_ID,
  executePlan,
  type IntentDesire,
  type PlannedStep,
  planIntents,
  type SatisfierId,
} from '@inkeep/openknowledge-core';
import { BUNDLE_SKILL_NAME, loggerFactory, logsCurrentPath } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EDITOR_TARGETS } from '../commands/editors.ts';
import { ensurePiBridge, probePiBridgeState } from '../commands/pi-acp-bridge.ts';
import { cloudSkillDir } from './cloud-skill-roots.ts';
import { type CliWriteContext, createCliStepExecutor } from './registry-apply.ts';
import { collectCliHostSnapshot } from './registry-probes.ts';

let root: string;
let ctx: CliWriteContext;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-registry-apply-')));
  mkdirSync(join(root, 'project'), { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  ctx = { cwd: join(root, 'project'), home: join(root, 'home') };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(intents: Array<{ satisfierId: string; desired: IntentDesire }>) {
  const before = await collectCliHostSnapshot(ctx);
  const view = buildConnectionsView({ probes: before.probes, detection: before.detection });
  const plan = planIntents(
    intents.map((intent) => ({
      satisfierId: intent.satisfierId as SatisfierId,
      desired: intent.desired,
    })),
    view,
  );
  return await executePlan(plan, createCliStepExecutor(ctx));
}

function actionFor(report: ApplyReport, satisfierId: string) {
  return report.actions.find((action) => action.satisfierId === satisfierId);
}

async function stateOf(satisfierId: string) {
  const { probes } = await collectCliHostSnapshot(ctx);
  return probes.satisfiers[satisfierId as SatisfierId]?.state;
}

const projectMcpPath = () => join(ctx.cwd, '.mcp.json');

it('leaves a CLI command step unwritten', async () => {
  const step = {
    satisfierId: 'claude/cli/user/cli-route',
    agentId: 'claude',
    piece: 'cli',
    scope: 'user',
    kind: 'cli-route',
    pathId: 'agent-cli-command:claude',
    desired: 'present',
  } as PlannedStep;
  expect(await createCliStepExecutor(ctx)(step)).toEqual({
    action: 'skipped_unsupported',
    errorId: 'no-writer',
  });
  expect(
    await createCliStepExecutor(ctx)({ ...step, pathId: 'editor-user-config:claude' }),
  ).toEqual({ action: 'skipped_unsupported', errorId: 'no-writer' });
});

it.each(['kept-shared', 'kept-unowned'] as const)(
  'logs why a successful Pi removal left %s trust',
  async (trust) => {
    loggerFactory.configure({
      pinoConfig: { options: { level: 'warn' }, fileSink: { projectDir: root } },
    });
    const home = join(root, 'home');
    const trustPath = join(home, '.pi', 'agent', 'trust.json');
    const prompts = join(ctx.cwd, '.pi', 'prompts');
    try {
      if (trust === 'kept-unowned') {
        mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
        writeFileSync(trustPath, JSON.stringify({ [ctx.cwd]: true }));
      }
      await ensurePiBridge(ctx.cwd, { mode: 'published' }, home);
      if (trust === 'kept-shared') mkdirSync(prompts);
      const before = readFileSync(trustPath, 'utf8');
      const report = await run([{ satisfierId: 'pi/mcp/project/managed-file', desired: 'absent' }]);
      expect(actionFor(report, 'pi/mcp/project/managed-file')?.action).toBe('removed');
      await loggerFactory.flushAllFileSinks();
      const entries = readFileSync(logsCurrentPath(root), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(entries).toContainEqual(
        expect.objectContaining({
          msg: 'MCP config removal retained Pi folder trust',
          editor: 'pi',
          trust,
          trustDetail: expect.stringContaining(
            trust === 'kept-shared' ? prompts : 'no OpenKnowledge ownership record',
          ),
        }),
      );
      expect(readFileSync(trustPath, 'utf8')).toBe(before);
    } finally {
      loggerFactory.reset();
    }
  },
);

it('removes Pi trust from the configured agent directory without changing other grants', async () => {
  const home = join(root, 'home');
  const agentDir = join(root, 'custom-pi');
  const trustPath = join(agentDir, 'trust.json');
  const defaultTrustPath = join(home, '.pi', 'agent', 'trust.json');
  const unrelated = join(root, 'other-project');
  const defaultTrust = `${JSON.stringify({ [ctx.cwd]: true })}\n`;
  ctx = { ...ctx, env: { PI_CODING_AGENT_DIR: agentDir } };
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
  writeFileSync(defaultTrustPath, defaultTrust);
  writeFileSync(trustPath, JSON.stringify({ [unrelated]: true }));
  await ensurePiBridge(ctx.cwd, { mode: 'published' }, ctx.home, ctx.env);

  const report = await run([{ satisfierId: 'pi/mcp/project/managed-file', desired: 'absent' }]);

  expect(actionFor(report, 'pi/mcp/project/managed-file')?.action).toBe('removed');
  expect(existsSync(join(ctx.cwd, '.pi', 'extensions', 'openknowledge.ts'))).toBe(false);
  expect(JSON.parse(readFileSync(trustPath, 'utf8'))).toEqual({ [unrelated]: true });
  expect(readFileSync(defaultTrustPath, 'utf8')).toBe(defaultTrust);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'logs the reason for a failed Pi removal and preserves its bridge and trust for retry',
  async () => {
    loggerFactory.configure({
      pinoConfig: {
        options: { level: 'warn' },
        fileSink: { projectDir: root },
      },
    });
    const extensions = join(ctx.cwd, '.pi', 'extensions');
    const bridgePath = join(extensions, 'openknowledge.ts');
    const trustPath = join(root, 'home', '.pi', 'agent', 'trust.json');
    try {
      await ensurePiBridge(ctx.cwd, { mode: 'published' }, ctx.home);
      const bridge = readFileSync(bridgePath, 'utf8');
      const trust = readFileSync(trustPath, 'utf8');
      chmodSync(extensions, 0o111);
      const report = await run([{ satisfierId: 'pi/mcp/project/managed-file', desired: 'absent' }]);
      expect(actionFor(report, 'pi/mcp/project/managed-file')).toMatchObject({
        action: 'failed',
        errorId: 'write-failed',
      });
      await loggerFactory.flushAllFileSinks();
      const logs = readFileSync(logsCurrentPath(root), 'utf8');
      expect(logs).toContain('MCP config removal failed');
      expect(logs).toContain('kept-unverified');
      expect(logs).toContain('Could not inspect Pi project resources');
      expect(logs).toContain('bridge file was left untouched');
      expect(logs).toContain(bridgePath);
      expect(readFileSync(bridgePath, 'utf8')).toBe(bridge);
      expect(readFileSync(trustPath, 'utf8')).toBe(trust);
      chmodSync(extensions, 0o755);
      const retry = await run([{ satisfierId: 'pi/mcp/project/managed-file', desired: 'absent' }]);
      expect(actionFor(retry, 'pi/mcp/project/managed-file')?.action).toBe('removed');
      expect(existsSync(bridgePath)).toBe(false);
      expect(probePiBridgeState(ctx.cwd, ctx.home).trust).toBe('untrusted');
    } finally {
      chmodSync(extensions, 0o755);
      loggerFactory.reset();
    }
  },
);

describe('a Beta Pi bridge', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is written beside a Stable bridge without touching it, and only its own file reads back satisfied', async () => {
    const stablePath = join(ctx.cwd, '.pi', 'extensions', 'openknowledge.ts');
    const betaPath = join(ctx.cwd, '.pi', 'extensions', 'openknowledge-beta.ts');
    await run([{ satisfierId: 'pi/mcp/project/managed-file', desired: 'present' }]);
    const stableBytes = readFileSync(stablePath, 'utf-8');

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(await stateOf('pi/mcp/project/managed-file')).not.toBe('satisfied');
    const report = await run([{ satisfierId: 'pi/mcp/project/managed-file', desired: 'present' }]);

    expect(actionFor(report, 'pi/mcp/project/managed-file')?.action).toBe('written');
    expect(readFileSync(stablePath, 'utf-8')).toBe(stableBytes);
    expect(readFileSync(betaPath, 'utf-8').split('\n')[0]).toBe('// ok-pi-bridge-beta-v4');
    expect(await stateOf('pi/mcp/project/managed-file')).toBe('satisfied');
  });
});

describe('a project MCP artifact', () => {
  it('is written by the same primitive a single toggle uses, and reads back satisfied', async () => {
    const report = await run([
      { satisfierId: 'claude/mcp/project/config-entry', desired: 'present' },
    ]);

    expect(actionFor(report, 'claude/mcp/project/config-entry')?.action).toBe('written');
    expect(existsSync(projectMcpPath())).toBe(true);
    expect(await stateOf('claude/mcp/project/config-entry')).toBe('satisfied');
  });

  it('is removed when the batch names every agent that reads it', async () => {
    await run([{ satisfierId: 'claude/mcp/project/config-entry', desired: 'present' }]);

    const report = await run([
      { satisfierId: 'claude/mcp/project/config-entry', desired: 'absent' },
      { satisfierId: 'copilot/mcp/project/config-entry', desired: 'absent' },
    ]);

    expect(actionFor(report, 'claude/mcp/project/config-entry')?.action).toBe('removed');
    expect(await stateOf('claude/mcp/project/config-entry')).toBe('absent');
  });

  it('reclaims a squatted server name exactly as a single toggle does', async () => {
    writeFileSync(
      projectMcpPath(),
      JSON.stringify({
        mcpServers: { [EDITOR_TARGETS.claude.serverName(ctx.cwd)]: { command: 'not-ours' } },
      }),
    );

    const report = await run([
      { satisfierId: 'claude/mcp/project/config-entry', desired: 'present' },
    ]);

    expect(actionFor(report, 'claude/mcp/project/config-entry')?.action).toBe('overwritten');
    expect(readFileSync(projectMcpPath(), 'utf8')).not.toContain('not-ours');
    expect(await stateOf('claude/mcp/project/config-entry')).toBe('satisfied');
  });
});

describe('an artifact two agents share', () => {
  it('lands in the file its owner writes, not in a file named after the asking agent', async () => {
    const report = await run([
      { satisfierId: 'copilot/mcp/project/config-entry', desired: 'present' },
    ]);

    expect(actionFor(report, 'copilot/mcp/project/config-entry')?.action).toBe('written');
    expect(existsSync(projectMcpPath())).toBe(true);
    expect(await stateOf('claude/mcp/project/config-entry')).toBe('satisfied');
  });
});

describe('a user-global MCP artifact', () => {
  it('is written under the home the caller named', async () => {
    const report = await run([{ satisfierId: 'claude/mcp/user/config-entry', desired: 'present' }]);

    expect(actionFor(report, 'claude/mcp/user/config-entry')?.action).toBe('written');
    expect(await stateOf('claude/mcp/user/config-entry')).toBe('satisfied');
  });

  it("writes Pi's one entry per computer when Pi is installed", async () => {
    mkdirSync(join(root, 'home', '.pi', 'agent'), { recursive: true });
    const report = await run([{ satisfierId: 'pi/mcp/user/config-entry', desired: 'present' }]);

    expect(actionFor(report, 'pi/mcp/user/config-entry')?.action).toBe('written');
    expect(await stateOf('pi/mcp/user/config-entry')).toBe('satisfied');
  });
});

describe('a project skill bundle', () => {
  it('is refused, because no product writes one', async () => {
    const report = await run([
      { satisfierId: 'claude/skill/project/skill-bundle-copy', desired: 'present' },
    ]);

    expect(report.actions).toEqual([]);
    expect(report.conflicts).toMatchObject([
      { kind: 'unknown-satisfier', satisfierIds: ['claude/skill/project/skill-bundle-copy'] },
    ]);
  });
});

describe('the user-global discovery bundle', () => {
  it('installs into ONE agent and leaves the others alone', async () => {
    const home = join(root, 'home');
    mkdirSync(join(home, '.copilot'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    await run([{ satisfierId: 'claude/skill/user/skill-bundle-copy', desired: 'present' }]);
    const claudeSkillMd = join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md');
    expect(existsSync(claudeSkillMd)).toBe(true);
    const claudeBytesBefore = readFileSync(claudeSkillMd, 'utf8');

    const report = await run([
      { satisfierId: 'copilot/skill/user/skill-bundle-copy', desired: 'present' },
    ]);

    expect(actionFor(report, 'copilot/skill/user/skill-bundle-copy')?.action).toBe('written');
    expect(existsSync(join(home, '.copilot', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
    expect(readFileSync(claudeSkillMd, 'utf8')).toBe(claudeBytesBefore);
  });

  it('declines an agent whose host dir does not exist rather than creating it', async () => {
    const home = join(root, 'home');
    expect(existsSync(join(home, '.codex'))).toBe(false);

    const report = await run([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'present' },
    ]);

    expect(actionFor(report, 'codex/skill/user/skill-bundle-copy')).toBeUndefined();
    expect(report.conflicts).toEqual([
      expect.objectContaining({
        kind: 'blocked-satisfier',
        satisfierIds: ['codex/skill/user/skill-bundle-copy'],
        blockedReason: 'structural-na',
      }),
    ]);
    expect(existsSync(join(home, '.codex'))).toBe(false);
  });

  it('installs once the agent host dir exists', async () => {
    const home = join(root, 'home');
    mkdirSync(join(home, '.codex'), { recursive: true });

    await run([{ satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'present' }]);

    expect(existsSync(join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
  });

  it('removes one agent without touching a peer', async () => {
    const home = join(root, 'home');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    await run([
      { satisfierId: 'cursor/skill/user/skill-bundle-copy', desired: 'present' },
      { satisfierId: 'claude/skill/user/skill-bundle-copy', desired: 'present' },
    ]);

    const report = await run([
      { satisfierId: 'cursor/skill/user/skill-bundle-copy', desired: 'absent' },
    ]);

    expect(actionFor(report, 'cursor/skill/user/skill-bundle-copy')?.action).toBe('removed');
    expect(existsSync(join(home, '.cursor', 'skills', 'openknowledge'))).toBe(false);
    expect(existsSync(join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
  });

  it('refuses a removal that would take a copy another agent reads, and names the peer', async () => {
    const home = join(root, 'home');
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.openclaw'), { recursive: true });
    await run([{ satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'present' }]);
    const shared = join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md');
    expect(existsSync(shared)).toBe(true);

    const report = await run([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
    ]);

    expect(actionFor(report, 'codex/skill/user/skill-bundle-copy')).toBeUndefined();
    const conflict = report.conflicts.find((entry) => entry.kind === 'unresolved-shared-copy');
    expect(conflict?.agentIds).toEqual(['codex', 'openclaw']);
    expect(existsSync(shared)).toBe(true);
  });

  it('removes a shared copy once the batch removes the peer too', async () => {
    const home = join(root, 'home');
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.openclaw'), { recursive: true });
    await run([{ satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'present' }]);

    const report = await run([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'openclaw/skill/user/central-store-copy', desired: 'absent' },
    ]);

    expect(report.conflicts).toEqual([]);
    expect(existsSync(join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'))).toBe(false);
  });
});

describe("OpenClaw's skill", () => {
  const openclaw = 'openclaw/skill/user/central-store-copy';
  const skillPath = () =>
    join(
      cloudSkillDir('user', 'openclaw', join(root, 'home'), BUNDLE_SKILL_NAME.discovery) ?? '',
      'SKILL.md',
    );

  it('is written to the folder OpenClaw reads once OpenClaw is set up', async () => {
    mkdirSync(join(root, 'home', '.openclaw'), { recursive: true });

    const report = await run([{ satisfierId: openclaw, desired: 'present' }]);

    expect(actionFor(report, openclaw)?.action).toBe('written');
    expect(skillPath()).toBe(join(root, 'home', '.agents', 'skills', 'openknowledge', 'SKILL.md'));
    expect(readFileSync(skillPath(), 'utf8')).toMatch(/^name: openknowledge$/m);
    expect(await stateOf(openclaw)).toBe('satisfied');
  });

  it('leaves an openknowledge folder OpenKnowledge did not write alone on removal', async () => {
    mkdirSync(join(root, 'home', '.openclaw'), { recursive: true });
    const foreign = '---\nname: openknowledge\n---\nmy own notes\n';
    mkdirSync(join(skillPath(), '..'), { recursive: true });
    writeFileSync(skillPath(), foreign);

    const outcome = await createCliStepExecutor(ctx)({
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
