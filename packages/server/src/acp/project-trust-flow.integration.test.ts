import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, test } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { getLogger } from '../logger.ts';
import { AcpRegistry } from './registry.ts';
import {
  AcpThreadManager,
  type AcpThreadManagerOptions,
  type ProjectConfigCheck,
  withProjectConfigMode,
} from './thread-manager.ts';

const log = getLogger('project-trust-flow-test');

const EXAMPLE_AGENT = join(
  dirname(Bun.resolveSync('@agentclientprotocol/sdk', import.meta.dirname)),
  'examples/agent.js',
);

const fakeSessionManager = {
  getSession: async () => {
    throw new Error('the example agent never uses client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'project-trust-flow-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  await Promise.allSettled(managers.map((m) => m.destroy()));
  managers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function recordingRegistryFetch(binDir: string, record: string, id: string): typeof fetch {
  writeFileSync(join(binDir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
    mode: 0o755,
  });
  const recorder = join(binDir, 'record-stdin.mjs');
  writeFileSync(
    recorder,
    [
      "import { spawn } from 'node:child_process';",
      "import { appendFileSync } from 'node:fs';",
      `const agent = spawn(process.execPath, [${JSON.stringify(EXAMPLE_AGENT)}], { stdio: ['pipe', 'inherit', 'inherit'] });`,
      `process.stdin.on('data', (chunk) => { appendFileSync(${JSON.stringify(record)}, chunk); agent.stdin.write(chunk); });`,
      "process.stdin.on('end', () => agent.stdin.end());",
      "agent.on('exit', (code) => process.exit(code ?? 0));",
    ].join('\n'),
  );
  writeFileSync(
    join(binDir, 'npx'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\nexec "${process.execPath}" "${recorder}"\n`,
    { mode: 0o755 },
  );
  return (async () =>
    new Response(
      JSON.stringify({
        agents: [
          {
            id,
            name: id,
            version: '1.0.0',
            distribution: { npx: { package: `@fake/${id}`, env: { PATH: binDir } } },
          },
        ],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
}

function makeManager(
  checkProjectConfig: AcpThreadManagerOptions['checkProjectConfig'],
  agentId = 'claude-acp',
): { manager: AcpThreadManager; record: string } {
  const localDir = tmp();
  const record = join(tmp(), 'agent-stdin.ndjson');
  writeFileSync(record, '');
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    contentDir: tmp(),
    localDir,
    projectSkillSourceDir: null,
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: recordingRegistryFetch(tmp(), record, agentId),
    }),
    sessionManager: fakeSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    getServerUrl: () => 'http://127.0.0.1:4242',
    getMcpStdioCommand: () => ({ command: 'open-knowledge', args: ['mcp', '--port', '4242'] }),
    resolveLoginShellPath: async () => null,
    checkProjectConfig,
    log,
  });
  managers.push(manager);
  return { manager, record };
}

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startThread(
  manager: AcpThreadManager,
  agentId: string,
): Promise<{ threadId: string; events: ThreadEvent[] }> {
  const events: ThreadEvent[] = [];
  const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
  await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
    if (frame.op === 'event') events.push(frame.event);
    else if (frame.op === 'events') events.push(...frame.events);
  });
  return { threadId: info.threadId, events };
}

function trustRequest(
  events: ThreadEvent[],
): Extract<ThreadEvent, { kind: 'project_trust_consent_request' }> | undefined {
  return events.find(
    (e): e is Extract<ThreadEvent, { kind: 'project_trust_consent_request' }> =>
      e.kind === 'project_trust_consent_request',
  );
}

function sessionMeta(record: string): Record<string, unknown> | undefined {
  for (const line of readFileSync(record, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const message = JSON.parse(line) as { method?: string; params?: { _meta?: unknown } };
    if (message.method === 'session/new')
      return (message.params?._meta ?? {}) as Record<string, unknown>;
  }
  return undefined;
}

function claudeOptions(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  const claudeCode = meta?.claudeCode as { options?: Record<string, unknown> } | undefined;
  return claudeCode?.options ?? {};
}

function checkWith(
  found: readonly string[],
  pluginDir: string | null,
  saved?: ProjectConfigCheck['saved'],
) {
  const safeModeCalls: number[] = [];
  const check: ProjectConfigCheck = {
    brainId: 'brain-1',
    brainName: 'Team notes',
    found,
    complete: true,
    ...(saved === undefined ? {} : { saved }),
    safeMode: async () => {
      safeModeCalls.push(Date.now());
      return { claudePluginDir: pluginDir };
    },
  };
  return { check, safeModeCalls };
}

describe('trust for a synced brain folder that holds agent config', () => {
  test('a folder with nothing runnable starts with no prompt and the default setting sources', async () => {
    const { manager, record } = makeManager(async () => null);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(trustRequest(events)).toBeUndefined();
    expect(claudeOptions(sessionMeta(record)).settingSources).toBeUndefined();
  }, 30_000);

  test('trusting the brain starts the chat with the folder config as today', async () => {
    const { check, safeModeCalls } = checkWith(['.mcp.json'], '/tmp/plugin');
    const { manager, record } = makeManager(async () => check);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
    const request = trustRequest(events);
    if (request === undefined) throw new Error('unreachable');
    expect(request).toMatchObject({ brainId: 'brain-1', brainName: 'Team notes' });
    expect(request.found).toEqual(['.mcp.json']);
    expect(manager.getInfo(threadId)?.status).not.toBe('ready');

    manager.respondProjectTrustConsent(threadId, request.requestId, { kind: 'granted' });
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(safeModeCalls).toHaveLength(0);
    expect(claudeOptions(sessionMeta(record)).settingSources).toBeUndefined();
  }, 30_000);

  test('declining starts Claude with user settings only and the cleaned brain skills', async () => {
    const { check, safeModeCalls } = checkWith(['.claude/settings.json'], '/tmp/brain-skills');
    const { manager, record } = makeManager(async () => check);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(events) !== undefined, 8_000, 'the trust request');
    const request = trustRequest(events);
    if (request === undefined) throw new Error('unreachable');

    manager.respondProjectTrustConsent(threadId, request.requestId, { kind: 'declined' });
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(safeModeCalls).toHaveLength(1);
    expect(claudeOptions(sessionMeta(record))).toMatchObject({
      settingSources: ['user'],
      plugins: [{ type: 'local', path: '/tmp/brain-skills' }],
    });
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.kind === 'project_trust_consent_resolved' &&
            e.requestId === request.requestId &&
            e.decision === 'declined',
        ),
      5_000,
      'the declined event',
    );
  }, 30_000);

  test('a saved decline starts restricted at once and notes it in the chat', async () => {
    const { check, safeModeCalls } = checkWith(['.mcp.json'], '/tmp/brain-skills', 'declined');
    const { manager, record } = makeManager(async () => check);
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(safeModeCalls).toHaveLength(1);
    expect(claudeOptions(sessionMeta(record)).settingSources).toEqual(['user']);
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.kind === 'project_trust_consent_resolved' && e.decision === 'declined' && e.saved,
        ),
      5_000,
      'the saved decline event',
    );
  }, 20_000);

  test('an answer in one chat is used by the next chat for the same brain without asking', async () => {
    const { check } = checkWith(['.mcp.json'], '/tmp/plugin');
    const { manager } = makeManager(async () => check);
    const first = await startThread(manager, 'claude-acp');
    await waitFor(() => trustRequest(first.events) !== undefined, 8_000, 'the trust request');
    const request = trustRequest(first.events);
    if (request === undefined) throw new Error('unreachable');
    manager.respondProjectTrustConsent(first.threadId, request.requestId, { kind: 'granted' });
    await waitFor(() => manager.getInfo(first.threadId)?.status === 'ready', 8_000, 'the thread');

    const second = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(second.threadId)?.status === 'ready', 8_000, 'the thread');
    expect(trustRequest(second.events)).toBeUndefined();
  }, 30_000);

  test('a check that fails starts without the folder config rather than with it', async () => {
    const { manager, record } = makeManager(async () => {
      throw new Error('scan failed');
    });
    const { threadId, events } = await startThread(manager, 'claude-acp');
    await waitFor(() => manager.getInfo(threadId)?.status === 'ready', 8_000, 'the thread');
    expect(trustRequest(events)).toBeUndefined();
    expect(claudeOptions(sessionMeta(record)).settingSources).toEqual(['user']);
  }, 30_000);
});

describe('withProjectConfigMode', () => {
  const claude = { source: 'registry', id: 'claude-acp' } as const;
  const settings = { _meta: { claudeCode: { options: { settings: { deniedMcpServers: [] } } } } };

  test('keeps the options the app already sends', () => {
    expect(
      withProjectConfigMode(settings, claude, { kind: 'safe', claudePluginDir: null }),
    ).toEqual({
      _meta: {
        claudeCode: { options: { settings: { deniedMcpServers: [] }, settingSources: ['user'] } },
      },
    });
  });

  test('changes nothing when the folder is trusted or the agent is not Claude', () => {
    expect(withProjectConfigMode(settings, claude, { kind: 'full' })).toBe(settings);
    expect(
      withProjectConfigMode(
        settings,
        { source: 'registry', id: 'codex-acp' },
        { kind: 'safe', claudePluginDir: '/tmp/x' },
      ),
    ).toBe(settings);
  });
});
