import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ACP_LAUNCH_FAILURE_LOG, OK_CHANNEL_ENV } from '@inkeep/openknowledge-core';
import { nativeMcpResource } from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  AGENT_LAUNCH_FAILURE_STATE_FILE,
  type AgentBrainIdentity,
  agentBrainFor,
  agentCloudResources,
  agentLaunchFailureStateFile,
} from './agent-brain.ts';

const HOME = resolve('/h');
const WORKSPACE_ID = 'wsp_01jd8x9k2m3n4p5q6r7s8t9v0w';
const BRAIN_ID = 'brn_01jd8x9k2m3n4p5q6r7s8t9v1a';
const LOCAL_BRAIN_ID = '4f0c5a5e-1b0e-4c39-9d0a-5d2b8b1f6e21';
const CLOUD_BRAIN: AgentBrainIdentity = {
  kind: 'cloud',
  workspaceId: WORKSPACE_ID,
  projectId: BRAIN_ID,
};

function stateDirOn(channel: string, brain: AgentBrainIdentity): string {
  vi.stubEnv(OK_CHANNEL_ENV, channel);
  return agentBrainFor({
    home: HOME,
    cliPath: '/app/ok.sh',
    cliCommand: '/app/open-knowledge-cloud.sh',
    cliCommandName: 'open-knowledge-cloud',
    name: 'notes',
    project: brain,
    syncedFolder: null,
  }).stateDir;
}

describe('agentBrainFor', () => {
  test('the checkout MCP uses the built OSS CLI even with an empty inherited channel', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'oss');
    const entry = join(HOME, 'packages', 'cli', 'dist', 'cli.mjs');
    const brain = agentBrainFor({
      home: HOME,
      cliPath: entry,
      cliCommand: entry,
      cliCommandName: 'openknowledge-oss',
      name: 'Notes',
      project: { kind: 'folder', projectId: LOCAL_BRAIN_ID },
      syncedFolder: null,
    });
    expect(brain.mcp).toMatchObject({
      command: process.execPath,
      args: [entry, 'mcp', '--brain-id', LOCAL_BRAIN_ID],
      env: { OPENKNOWLEDGE_CHANNEL: 'oss', ELECTRON_RUN_AS_NODE: '1' },
    });
    expect(brain.note).toContain('MCP');
  });
  beforeEach(() => {
    vi.stubEnv(OK_CHANNEL_ENV, 'stable');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const cloudHome = (id: string): AgentBrainIdentity => ({
    kind: 'home',
    place: {
      host: 'cloud',
      account: { server: 'https://cloud.example.com' as CloudServer, accountId: 'acct-1' },
      workspaceId: id,
    },
  });

  test.each<[string, AgentBrainIdentity]>([
    ['a Cloud workspace of ..', { kind: 'cloud', workspaceId: '..', projectId: BRAIN_ID }],
    ['an empty Cloud workspace', { kind: 'cloud', workspaceId: '', projectId: BRAIN_ID }],
    [
      'a Cloud workspace with a slash',
      { kind: 'cloud', workspaceId: 'wsp_a/b', projectId: BRAIN_ID },
    ],
    [
      'a Cloud brain that climbs out',
      { kind: 'cloud', workspaceId: WORKSPACE_ID, projectId: '../escape' },
    ],
    ['a local brain of ..', { kind: 'folder', projectId: '..' }],
    ['a local brain whose ID names the Home folder', { kind: 'folder', projectId: 'home' }],
    [
      'a cloud workspace whose ID names the device folder',
      { kind: 'cloud', workspaceId: 'this_device', projectId: BRAIN_ID },
    ],
    ['a Cloud Home workspace that climbs out', cloudHome('../..')],
  ])('refuses %s when naming an agent state folder', (_label, brain) => {
    expect(() =>
      agentBrainFor({
        home: HOME,
        cliPath: '/app/ok.sh',
        cliCommand: '/app/open-knowledge-cloud.sh',
        cliCommandName: 'open-knowledge-cloud',
        name: 'notes',
        project: brain,
        syncedFolder: null,
      }),
    ).toThrow(/ID/);
  });

  test('a Home chat works in its own temporary folder, pinned to no brain', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'cloud');
    const brain = agentBrainFor({
      home: HOME,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: '',
      project: { kind: 'home', place: { host: 'device' } },
      syncedFolder: null,
    });
    const stateDir = join(
      HOME,
      '.openknowledge-cloud',
      'agent-sessions',
      'workspaces',
      'this_device',
      'home',
    );
    expect(brain).toMatchObject({
      key: 'home:this-computer',
      stateDir,
      workDir: stateDir,
      scratchWorkbench: true,
      mcp: { command: '/app/ok.sh', args: ['mcp'] },
    });
    expect(brain.cli.pin).toEqual({});
    expect(brain.note).toContain('No OpenKnowledge brain is open');
    expect(brain.note).toContain('open-knowledge-cloud brains create_local');
  });

  test("OpenKnowledge Cloud keeps agent state in its own home folder, not Stable's", () => {
    expect(stateDirOn('cloud', CLOUD_BRAIN)).toBe(
      join(HOME, '.openknowledge-cloud', 'agent-sessions', 'workspaces', WORKSPACE_ID, BRAIN_ID),
    );
  });

  test('OpenKnowledge Beta keeps agent state in its own home folder', () => {
    expect(stateDirOn('beta', CLOUD_BRAIN)).toBe(
      join(HOME, '.openknowledge-beta', 'agent-sessions', 'workspaces', WORKSPACE_ID, BRAIN_ID),
    );
  });

  test('Stable keeps agent state in its own home folder', () => {
    expect(stateDirOn('stable', CLOUD_BRAIN)).toBe(
      join(HOME, '.openknowledge', 'agent-sessions', 'workspaces', WORKSPACE_ID, BRAIN_ID),
    );
  });

  test('a cloud brain pins by id and works in its synced folder when it has one', () => {
    expect(
      agentBrainFor({
        home: HOME,
        cliPath: '/app/ok.sh',
        cliCommand: '/app/open-knowledge-cloud.sh',
        cliCommandName: 'open-knowledge-cloud',
        name: 'wine',
        project: CLOUD_BRAIN,
        syncedFolder: '/Users/me/wine',
      }),
    ).toEqual({
      key: `cloud:${BRAIN_ID}`,
      workDir: '/Users/me/wine',
      stateDir: join(
        HOME,
        '.openknowledge',
        'agent-sessions',
        'workspaces',
        WORKSPACE_ID,
        BRAIN_ID,
      ),
      scratchWorkbench: false,
      displayName: 'wine',
      note: expect.stringContaining(
        '"wine", stored in OpenKnowledge. Your working folder is a synced copy',
      ),
      scratchNote: expect.stringContaining(
        '"wine", stored in OpenKnowledge. Your working folder is a scratch workbench',
      ),
      mcpNote: expect.any(String),
      mcpScratchNote: expect.stringContaining(
        '"wine", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain. Use the connected OpenKnowledge brain MCP tools',
      ),
      divergenceNote: expect.stringContaining('local OpenKnowledge tool contract is too old'),
      cli: {
        command: '/app/open-knowledge-cloud.sh',
        commandName: 'open-knowledge-cloud',
        pin: { OK_BRAIN_ID: BRAIN_ID },
      },
      mcp: { command: '/app/ok.sh', args: ['mcp', '--brain-id', BRAIN_ID] },
    });
  });

  test('an opened-folder brain pins by id and works in the opened folder', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'cloud');
    expect(
      agentBrainFor({
        home: HOME,
        cliPath: '/app/ok.sh',
        cliCommand: '/app/open-knowledge-cloud.sh',
        cliCommandName: 'open-knowledge-cloud',
        name: 'handbook',
        project: { kind: 'folder', projectId: '4f0c5a5e-1b0e-4c39-9d0a-5d2b8b1f6e21' },
        syncedFolder: '/Users/me/handbook',
      }),
    ).toEqual({
      key: 'folder:4f0c5a5e-1b0e-4c39-9d0a-5d2b8b1f6e21',
      workDir: '/Users/me/handbook',
      stateDir: join(
        HOME,
        '.openknowledge-cloud',
        'agent-sessions',
        'workspaces',
        'this_device',
        LOCAL_BRAIN_ID,
      ),
      scratchWorkbench: false,
      displayName: 'handbook',
      note: expect.stringContaining(
        '"handbook", stored in OpenKnowledge. Your working folder is a synced copy',
      ),
      scratchNote: expect.stringContaining(
        '"handbook", stored in OpenKnowledge. Your working folder is a scratch workbench',
      ),
      mcpNote: expect.any(String),
      mcpScratchNote: expect.stringContaining(
        '"handbook", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain. Use the connected OpenKnowledge brain MCP tools',
      ),
      divergenceNote: expect.stringContaining('local OpenKnowledge tool contract is too old'),
      cli: {
        command: '/app/open-knowledge-cloud.sh',
        commandName: 'open-knowledge-cloud',
        pin: {
          OK_BRAIN_ID: '4f0c5a5e-1b0e-4c39-9d0a-5d2b8b1f6e21',
        },
      },
      mcp: {
        command: '/app/ok.sh',
        args: ['mcp', '--brain-id', '4f0c5a5e-1b0e-4c39-9d0a-5d2b8b1f6e21'],
      },
    });
  });

  test.each(['open-knowledge', 'open-knowledge-beta', 'open-knowledge-cloud'])(
    'tells an agent on a Cloud brain that the bundled %s command is outdated, naming that command',
    (commandName) => {
      const { divergenceNote } = agentBrainFor({
        home: HOME,
        cliPath: '/app/ok.sh',
        cliCommand: `/app/${commandName}.sh`,
        cliCommandName: commandName,
        name: 'notes',
        project: CLOUD_BRAIN,
        syncedFolder: null,
      });
      expect(divergenceNote).toContain(`\`${commandName}\` command is outdated for Cloud brains`);
      expect(divergenceNote?.replaceAll(`\`${commandName}\``, '')).not.toContain('open-knowledge');
    },
  );

  test('directs the agent to the channel command for brain work', () => {
    const { note } = agentBrainFor({
      home: HOME,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: 'notes',
      project: { kind: 'folder', projectId: LOCAL_BRAIN_ID },
      syncedFolder: null,
    });
    expect(note).toContain('`open-knowledge-cloud` command');
    expect(note).not.toContain('skills list');
  });

  test.each([
    ['a scratch workbench', null],
    ['a synced folder', '/Users/me/Wine'],
  ])('in %s, the project note names no skill the thread may not have', (_, syncedFolder) => {
    const { note } = agentBrainFor({
      home: HOME,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: 'Wine',
      project: CLOUD_BRAIN,
      syncedFolder,
    });
    expect(note).toContain('already pinned to it');
    expect(note).not.toContain('open-knowledge skill');
  });

  test('tells the agent to rely on the pinned brain instead of passing the display name', () => {
    const { note } = agentBrainFor({
      home: HOME,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: 'Wine',
      project: CLOUD_BRAIN,
      syncedFolder: null,
    });
    expect(note).toContain('leave out `--brain`');
    expect(note).toContain('"Wine" is a display name, not a value for `--brain`');
  });

  test('in a scratch workbench, leaves what the thread was given to its per-turn skill reminder', () => {
    const { note } = agentBrainFor({
      home: HOME,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: 'Wine',
      project: CLOUD_BRAIN,
      syncedFolder: null,
    });
    expect(note).toContain('Your working folder is a scratch workbench');
    expect(note).not.toMatch(/installed|skills folder|skills tool|op\.kind/);
  });

  test('in a synced folder, points the agent at its own skills folder and the skills command for the rest', () => {
    const { note } = agentBrainFor({
      home: HOME,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: 'Wine',
      project: CLOUD_BRAIN,
      syncedFolder: '/Users/me/wine',
    });
    expect(note).toContain(
      'Use the brain skills in your own skills folder there like any other skill you have',
    );
    expect(note).toContain(
      "for this brain's skills kept in other agents' skills folders, list them with `open-knowledge-cloud skills list`",
    );
    expect(note).toContain("read one with `open-knowledge-cloud exec 'cat <path>'`");
    expect(note).not.toMatch(/already installed|no lookup/);
  });
});

describe('agentCloudResources', () => {
  test('OSS agent sessions never inherit another saved server', ({ onTestFinished }) => {
    onTestFinished(() => vi.unstubAllEnvs());
    vi.stubEnv(OK_CHANNEL_ENV, 'oss');
    vi.stubEnv('OK_CLOUD_ORIGIN', 'https://s.test');
    const previous = () => ({ resource: nativeMcpResource('https://b.test') });
    expect(agentCloudResources(undefined, previous, 'https://s.test')).toEqual({
      cloudSignInResource: nativeMcpResource('https://s.test'),
    });
    vi.stubEnv('OK_CLOUD_ORIGIN', '');
    expect(agentCloudResources(undefined, previous, 'https://b.test')).toEqual({});
  });
  const configured = 'https://cloud.example';

  test("a This Mac Home chat with no saved Cloud sign-in signs in at the app's configured origin and has no Cloud MCP resource", () => {
    expect(agentCloudResources(undefined, () => undefined, configured)).toEqual({
      cloudSignInResource: nativeMcpResource(configured),
    });
  });

  test('a saved Cloud sign-in wins over the configured origin', () => {
    const saved = { resource: 'https://saved.example/mcp' };
    expect(agentCloudResources(undefined, () => saved, configured)).toEqual({
      cloudMcpResource: saved.resource,
    });
  });

  test("a brain with its own Cloud origin uses that origin's resource", () => {
    expect(agentCloudResources('https://brain.example', () => undefined, configured)).toEqual({
      cloudMcpResource: nativeMcpResource('https://brain.example'),
    });
  });

  test('with no saved sign-in and no configured origin there is no Cloud resource', () => {
    expect(agentCloudResources(undefined, () => undefined, undefined)).toEqual({});
  });
});

describe('agentLaunchFailureStateFile', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-agent-launch-'));
    vi.stubEnv(OK_CHANNEL_ENV, 'cloud');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function stateDirFor(brain: AgentBrainIdentity): string {
    return agentBrainFor({
      home,
      cliPath: '/app/ok.sh',
      cliCommand: '/app/open-knowledge-cloud.sh',
      cliCommandName: 'open-knowledge-cloud',
      name: 'notes',
      project: brain,
      syncedFolder: null,
    }).stateDir;
  }

  test.each([CLOUD_BRAIN, { kind: 'folder', projectId: LOCAL_BRAIN_ID }] as const)(
    "a %o brain's recorded agent launch failure is offered to the bug report",
    async (brain) => {
      const stateDir = stateDirFor(brain);
      mkdirSync(stateDir, { recursive: true });
      const record = '=== acp launch failure thread=t1 reason=connect ===\nboom\n';
      writeFileSync(join(stateDir, ACP_LAUNCH_FAILURE_LOG), record);

      const file = await agentLaunchFailureStateFile(async () => stateDir, { warn: vi.fn() });

      expect(file?.content).toBe(record);
      expect(file?.name).not.toBe(ACP_LAUNCH_FAILURE_LOG);
    },
  );

  test('a brain whose agents never failed to launch adds nothing and warns about nothing', async () => {
    const warn = vi.fn();
    const stateDir = stateDirFor(CLOUD_BRAIN);

    expect(await agentLaunchFailureStateFile(async () => stateDir, { warn })).toBe(null);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a window with no agent brain adds nothing', async () => {
    const warn = vi.fn();

    expect(await agentLaunchFailureStateFile(async () => null, { warn })).toBe(null);
    expect(warn).not.toHaveBeenCalled();
  });

  test('an unreadable launch-failure log is skipped with a warning naming it', async () => {
    const stateDir = stateDirFor(CLOUD_BRAIN);
    mkdirSync(join(stateDir, ACP_LAUNCH_FAILURE_LOG), { recursive: true });
    const warn = vi.fn();

    const file = await agentLaunchFailureStateFile(async () => stateDir, { warn });

    expect(file).toBe(null);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        file: AGENT_LAUNCH_FAILURE_STATE_FILE,
        err: expect.objectContaining({ code: 'EISDIR' }),
      }),
      expect.any(String),
    );
  });

  test('a brain lookup that fails is skipped with a warning naming the file', async () => {
    const failure = new Error('project discovery failed');
    const warn = vi.fn();

    const file = await agentLaunchFailureStateFile(
      async () => {
        throw failure;
      },
      { warn },
    );

    expect(file).toBe(null);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ file: AGENT_LAUNCH_FAILURE_STATE_FILE, err: failure }),
      expect.any(String),
    );
  });
});
