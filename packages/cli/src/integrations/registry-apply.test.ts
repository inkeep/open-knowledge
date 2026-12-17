import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  type ApplyReport,
  buildConnectionsView,
  CENTRAL_SKILL_STORE_PATH_ID,
  executePlan,
  type IntentDesire,
  type PlannedStep,
  parseFrontmatterRecord,
  planIntents,
  type SatisfierId,
} from '@inkeep/openknowledge-core';
import { BUNDLE_SKILL_NAME, loggerFactory, logsCurrentPath } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runningAsRoot } from '../../../../test-support/capabilities.test-helper.ts';
import {
  buildManagedServerEntry,
  EDITOR_TARGETS,
  isOwnManagedEntry,
  isReclaimableOwnEntry,
  userMcpTarget,
} from '../commands/editors.ts';
import { moveRetiredKeysAtPath } from '../commands/mcp-config-key-move.ts';
import { removeOwnMcpEntry } from '../commands/mcp-config-removal.ts';
import { readExistingMcpEntry, writeUserMcpConfigs } from '../commands/mcp-config-write.ts';
import {
  expectedOssLauncher,
  ossBundle,
  useOssWrapper,
} from '../commands/oss-wrapper.test-helper.ts';
import { ensurePiBridge, probePiBridgeState } from '../commands/pi-acp-bridge.ts';
import { cloudSkillDir } from './cloud-skill-roots.ts';
import { refreshDiscoverySkillIndex } from './discovery-skill-index.ts';
import { type CliWriteContext, createCliStepExecutor } from './registry-apply.ts';
import { collectCliHostSnapshot } from './registry-probes.ts';
import { removeUserGlobalSkillBundle } from './skill-teardown.ts';
import { userSkillPresentAnywhere } from './write-user-skill.ts';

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

function ossEntry(wrapper: string, editor?: string) {
  const launch = expectedOssLauncher(wrapper);
  return editor === 'opencode'
    ? { type: 'local', enabled: true, command: [launch.command, ...launch.args] }
    : launch;
}

function useOss(onTestFinished: (cleanup: () => void) => void) {
  onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
  return useOssWrapper(root);
}

describe('a user-global MCP artifact', () => {
  it('keeps a machine-specific OSS path out of shared project configs', async ({
    onTestFinished,
  }) => {
    useOss(onTestFinished);
    const satisfierId = 'claude/mcp/project/config-entry';
    const report = await run([{ satisfierId, desired: 'present' }]);
    expect(actionFor(report, satisfierId)?.action).toBe('skipped_unsupported');
    expect(existsSync(projectMcpPath())).toBe(false);
  });

  it.for([
    { kind: 'array', value: ['custom', 'mcp'] },
    { kind: 'null', value: null },
    { kind: 'scalar', value: false },
  ])(
    'preserves an occupied OSS key with value type $kind',
    async ({ value }, { onTestFinished }) => {
      useOss(onTestFinished);
      const home = join(root, 'home');
      const path = userMcpTarget('claude').configPath('', home);
      const bytes = JSON.stringify({ mcpServers: { 'openknowledge-oss': value } });
      writeFileSync(path, bytes);
      const [result] = await writeUserMcpConfigs({ home, editors: ['claude'], replaceEntry: true });
      expect.soft(result).toMatchObject({
        action: 'failed',
        error: expect.stringContaining('belongs to another installation'),
      });
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    },
  );

  it.for([
    { kind: 'array', value: ['custom', 'mcp'] },
    { kind: 'null', value: null },
    { kind: 'scalar', value: false },
  ])(
    'leaves an OSS key with value type $kind to its other owner on removal',
    ({ value }, { onTestFinished }) => {
      useOss(onTestFinished);
      const home = join(root, 'home');
      const target = userMcpTarget('claude');
      const path = target.configPath('', home);
      const bytes = JSON.stringify({ mcpServers: { 'openknowledge-oss': value } });
      writeFileSync(path, bytes);
      expect.soft(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'left-foreign' });
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    },
  );

  it.for([
    {
      reason: 'permission-denied',
      prepare: (path: string) => {
        writeFileSync(path, '{}');
        chmodSync(path, 0o000);
      },
    },
    {
      reason: 'oversize',
      prepare: (path: string) => writeFileSync(path, `{}${' '.repeat(10 * 1024 * 1024)}`),
    },
  ])(
    'declines an OSS config it cannot verify with the reason $reason',
    async ({ reason, prepare }, ctx) => {
      ctx.skip(
        reason === 'permission-denied' && (runningAsRoot || process.platform === 'win32'),
        'root and Windows can still read a file chmod 0o000 leaves behind',
      );
      useOss(ctx.onTestFinished);
      const home = join(root, 'home');
      const path = userMcpTarget('claude').configPath('', home);
      prepare(path);
      const [result] = await writeUserMcpConfigs({ home, editors: ['claude'], replaceEntry: true });
      expect(result).toMatchObject({ action: 'declined', declineReason: reason });
    },
  );

  it('declines duplicate OpenClaw servers maps before writing, moving or removing OSS', async ({
    onTestFinished,
  }) => {
    const wrapper = useOss(onTestFinished);
    const home = join(root, 'home');
    const target = userMcpTarget('openclaw');
    const path = target.configPath('', home);
    mkdirSync(dirname(path), { recursive: true });
    const install = () => writeUserMcpConfigs({ home, editors: ['openclaw'], replaceEntry: true });
    const declined = { kind: 'declined', reason: 'duplicate-container' };

    const duplicate = '{"mcp":{"servers":{"openknowledge-oss":false},"servers":{}}}';
    writeFileSync(path, duplicate);
    expect.soft(moveRetiredKeysAtPath(path, target, target.serverName(''))).toEqual(declined);
    expect.soft(readFileSync(path, 'utf8')).toBe(duplicate);
    expect.soft((await install())[0]).toMatchObject({
      action: 'declined',
      declineReason: 'duplicate-container',
    });
    expect.soft(readFileSync(path, 'utf8')).toBe(duplicate);

    const managed = ossEntry(wrapper);
    const last = JSON.stringify({ 'openknowledge-oss': managed });
    const ambiguous = `{"mcp":{"servers":{"openknowledge-oss":false},"servers":${last}}}`;
    writeFileSync(path, ambiguous);
    expect.soft(removeOwnMcpEntry(target, '', home)).toEqual(declined);
    expect.soft(readFileSync(path, 'utf8')).toBe(ambiguous);

    writeFileSync(path, '{"mcp":{"servers":{}}}');
    expect((await install())[0]?.action).toBe('written');
    expect(readExistingMcpEntry(target, '', home)).toEqual(managed);
    expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'removed' });
  });

  it('leaves a changed OSS entry intact on repair or removal', async ({ onTestFinished }) => {
    const wrapper = useOss(onTestFinished);
    const home = join(root, 'home');
    const path = userMcpTarget('claude').configPath('', home);
    const edited = { ...ossEntry(wrapper), env: { CUSTOM: 'keep' } };
    const bytes = JSON.stringify({ mcpServers: { 'openknowledge-oss': edited } });
    writeFileSync(path, bytes);
    expect(isOwnManagedEntry(edited)).toBe(false);
    const result = await writeUserMcpConfigs({ home, editors: ['claude'], replaceEntry: true });
    expect(result[0]?.action).toBe('failed');
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    expect(removeOwnMcpEntry(userMcpTarget('claude'), '', home).kind).toBe('left-foreign');
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });

  it.for(['claude', 'opencode'] as const)(
    'keeps a missing foreign $0 command under the OSS key on reconnect and removal',
    async (editor, { onTestFinished }) => {
      useOss(onTestFinished);
      const home = join(root, 'home');
      vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
      vi.stubEnv('XDG_CONFIG_HOME', join(home, 'config'));
      const target = userMcpTarget(editor);
      const path = target.configPath('', home);
      mkdirSync(dirname(path), { recursive: true });
      if (editor === 'claude') mkdirSync(join(home, '.claude'), { recursive: true });
      const foreign = join(root, 'other', process.platform === 'win32' ? 'other.cmd' : 'ok.sh');
      const entry = ossEntry(foreign, editor);
      const key = editor === 'claude' ? 'mcpServers' : 'mcp';
      const bytes = JSON.stringify({ [key]: { 'openknowledge-oss': entry } });
      writeFileSync(path, bytes);
      expect(readExistingMcpEntry(target, '', home)).toEqual(entry);
      expect(existsSync(foreign)).toBe(false);
      const [result] = await writeUserMcpConfigs({ home, editors: [editor], replaceEntry: true });
      expect.soft(result?.action).toBe('failed');
      expect.soft(readFileSync(path, 'utf8')).toBe(bytes);
      expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'left-foreign' });
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    },
  );

  it.for(['claude', 'opencode'] as const)(
    'reclaims a $0 OSS entry only once the wrapper it records is gone',
    async (editor, { onTestFinished }) => {
      const earlier = useOss(onTestFinished);
      const home = join(root, 'home');
      vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
      vi.stubEnv('XDG_CONFIG_HOME', join(home, 'config'));
      const target = userMcpTarget(editor);
      const path = target.configPath('', home);
      mkdirSync(dirname(path), { recursive: true });
      if (editor === 'claude') mkdirSync(join(home, '.claude'), { recursive: true });
      const install = async () =>
        (await writeUserMcpConfigs({ home, editors: [editor], replaceEntry: true }))[0];
      const read = () => readExistingMcpEntry(target, '', home);
      expect((await install())?.action).toBe('written');
      const recorded = read();

      const current = ossBundle(root, 'Applications');
      process.execPath = current.execPath;
      const sideBySide = readFileSync(path, 'utf8');
      const satisfierId = `${editor}/mcp/user/config-entry` as SatisfierId;
      expect.soft(isOwnManagedEntry(recorded)).toBe(false);
      expect
        .soft((await collectCliHostSnapshot(ctx)).probes.satisfiers[satisfierId])
        .toMatchObject({ state: 'foreign' });
      expect
        .soft(
          planIntents(
            [{ satisfierId, desired: 'present' }],
            buildConnectionsView(await collectCliHostSnapshot(ctx)),
          ).conflicts,
        )
        .toContainEqual(
          expect.objectContaining({ kind: 'blocked-satisfier', blockedReason: 'foreign' }),
        );
      expect.soft(await install()).toMatchObject({
        action: 'failed',
        error: expect.stringContaining('belongs to another installation'),
      });
      expect.soft(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'left-foreign' });
      expect(readFileSync(path, 'utf8')).toBe(sideBySide);

      rmSync(earlier);
      expect(isOwnManagedEntry(recorded)).toBe(false);
      expect(isReclaimableOwnEntry(recorded)).toBe(true);
      const driftedProbe = (await collectCliHostSnapshot(ctx)).probes.satisfiers[satisfierId];
      expect(driftedProbe?.state).toBe('drifted');
      expect(driftedProbe?.strictness ?? []).not.toContain('pre_approval_exact');
      const reconnect = await run([{ satisfierId, desired: 'present' }]);
      expect(actionFor(reconnect, satisfierId)?.action).not.toBe('failed');
      expect(await stateOf(satisfierId)).toBe('satisfied');
      expect(read()).toEqual(ossEntry(current.wrapper, editor));

      writeFileSync(path, sideBySide);
      expect(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'removed' });
      expect(read()).toBeNull();
    },
  );

  it.for(['claude', 'opencode'] as const)(
    'keeps a $0 OSS entry whose missing command is not an OSS wrapper',
    async (editor, { onTestFinished }) => {
      useOss(onTestFinished);
      const home = join(root, 'home');
      vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
      vi.stubEnv('XDG_CONFIG_HOME', join(home, 'config'));
      const target = userMcpTarget(editor);
      const path = target.configPath('', home);
      mkdirSync(dirname(path), { recursive: true });
      if (editor === 'claude') mkdirSync(join(home, '.claude'), { recursive: true });
      const satisfierId = `${editor}/mcp/user/config-entry` as SatisfierId;
      const wrapperFile = process.platform === 'win32' ? 'openknowledge-oss.cmd' : 'ok.sh';
      const foreignPaths = [
        join(root, 'abs', 'missing'),
        join(root, 'outside', wrapperFile),
        ...(process.platform === 'darwin'
          ? [
              join(
                root,
                'Applications',
                'OpenKnowledge.app',
                'Contents',
                'Resources',
                'cli',
                'bin',
                'ok.sh',
              ),
              join(
                root,
                'Applications',
                'OpenKnowledge Beta.app',
                'Contents',
                'Resources',
                'cli',
                'bin',
                'ok.sh',
              ),
            ]
          : process.platform === 'linux'
            ? [
                join(root, 'opt', 'OpenKnowledge', 'resources', 'cli', 'bin', 'ok.sh'),
                join(root, 'opt', 'OpenKnowledge Beta', 'resources', 'cli', 'bin', 'ok.sh'),
              ]
            : []),
      ];

      for (const foreignPath of foreignPaths) {
        const foreign = ossEntry(foreignPath, editor);
        const bytes =
          editor === 'opencode'
            ? JSON.stringify({ mcp: { 'openknowledge-oss': foreign } })
            : JSON.stringify({ mcpServers: { 'openknowledge-oss': foreign } });
        writeFileSync(path, bytes);

        expect.soft(isOwnManagedEntry(foreign)).toBe(false);
        expect.soft(isReclaimableOwnEntry(foreign)).toBe(false);
        expect
          .soft((await collectCliHostSnapshot(ctx)).probes.satisfiers[satisfierId]?.state)
          .toBe('foreign');
        expect
          .soft((await writeUserMcpConfigs({ home, editors: [editor], replaceEntry: true }))[0])
          .toMatchObject({
            action: 'failed',
            error: expect.stringContaining('belongs to another installation'),
          });
        expect.soft(removeOwnMcpEntry(target, '', home)).toEqual({ kind: 'left-foreign' });
        expect(readFileSync(path, 'utf8')).toBe(bytes);
      }
    },
  );

  it.for(['claude', 'opencode', 'pi', 'codex', 'hermes'] as const)(
    'binds $0 to the absolute OSS wrapper and removes only its own command',
    async (editor, { onTestFinished }) => {
      const home = join(root, 'home');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
      vi.stubEnv('XDG_CONFIG_HOME', join(home, 'config'));
      const target = userMcpTarget(editor);
      const file = target.configPath('', home);
      expect(file.startsWith(home + sep)).toBe(true);
      mkdirSync(dirname(file), { recursive: true });
      if (editor === 'claude') mkdirSync(join(home, '.claude'));
      const satisfierId = editor + '/mcp/user/config-entry';
      const install = () => run([{ satisfierId, desired: 'present' }]);
      const read = () => readExistingMcpEntry(target, '', home);
      expect(actionFor(await install(), satisfierId)?.action).toBe('written');
      const vendor = read();
      expect(vendor).not.toBeNull();
      const original = process.execPath;
      const wrapper = useOss(onTestFinished);
      expect(target.serverName('')).toBe('openknowledge-oss');
      expect(await stateOf(satisfierId)).toBe('absent');
      expect(actionFor(await install(), satisfierId)?.action).toBe('written');
      const own = read();
      expect(own).toEqual(ossEntry(wrapper, editor));
      expect(isOwnManagedEntry(own)).toBe(true);
      expect(isOwnManagedEntry(vendor)).toBe(false);
      expect(await stateOf(satisfierId)).toBe('satisfied');
      expect(actionFor(await run([{ satisfierId, desired: 'absent' }]), satisfierId)?.action).toBe(
        'removed',
      );
      expect(read()).toBeNull();
      process.execPath = original;
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
      expect(read()).toEqual(vendor);
    },
  );

  it('refuses an OSS channel override without a bundled launcher', ({ onTestFinished }) => {
    onTestFinished(() => vi.unstubAllEnvs());
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    expect(() => buildManagedServerEntry()).toThrow(/OpenKnowledge-OSS.*reconnect/i);
  });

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
  it.for([
    { owner: 'stable', other: 'oss', source: 'openknowledge', alias: 'openknowledge-oss' },
    { owner: 'oss', other: 'stable', source: 'openknowledge-oss', alias: 'openknowledge' },
  ] as const)(
    'a directory alias cannot transfer $owner discovery ownership on sign-out',
    async ({ owner, other, source, alias }, { onTestFinished }) => {
      const home = join(root, 'home');
      const skills = join(home, '.claude', 'skills');
      const file = join(skills, source, 'SKILL.md');
      const id = 'claude/skill/user/skill-bundle-copy';
      mkdirSync(skills, { recursive: true });
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv(
        'OK_BUNDLED_SKILLS_DIR',
        join(import.meta.dirname, '../../../server/assets/skills'),
      );
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', owner);
      expect(actionFor(await run([{ satisfierId: id, desired: 'present' }]), id)?.action).toBe(
        'written',
      );
      const initial = readFileSync(file, 'utf8');
      expect(parseFrontmatterRecord(initial)?.name).toBe(source);
      expect(
        refreshDiscoverySkillIndex({
          home,
          catalog: { kind: 'complete', account: 'test', projects: [{ name: 'orchard' }] },
        }),
      ).toEqual([{ path: file, action: owner === 'oss' ? 'unchanged' : 'updated' }]);
      const before = readFileSync(file, 'utf8');
      if (owner === 'oss') {
        expect(before).toBe(initial);
        expect(before).not.toContain('orchard');
      } else expect(before).toContain('orchard');
      expect(await stateOf(id)).toBe('satisfied');
      symlinkSync(join(skills, source), join(skills, alias), 'junction');
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', other);
      expect.soft(await stateOf(id)).toBe('drifted');
      expect
        .soft(refreshDiscoverySkillIndex({ home, catalog: { kind: 'signed-out' } }))
        .toEqual([{ path: join(skills, alias, 'SKILL.md'), action: 'conflict' }]);
      expect(readFileSync(file, 'utf8')).toBe(before);
    },
  );

  it.for([
    { first: 'stable', second: 'oss' },
    { first: 'oss', second: 'stable' },
  ] as const)(
    'keeps OSS and Stable discovery independent with $first first',
    async ({ first, second }, { onTestFinished }) => {
      const home = join(root, 'home');
      mkdirSync(join(home, '.claude'));
      const satisfierId = 'claude/skill/user/skill-bundle-copy';
      const names = { stable: 'openknowledge', oss: 'openknowledge-oss' };
      const file = (channel: keyof typeof names) =>
        join(home, '.claude', 'skills', names[channel], 'SKILL.md');
      onTestFinished(() => vi.unstubAllEnvs());
      vi.stubEnv(
        'OK_BUNDLED_SKILLS_DIR',
        join(import.meta.dirname, '../../../server/assets/skills'),
      );
      for (const channel of [first, second]) {
        vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
        expect(await stateOf(satisfierId)).toBe('absent');
        expect(userSkillPresentAnywhere(home)).toBe(false);
        expect(
          actionFor(await run([{ satisfierId, desired: 'present' }]), satisfierId)?.action,
        ).toBe('written');
        expect(await stateOf(satisfierId)).toBe('satisfied');
        expect(userSkillPresentAnywhere(home)).toBe(true);
        const text = readFileSync(file(channel), 'utf8');
        expect(parseFrontmatterRecord(text)?.name).toBe(names[channel]);
        if (channel === 'stable') expect(text).toContain('openknowledge --brain');
        else {
          expect(text).toContain('openknowledge-oss MCP');
          expect(text).not.toMatch(/ --brain|openknowledge-cloud|openknowledge-account/);
          for (const catalog of [
            { kind: 'complete', account: 'other', projects: [{ name: 'orchard' }] },
            { kind: 'incomplete', account: 'other' },
            { kind: 'signed-out' },
          ] as const) {
            refreshDiscoverySkillIndex({ home, channel, catalog });
            expect(readFileSync(file(channel), 'utf8')).toBe(text);
          }
        }
      }
      const other = readFileSync(file(second), 'utf8');
      expect(
        refreshDiscoverySkillIndex({
          home,
          channel: first,
          catalog: { kind: 'complete', account: 'test', projects: [{ name: 'orchard' }] },
        }),
      ).toEqual([{ path: file(first), action: first === 'oss' ? 'unchanged' : 'updated' }]);
      expect(readFileSync(file(first), 'utf8').includes('orchard')).toBe(first === 'stable');
      expect(readFileSync(file(second), 'utf8')).toBe(other);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', first);
      expect(actionFor(await run([{ satisfierId, desired: 'absent' }]), satisfierId)?.action).toBe(
        'removed',
      );
      expect(await stateOf(satisfierId)).toBe('absent');
      expect(existsSync(file(first))).toBe(false);
      expect(readFileSync(file(second), 'utf8')).toBe(other);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', second);
      expect(await stateOf(satisfierId)).toBe('satisfied');
      expect(removeUserGlobalSkillBundle(home, 'discovery', { cloud: true })).toEqual([]);
      expect(existsSync(file(second))).toBe(false);
    },
  );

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
