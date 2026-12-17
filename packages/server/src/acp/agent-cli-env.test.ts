import { delimiter } from 'node:path';
import { LOOPBACK_VIA_SANDBOX_PROXY_ENV } from '@inkeep/openknowledge-core/cloud-token-client';
import { describe, expect, test } from 'vitest';
import { withAgentCliEnv } from './launch.ts';
import { CODEX_CONFIG_ENV } from './model-discovery/codex-context.ts';
import {
  type AgentBrainCli,
  agentCliEnvFor,
  agentCliSessionMeta,
  withAgentCliSandboxLaunchEnv,
} from './thread-manager.ts';

const OWN_MCP_SERVERS = [
  { serverName: 'openknowledge' },
  { serverName: 'open-knowledge' },
  { serverName: 'openknowledge-beta' },
  { serverName: 'open-knowledge-beta' },
  { serverName: 'openknowledge-cloud' },
  { serverName: 'open-knowledge-cloud' },
  { serverName: 'openknowledge-oss' },
  { serverName: 'openknowledge-dev' },
  { serverName: 'open-knowledge-dev' },
];

describe('brain CLI sandbox access', () => {
  const plain: AgentBrainCli = { binDir: '/cli', pin: {} };
  const cloudAccess: NonNullable<AgentBrainCli['sandboxAccess']> = {
    wholeHosts: ['app.example.com', 'localhost', '127.0.0.1'],
    scopedHosts: async () => ['app.example.com', '127.0.0.1:24819'],
    threadEnv: async () => ({}),
  };
  const cloud: AgentBrainCli = { ...plain, sandboxAccess: cloudAccess };
  const claude = { source: 'registry', id: 'claude-acp' } as const;
  const codex = { source: 'registry', id: 'codex-acp' } as const;

  test("a Claude chat may reach only the Cloud host and the app's gateway port, and routes loopback through its sandbox proxy", async () => {
    expect(await agentCliSessionMeta(claude, cloud, 'thread-1')).toEqual({
      _meta: {
        claudeCode: {
          options: {
            settings: {
              deniedMcpServers: OWN_MCP_SERVERS,
              sandbox: {
                network: { allowedDomains: ['app.example.com', '127.0.0.1:24819'] },
              },
            },
          },
        },
      },
    });
    expect(withAgentCliSandboxLaunchEnv({ PATH: '/usr/bin' }, claude, cloud)).toEqual({
      PATH: '/usr/bin',
      [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: '1',
    });
  });

  test("a Claude chat that reaches the brain through the CLI starts none of OpenKnowledge's own MCP servers from the person's Claude config", async () => {
    const noHosts: AgentBrainCli = {
      ...plain,
      sandboxAccess: { ...cloudAccess, scopedHosts: async () => [] },
    };

    expect(await agentCliSessionMeta(claude, noHosts, 'thread-1')).toEqual({
      _meta: { claudeCode: { options: { settings: { deniedMcpServers: OWN_MCP_SERVERS } } } },
    });
  });

  test('a Codex chat sends loopback through its own sandbox proxy', () => {
    expect(withAgentCliSandboxLaunchEnv({ PATH: '/usr/bin' }, codex, cloud)).toMatchObject({
      PATH: '/usr/bin',
      [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: 'codex',
    });
  });

  test('a Codex chat can reach only the allowed hosts, and keeps its other Codex config', () => {
    const env = withAgentCliSandboxLaunchEnv(
      {
        [CODEX_CONFIG_ENV]: JSON.stringify({
          model_context_window: 500_000,
          features: { network_proxy: { domains: { 'example.org': 'deny' } } },
        }),
      },
      codex,
      cloud,
    );
    expect(JSON.parse(env[CODEX_CONFIG_ENV] ?? '')).toEqual({
      model_context_window: 500_000,
      sandbox_workspace_write: { network_access: true },
      features: {
        network_proxy: {
          enabled: true,
          domains: {
            'example.org': 'deny',
            'app.example.com': 'allow',
            localhost: 'allow',
            '127.0.0.1': 'allow',
          },
        },
      },
    });
  });

  test('other agents, custom agents and chats without sandbox access are left unchanged', async () => {
    const env = { PATH: '/usr/bin' };
    expect(await agentCliSessionMeta(claude, plain, 'thread-1')).toEqual({});
    expect(
      await agentCliSessionMeta({ source: 'custom', id: 'claude-acp' }, cloud, 'thread-1'),
    ).toEqual({});
    expect(await agentCliSessionMeta(codex, cloud, 'thread-1')).toEqual({});
    expect(withAgentCliSandboxLaunchEnv(env, codex, plain)).toBe(env);
    expect(withAgentCliSandboxLaunchEnv(env, { source: 'custom', id: 'claude-acp' }, cloud)).toBe(
      env,
    );
    expect(withAgentCliSandboxLaunchEnv(env, codex, undefined)).toBe(env);
  });
});

describe('agentCliEnvFor', () => {
  test('pins the brain and names the agent by its editor id and the chat by its thread', () => {
    expect(
      agentCliEnvFor(
        { binDir: '/cli', pin: { OK_BRAIN_ID: 'abc' } },
        { source: 'registry', id: 'claude-acp' },
        '6f1c2d3e-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
      ),
    ).toEqual({
      binDir: '/cli',
      vars: {
        OK_BRAIN_ID: 'abc',
        OK_AGENT_NAME: 'claude-code',
        OK_CONNECTION_ID: '6f1c2d3e-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
      },
    });
  });

  test('a custom agent keeps its own id; an invalid id is left out rather than forwarded', () => {
    const vars = (id: string) =>
      agentCliEnvFor(
        {
          binDir: '/cli',
          pin: { OK_BRAIN: 'projects/notes' },
        },
        { source: 'custom', id },
        't1',
      ).vars;
    expect(vars('my-agent')).toEqual({
      OK_BRAIN: 'projects/notes',
      OK_AGENT_NAME: 'my-agent',
      OK_CONNECTION_ID: 't1',
    });
    expect(vars('bad id!').OK_AGENT_NAME).toBeUndefined();
  });
});

describe('withAgentCliEnv', () => {
  test('moves the CLI folder to the front of PATH once and overrides inherited pins', () => {
    const env = withAgentCliEnv(
      { PATH: ['/home/.ok/bin', '/cli', '/usr/bin'].join(delimiter), OK_BRAIN_ID: 'stale' },
      { binDir: '/cli', vars: { OK_BRAIN_ID: 'fresh' } },
    );
    expect(env.PATH?.split(delimiter)).toEqual(['/cli', '/home/.ok/bin', '/usr/bin']);
    expect(env.OK_BRAIN_ID).toBe('fresh');
  });

  test('drops inherited pins and agent names the CLI vars do not set', () => {
    const env = withAgentCliEnv(
      {
        PATH: '/usr/bin',
        OK_BRAIN: 'projects/other',
        OK_BRAIN_ID: 'other-id',
        OK_PROJECT: 'projects/other',
        OK_PROJECT_ID: 'other-id',
        OK_AGENT_NAME: 'someone-else',
        OK_CONNECTION_ID: 'old',
      },
      { binDir: '/cli', vars: { OK_BRAIN_ID: 'fresh' } },
    );
    expect(env.OK_BRAIN_ID).toBe('fresh');
    expect(env).not.toHaveProperty('OK_BRAIN');
    expect(env).not.toHaveProperty('OK_PROJECT');
    expect(env).not.toHaveProperty('OK_PROJECT_ID');
    expect(env).not.toHaveProperty('OK_AGENT_NAME');
    expect(env).not.toHaveProperty('OK_CONNECTION_ID');
  });

  test('a chat with no brain pin, as a Home chat is, keeps none of the inherited pins', () => {
    const env = withAgentCliEnv(
      {
        PATH: '/usr/bin',
        OK_BRAIN: 'projects/other',
        OK_BRAIN_ID: 'other-id',
        OK_PROJECT: 'projects/other',
        OK_PROJECT_ID: 'other-id',
      },
      { binDir: '/cli', vars: {} },
    );
    for (const key of ['OK_BRAIN', 'OK_BRAIN_ID', 'OK_PROJECT', 'OK_PROJECT_ID'])
      expect(env).not.toHaveProperty(key);
  });
});
