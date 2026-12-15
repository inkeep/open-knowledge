import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  CONNECTION_TYPE_HEADER,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  OK_HOSTED_AGENT_ENV,
} from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { getLogger } from '../logger.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../mcp/agent-identity.ts';
import { agentSpawnPath } from './launch.ts';
import { AcpRegistry } from './registry.ts';
import {
  AcpThreadManager,
  type AcpThreadManagerOptions,
  agentCliEnvFor,
  type HarnessManagedMcpEntryHit,
  type OkMcpHostedMarker,
} from './thread-manager.ts';

const log = getLogger('acp-injection-skip-test');

const fakeSessionManager = {
  getSession: async () => {
    throw new Error('not used');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'acp-injection-skip-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  await Promise.allSettled(managers.map((m) => m.destroy()));
  managers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  vi.unstubAllEnvs();
});

type SeamLaunchTicket = { firstMessage: null };

type BuildMcpServersSeam = {
  buildMcpServers: (
    record: {
      agentRef: { source: 'registry' | 'custom'; id: string };
      cwd: string;
      info: { threadId: string };
      launchTicket: SeamLaunchTicket;
      cloudMcp?: {
        name: string;
        command: string;
        args: string[];
        env: Array<{ name: string; value: string }>;
      };
    },
    ticket: SeamLaunchTicket,
    init: { agentCapabilities?: { mcpCapabilities?: { http?: boolean } } },
    consentBudgetMs?: number,
  ) => Promise<{
    servers: Array<{
      name: string;
      type?: string;
      env?: Array<{ name: string; value: string }>;
      headers?: Array<{ name: string; value: string }>;
    }>;
    hostedMarker: OkMcpHostedMarker;
  }>;
};

function makeManager(
  probe?: AcpThreadManagerOptions['probeHarnessManagedMcpEntry'],
  stdio: AcpThreadManagerOptions['getMcpStdioCommand'] = () => ({
    command: 'openknowledge',
    args: ['mcp', '--port', '4242'],
  }),
  pi?: {
    probePiAcpBridge?: AcpThreadManagerOptions['probePiAcpBridge'];
    ensurePiAcpBridge?: AcpThreadManagerOptions['ensurePiAcpBridge'];
  },
  okBrainMcp?: AcpThreadManagerOptions['okProjectMcp'],
  getMcpHttp?: AcpThreadManagerOptions['getMcpHttp'],
): BuildMcpServersSeam {
  const localDir = tmp();
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    docExtensions: localDocExtensions,
    ...pi,
    contentDir: tmp(),
    localDir,
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline test');
      }) as typeof fetch,
    }),
    sessionManager: fakeSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    getServerUrl: () => 'http://127.0.0.1:4242',
    getMcpStdioCommand: stdio,
    ...(getMcpHttp ? { getMcpHttp } : {}),
    probeHarnessManagedMcpEntry: probe,
    okProjectMcp: okBrainMcp,
    log,
    resolveLoginShellPath: async () => null,
  });
  managers.push(manager);
  return manager as unknown as BuildMcpServersSeam;
}

const THREAD_ID = '6f1c2d3e-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

const BRAIN = '/tmp/acp-injection-skip-project';

const LAUNCH: SeamLaunchTicket = { firstMessage: null };

const record = (source: 'registry' | 'custom', id: string) => ({
  agentRef: { source, id },
  cwd: BRAIN,
  info: { threadId: THREAD_ID },
  launchTicket: LAUNCH,
});

const HTTP_INIT = { agentCapabilities: { mcpCapabilities: { http: true } } };

const hit: HarnessManagedMcpEntryHit = {
  editorId: 'codex',
  scope: 'project',
  configPath: '/tmp/acp-injection-skip-project/.codex/config.toml',
};

describe('buildMcpServers × probeHarnessManagedMcpEntry', () => {
  test('skips injection entirely on a probe hit (http-capable and stdio agents)', async () => {
    const m = makeManager(() => hit);
    expect(
      (await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT)).servers,
    ).toEqual([]);
    expect((await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {})).servers).toEqual(
      [],
    );
  });

  test('injects on a probe miss', async () => {
    const m = makeManager(() => null);
    const { servers } = await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: 'openknowledge', type: 'http' });
  });

  test('a Beta server injects its own server name on both transports', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      const m = makeManager(() => null);
      const http = await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT);
      const stdio = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
      expect(http.servers[0]).toMatchObject({ name: 'openknowledge-beta', type: 'http' });
      expect(stdio.servers[0]).toMatchObject({ name: 'openknowledge-beta' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('the injected HTTP server names a desktop chat connection, the agent and the chat', async () => {
    const m = makeManager(() => null);
    const { servers, hostedMarker } = await m.buildMcpServers(
      record('registry', 'codex-acp'),
      LAUNCH,
      HTTP_INIT,
    );
    expect(servers[0]).toMatchObject({
      type: 'http',
      headers: [
        { name: CONNECTION_TYPE_HEADER, value: 'desktop_acp_mcp' },
        { name: MCP_SESSION_NAME_HEADER, value: 'codex' },
        { name: MCP_SESSION_ID_HEADER, value: THREAD_ID },
      ],
    });
    expect(hostedMarker).toBe('http-header');
  });

  test('an HTTP-capable agent gets the gateway with its token and brain pin when one is offered', async () => {
    const gateway = {
      url: 'http://127.0.0.1:24819/mcp',
      headers: [
        { name: 'authorization', value: 'Bearer gateway-token' },
        { name: 'openknowledge-pinned-brain-id', value: 'p1' },
      ],
    };
    const m = makeManager(
      () => null,
      undefined,
      undefined,
      undefined,
      async () => gateway,
    );
    const http = await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT);
    expect(http.servers[0]).toEqual({
      type: 'http',
      name: 'openknowledge',
      url: gateway.url,
      headers: [
        { name: CONNECTION_TYPE_HEADER, value: 'desktop_acp_mcp' },
        { name: MCP_SESSION_NAME_HEADER, value: 'codex' },
        { name: MCP_SESSION_ID_HEADER, value: THREAD_ID },
        ...gateway.headers,
      ],
    });
    const stdio = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    expect(stdio.servers[0]).toMatchObject({ command: 'openknowledge' });
    const unavailable = makeManager(
      () => null,
      undefined,
      undefined,
      undefined,
      async () => null,
    );
    const fallback = await unavailable.buildMcpServers(
      record('registry', 'codex-acp'),
      LAUNCH,
      HTTP_INIT,
    );
    expect(fallback.servers[0]).toMatchObject({ url: 'http://127.0.0.1:4242/brain-mcp' });
  });

  test('the injected stdio server carries the hosted-agent marker, the chat as its connection and PATH', async () => {
    const m = makeManager(() => null);
    const { servers, hostedMarker } = await m.buildMcpServers(
      record('registry', 'claude-acp'),
      LAUNCH,
      {},
    );
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: 'openknowledge' });
    const env = (servers[0] as { env: Array<{ name: string; value: string }> }).env;
    expect(env).toContainEqual({ name: OK_HOSTED_AGENT_ENV, value: '1' });
    expect(env).toContainEqual({ name: OK_CONNECTION_ID_ENV, value: THREAD_ID });
    expect(hostedMarker).toBe('stdio-entry-env');
  });

  test.each([undefined, '/local/certificates.pem'])(
    'preserves local Desktop identity and certificate trust across stdio clients: %s',
    async (certificate) => {
      const profile = tmp();
      const home = join(profile, 'home');
      vi.stubEnv('OK_LOCAL_DEV_PROFILE', profile);
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('NODE_EXTRA_CA_CERTS', certificate);
      const m = makeManager(() => null);
      const { servers } = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
      const env = Object.fromEntries(
        servers[0]?.env?.map(({ name, value }) => [name, value]) ?? [],
      );
      expect(env.OK_LOCAL_DEV_PROFILE).toBe(profile);
      expect(env.HOME).toBe(home);
      expect(env.USERPROFILE).toBe(home);
      expect(env.NODE_EXTRA_CA_CERTS).toBe(certificate);
      expect(Object.values(env).every((value) => typeof value === 'string')).toBe(true);
    },
  );

  test('normal stdio injection does not forward home or local certificate overrides', async () => {
    vi.stubEnv('OK_LOCAL_DEV_PROFILE', undefined);
    vi.stubEnv('NODE_EXTRA_CA_CERTS', '/normal/certificates.pem');
    const m = makeManager(() => null);
    const { servers } = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    const path = agentSpawnPath();
    expect(servers[0]?.env).toEqual([
      { name: OK_HOSTED_AGENT_ENV, value: '1' },
      { name: OK_CONNECTION_ID_ENV, value: THREAD_ID },
      { name: OK_AGENT_NAME_ENV, value: 'claude-code' },
      ...(path !== undefined && path !== '' ? [{ name: 'PATH', value: path }] : []),
    ]);
  });

  test.each([
    ['claude-acp', 'claude-code'],
    ['codex-acp', 'codex'],
  ])(
    'a %s chat gives its HTTP entry, stdio entry, hosted entry and agent CLI one agent name',
    async (id, agentName) => {
      const m = makeManager(() => null);
      const chat = {
        ...record('registry', id),
        cloudMcp: {
          name: 'open-knowledge-cloud',
          command: 'open-knowledge-cloud',
          args: ['host', 'mcp-proxy'],
          env: [],
        },
      };
      const http = await m.buildMcpServers(chat, LAUNCH, HTTP_INIT);
      const stdio = await m.buildMcpServers(chat, LAUNCH, {});
      const envName = (server: { env?: Array<{ name: string; value: string }> } | undefined) =>
        server?.env?.find(({ name }) => name === OK_AGENT_NAME_ENV)?.value;

      expect({
        http: http.servers[0]?.headers?.find(({ name }) => name === MCP_SESSION_NAME_HEADER)?.value,
        stdio: envName(stdio.servers[0]),
        hosted: envName(stdio.servers.find(({ name }) => name === chat.cloudMcp.name)),
        cli: agentCliEnvFor({ binDir: '/cli', pin: {} }, chat.agentRef, THREAD_ID).vars[
          OK_AGENT_NAME_ENV
        ],
      }).toEqual({ http: agentName, stdio: agentName, hosted: agentName, cli: agentName });
    },
  );

  test('the hosted MCP entry added beside the local one names the chat, its thread and its agent', async () => {
    const m = makeManager(() => null);
    const cloudMcp = {
      name: 'open-knowledge-cloud',
      command: 'open-knowledge-cloud',
      args: ['host', 'mcp-proxy'],
      env: [{ name: 'OPENKNOWLEDGE_CHANNEL', value: 'cloud' }],
    };
    const { servers } = await m.buildMcpServers(
      { ...record('registry', 'codex-acp'), cloudMcp },
      LAUNCH,
      {},
    );
    expect(servers.find((server) => server.name === cloudMcp.name)?.env).toEqual([
      { name: 'OPENKNOWLEDGE_CHANNEL', value: 'cloud' },
      { name: OK_HOSTED_AGENT_ENV, value: '1' },
      { name: OK_CONNECTION_ID_ENV, value: THREAD_ID },
      { name: OK_AGENT_NAME_ENV, value: 'codex' },
    ]);
  });

  test('the injected stdio server carries the channel its host CLI was built with', async () => {
    const m = makeManager(
      () => null,
      () => ({
        command: 'node',
        args: ['/src/cli.mjs', 'mcp', '--port', '4242'],
        env: { OPENKNOWLEDGE_CHANNEL: 'dev' },
      }),
    );
    const { servers } = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    const env = (servers[0] as { env: Array<{ name: string; value: string }> }).env;
    expect(env).toContainEqual({ name: 'OPENKNOWLEDGE_CHANNEL', value: 'dev' });
    expect(env).toContainEqual({ name: OK_HOSTED_AGENT_ENV, value: '1' });
  });

  test('the injected stdio PATH is the agent spawn PATH, not the server process PATH', async () => {
    const m = makeManager(() => null);
    const { servers } = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    const env = (servers[0] as { env: Array<{ name: string; value: string }> }).env;
    const declared = env.find((e) => e.name === 'PATH')?.value;
    expect(declared).toBe(agentSpawnPath());
    const declaredDirs = new Set((declared ?? '').split(delimiter));
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (dir !== '') expect(declaredDirs.has(dir)).toBe(true);
    }
  });

  test('never probes for custom agents or registry agents without an OK config surface', async () => {
    let calls = 0;
    const m = makeManager(() => {
      calls += 1;
      return hit;
    });
    expect(
      (await m.buildMcpServers(record('custom', 'my-agent'), LAUNCH, HTTP_INIT)).servers,
    ).toHaveLength(1);
    expect(
      (await m.buildMcpServers(record('registry', 'gemini'), LAUNCH, HTTP_INIT)).servers,
    ).toHaveLength(1);
    expect(calls).toBe(0);
  });

  test('always injects for Cursor, even when its config carries OK’s entry', async () => {
    let calls = 0;
    const m = makeManager(() => {
      calls += 1;
      return { ...hit, editorId: 'cursor' as const };
    });
    const { servers, hostedMarker } = await m.buildMcpServers(
      record('registry', 'cursor'),
      LAUNCH,
      {
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    );
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: 'openknowledge', type: 'http' });
    expect(hostedMarker).toBe('http-header');
    expect(calls).toBe(0);
  });

  test('fail-open: a throwing probe still injects', async () => {
    const m = makeManager(() => {
      throw new Error('probe exploded');
    });
    const { servers } = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: 'openknowledge', command: 'openknowledge' });
  });

  test('unwired seam keeps unconditional injection', async () => {
    const m = makeManager(undefined);
    expect(
      (await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT)).servers,
    ).toEqual([expect.objectContaining({ name: 'openknowledge' })]);
  });
});

describe('buildMcpServers hosted-marker outcomes', () => {
  test('a skip-branch thread reports `unknown`, not a false negative', async () => {
    const m = makeManager(() => hit);
    expect(
      (await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT)).hostedMarker,
    ).toBe('unknown');
    expect(
      (await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {})).hostedMarker,
    ).toBe('unknown');
  });

  test('an agent with no usable transport reports `none` and gets no servers', async () => {
    const m = makeManager(
      () => null,
      () => null,
    );
    const { servers, hostedMarker } = await m.buildMcpServers(
      record('registry', 'claude-acp'),
      LAUNCH,
      {},
    );
    expect(servers).toEqual([]);
    expect(hostedMarker).toBe('none');
  });
});

describe('buildMcpServers × pi-acp', () => {
  const PI_LOADABLE = {
    project: 'ready' as const,
    cwd: '/tmp/acp-injection-skip-project',
    canonicalCwd: '/tmp/acp-injection-skip-project',
    bridgePath: '/tmp/acp-injection-skip-project/.pi/extensions/openknowledge.ts',
    trustPath: '/tmp/acp-injection-skip-home/.pi/agent/trust.json',
    bridge: 'own-current' as const,
    trust: 'trusted' as const,
    bridgeLoadable: true,
    otherExtensions: [],
  };

  test('never injects for pi, even with an http-capable init and a working stdio command', async () => {
    const m = makeManager(() => null, undefined, { probePiAcpBridge: () => PI_LOADABLE });
    expect(
      (await m.buildMcpServers(record('registry', 'pi-acp'), LAUNCH, HTTP_INIT)).servers,
    ).toEqual([]);
    expect((await m.buildMcpServers(record('registry', 'pi-acp'), LAUNCH, {})).servers).toEqual([]);
  });

  test('a loadable bridge reports `unknown` — the bridge spawns the server, not us', async () => {
    const m = makeManager(() => null, undefined, { probePiAcpBridge: () => PI_LOADABLE });
    expect(
      (await m.buildMcpServers(record('registry', 'pi-acp'), LAUNCH, HTTP_INIT)).hostedMarker,
    ).toBe('unknown');
  });

  test('unwired seams suppress injection and report `unknown`, not `none`', async () => {
    const m = makeManager(() => null);
    const { servers, hostedMarker } = await m.buildMcpServers(
      record('registry', 'pi-acp'),
      LAUNCH,
      HTTP_INIT,
    );
    expect(servers).toEqual([]);
    expect(hostedMarker).toBe('unknown');
  });

  test('a throwing probe degrades to `unknown` rather than failing session setup', async () => {
    const m = makeManager(() => null, undefined, {
      probePiAcpBridge: () => {
        throw new Error('probe exploded');
      },
    });
    expect(
      (await m.buildMcpServers(record('registry', 'pi-acp'), LAUNCH, HTTP_INIT)).hostedMarker,
    ).toBe('unknown');
  });

  test('an unprovisioned bridge with no ensure seam reports `none` without prompting', async () => {
    const m = makeManager(() => null, undefined, {
      probePiAcpBridge: () => ({
        ...PI_LOADABLE,
        bridge: 'absent',
        trust: 'untrusted',
        bridgeLoadable: false,
      }),
    });
    const { servers, hostedMarker } = await m.buildMcpServers(
      record('registry', 'pi-acp'),
      LAUNCH,
      HTTP_INIT,
    );
    expect(servers).toEqual([]);
    expect(hostedMarker).toBe('none');
  });

  test('a custom agent named like the registry entry still gets normal injection', async () => {
    const m = makeManager(() => null, undefined, { probePiAcpBridge: () => PI_LOADABLE });
    const { servers } = await m.buildMcpServers(record('custom', 'pi-acp'), LAUNCH, HTTP_INIT);
    expect(servers).toHaveLength(1);
  });
});

describe('buildMcpServers × okProjectMcp', () => {
  test('injects local and Cloud MCPs during a breaking Cloud divergence', async () => {
    const m = makeManager(
      () => null,
      undefined,
      undefined,
      () => false,
    );
    const diverged = {
      ...record('registry', 'claude-acp'),
      cloudMcp: {
        name: 'openknowledge-cloud-hosted',
        command: '/app/ok',
        args: ['host', 'mcp-proxy', '--resource', 'https://cloud.example.com/v1/mcp'],
        env: [],
      },
    };
    const { servers } = await m.buildMcpServers(diverged, LAUNCH, {});
    expect(servers.map((server) => server.name)).toEqual([
      'openknowledge-local',
      'openknowledge-cloud-hosted',
    ]);
  });

  test('withholds the OK brain MCP on both http and stdio routes when the host opts out', async () => {
    const m = makeManager(
      () => null,
      undefined,
      undefined,
      () => false,
    );
    for (const init of [HTTP_INIT, {}]) {
      const { servers, hostedMarker } = await m.buildMcpServers(
        record('registry', 'claude-acp'),
        LAUNCH,
        init,
      );
      expect(servers).toEqual([]);
      expect(hostedMarker).toBe('withheld');
    }
  });

  test('injects the OK brain MCP when the host opts in', async () => {
    const m = makeManager(
      () => null,
      undefined,
      undefined,
      () => true,
    );
    const { servers } = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    expect(servers.map((s) => s.name)).toEqual(['openknowledge']);
  });

  test('the host picks the brain MCP per agent, so one chat gets it while another does not', async () => {
    const m = makeManager(
      () => null,
      undefined,
      undefined,
      (agentId) => agentId === 'codex-acp',
    );
    const claude = await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {});
    expect(claude.servers).toEqual([]);
    expect(claude.hostedMarker).toBe('withheld');
    const codex = await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, {});
    expect(codex.servers.map((s) => s.name)).toEqual(['openknowledge']);
  });

  test('reads the opt-in per session, so a changed setting applies to the next chat', async () => {
    let enabled = false;
    const m = makeManager(
      () => null,
      undefined,
      undefined,
      () => enabled,
    );
    expect((await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {})).servers).toEqual(
      [],
    );
    enabled = true;
    expect(
      (await m.buildMcpServers(record('registry', 'claude-acp'), LAUNCH, {})).servers.map(
        (s) => s.name,
      ),
    ).toEqual(['openknowledge']);
  });

  test('skips the Pi bridge and harness probe entirely when withheld', async () => {
    let piProbes = 0;
    let harnessProbes = 0;
    const m = makeManager(
      () => {
        harnessProbes++;
        return null;
      },
      undefined,
      {
        probePiAcpBridge: () => {
          piProbes++;
          throw new Error('must not probe');
        },
      },
      () => false,
    );
    const pi = await m.buildMcpServers(record('registry', 'pi-acp'), LAUNCH, HTTP_INIT);
    const codex = await m.buildMcpServers(record('registry', 'codex-acp'), LAUNCH, HTTP_INIT);
    expect([pi.hostedMarker, codex.hostedMarker]).toEqual(['withheld', 'withheld']);
    expect([piProbes, harnessProbes]).toEqual([0, 0]);
  });
});
