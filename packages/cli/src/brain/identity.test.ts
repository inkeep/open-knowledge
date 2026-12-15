import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import {
  forwardedTypeHeaders,
  publicAgentIdentityHeaders,
  publicForwardedAgentIdentityHeaders,
  resolveAgentIdentity,
} from './identity.ts';

test.each([
  [{ CODEX_THREAD_ID: 'codex-thread' }, { agentName: 'codex', connectionId: 'codex-thread' }],
  [
    { CURSOR_CONVERSATION_ID: 'cursor-thread' },
    { agentName: 'cursor', connectionId: 'cursor-thread' },
  ],
  [
    { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'claude-thread' },
    { agentName: 'claude-code', connectionId: 'claude-thread' },
  ],
  [
    { COPILOT_AGENT_SESSION_ID: 'copilot-thread' },
    { agentName: 'copilot', connectionId: 'copilot-thread' },
  ],
  [{ PI_SESSION_ID: 'pi-thread' }, { agentName: 'pi', connectionId: 'pi-thread' }],
  [
    { OPENCODE: '1', AI_AGENT: 'opencode', OPENCODE_SESSION_ID: 'opencode-thread' },
    { agentName: 'opencode', connectionId: 'opencode-thread' },
  ],
  [{ OPENCODE: '1' }, { agentName: 'opencode' }],
  [{ OPENCLAW_SHELL: 'exec' }, { agentName: 'openclaw' }],
  [{ OPENCLAW_SHELL: 'tui-local' }, {}],
  [{ ANTIGRAVITY_AGENT: '1' }, { agentName: 'antigravity' }],
  [{ GEMINI_CLI: '1' }, { agentName: 'gemini' }],
  [{ CURSOR_AGENT: '1' }, { agentName: 'cursor' }],
  [{ CLAUDECODE: '1' }, { agentName: 'claude-code' }],
  [{ AI_AGENT: 'Claude-Code_2-1-282_agent' }, { agentName: 'claude-code' }],
  [{ AI_AGENT: 'CUSTOM_AGENT' }, { agentName: 'custom_agent' }],
  [{ CLAUDE_CODE_SESSION_ID: 'orphan' }, {}],
  [{}, {}],
])('resolves supported harness %j', (env, expected) => {
  expect(resolveAgentIdentity(env, 'cli')).toEqual({ connectionType: 'cli', ...expected });
});

test('explicit fields override independently without losing the other detected field', () => {
  const detected = { CODEX_THREAD_ID: 'thread', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent' };
  expect(resolveAgentIdentity({ ...detected, OK_AGENT_NAME: 'custom' }, 'cli')).toEqual({
    connectionType: 'cli',
    agentName: 'custom',
    connectionId: 'thread',
  });
  expect(resolveAgentIdentity({ ...detected, OK_CONNECTION_ID: 'override' }, 'cli')).toEqual({
    connectionType: 'cli',
    agentName: 'codex',
    connectionId: 'override',
  });
  expect(
    resolveAgentIdentity({ ...detected, OK_AGENT_NAME: 'x', OK_CONNECTION_ID: 'y' }, 'cli'),
  ).toEqual({ connectionType: 'cli', agentName: 'x', connectionId: 'y' });
});

test('declared marker precedence handles observed inherited environments', () => {
  const inherited = {
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'parent',
    AI_AGENT: 'claude-code_2-1-282_agent',
  };
  expect(resolveAgentIdentity({ ...inherited, CODEX_THREAD_ID: 'child' }, 'cli')).toEqual({
    connectionType: 'cli',
    agentName: 'codex',
    connectionId: 'child',
  });
  expect(resolveAgentIdentity({ ...inherited, CURSOR_CONVERSATION_ID: 'cursor' }, 'cli')).toEqual({
    connectionType: 'cli',
    agentName: 'cursor',
    connectionId: 'cursor',
  });
  expect(
    resolveAgentIdentity(
      { ...inherited, CODEX_THREAD_ID: 'codex', CURSOR_CONVERSATION_ID: 'cursor' },
      'cli',
    ),
  ).toEqual({ connectionType: 'cli', agentName: 'codex', connectionId: 'codex' });
  expect(
    resolveAgentIdentity(
      { ...inherited, COPILOT_AGENT_SESSION_ID: 'copilot', PI_SESSION_ID: 'pi', GEMINI_CLI: '1' },
      'cli',
    ),
  ).toEqual({ connectionType: 'cli', agentName: 'claude-code', connectionId: 'parent' });
  expect(
    resolveAgentIdentity(
      { COPILOT_AGENT_SESSION_ID: 'copilot', PI_SESSION_ID: 'pi', GEMINI_CLI: '1' },
      'cli',
    ),
  ).toEqual({ connectionType: 'cli', agentName: 'copilot', connectionId: 'copilot' });
  expect(resolveAgentIdentity({ PI_SESSION_ID: 'pi', GEMINI_CLI: '1' }, 'cli')).toEqual({
    connectionType: 'cli',
    agentName: 'pi',
    connectionId: 'pi',
  });
});

test.each(['', 'space name', 'line\r\nvalue', 'path/value', 'é', 'a'.repeat(65)])(
  'invalid explicit identity never falls through to an inherited session: %j',
  (invalid) => {
    expect(
      resolveAgentIdentity(
        { OK_AGENT_NAME: invalid, OK_CONNECTION_ID: invalid, CODEX_THREAD_ID: 'inherited' },
        'cli',
      ),
    ).toEqual({ connectionType: 'cli' });
    expect(
      resolveAgentIdentity(
        { CODEX_THREAD_ID: invalid, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'inherited' },
        'cli',
      ),
    ).toEqual({ connectionType: 'cli', agentName: 'codex' });
  },
);

test('MCP fallback leaves the name to the request while preserving an explicit session', () => {
  expect(resolveAgentIdentity({}, 'mcp')).toEqual({ connectionType: 'local_mcp' });
  expect(resolveAgentIdentity({ OK_CONNECTION_ID: 'thread' }, 'mcp')).toEqual({
    connectionType: 'local_mcp',
    connectionId: 'thread',
  });
  expect(resolveAgentIdentity({ AI_AGENT: 'unsafe/value' }, 'mcp')).toEqual({
    connectionType: 'local_mcp',
  });
  expect(
    resolveAgentIdentity({ OK_AGENT_NAME: 'a'.repeat(64), OK_CONNECTION_ID: 'A_z-9' }, 'mcp'),
  ).toEqual({ connectionType: 'local_mcp', agentName: 'a'.repeat(64), connectionId: 'A_z-9' });
});

test.each([
  ['cli', 'desktop_acp_cli'],
  ['mcp', 'desktop_acp_mcp'],
] as const)(
  'a %s call from an agent the desktop app started names its chat, thread and agent',
  (door, connectionType) => {
    expect(
      resolveAgentIdentity(
        { OPENKNOWLEDGE_HOSTED_AGENT: '1', OK_CONNECTION_ID: 'thread-7', OK_AGENT_NAME: 'codex' },
        door,
      ),
    ).toEqual({ connectionType, agentName: 'codex', connectionId: 'thread-7' });
  },
);

test('a person at a terminal sends the cli type and no session headers on a REST call', () => {
  expect(publicAgentIdentityHeaders({})).toEqual({
    kind: 'headers',
    headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
  });
});

test.each([
  [{ GEMINI_CLI: '1' }, 'gemini'],
  [{ CLAUDECODE: '1' }, 'claude-code'],
  [{ OK_AGENT_NAME: 'Release bot' }, 'Release bot'],
])('an agent with no session ID still sends its name on a REST call (%j)', (env, agentName) => {
  expect(publicAgentIdentityHeaders(env)).toEqual({
    kind: 'headers',
    headers: { [CONNECTION_TYPE_HEADER]: 'cli', [SESSION_NAME_HEADER]: agentName },
  });
});

test.each(['', '   ', '<>'])(
  'a detected agent name that is not a valid name is left off a REST call: AI_AGENT=%j',
  (aiAgent) => {
    expect(publicAgentIdentityHeaders({ AI_AGENT: aiAgent })).toEqual({
      kind: 'headers',
      headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
    });
  },
);

test('an agent running the CLI sends the type with its session ID and harness name on a REST call', () => {
  expect(
    publicAgentIdentityHeaders({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'claude-7' }),
  ).toEqual({
    kind: 'headers',
    headers: {
      [CONNECTION_TYPE_HEADER]: 'cli',
      [SESSION_ID_HEADER]: 'claude-7',
      [SESSION_NAME_HEADER]: 'claude-code',
    },
  });
});

test.each([
  [
    { connectionType: 'desktop_acp_mcp', connectionId: 'thread-7', agentName: 'codex' },
    {
      [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp',
      [SESSION_ID_HEADER]: 'thread-7',
      [SESSION_NAME_HEADER]: 'codex',
    },
  ],
  [
    { connectionType: 'cli', agentName: 'gemini' },
    { [CONNECTION_TYPE_HEADER]: 'cli', [SESSION_NAME_HEADER]: 'gemini' },
  ],
  [{ connectionType: 'spaceship', connectionId: 'thread-7' }, { [SESSION_ID_HEADER]: 'thread-7' }],
])('a forwarded call identity %j becomes REST headers', (identity, headers) => {
  expect(publicForwardedAgentIdentityHeaders(identity)).toEqual({ kind: 'headers', headers });
});

test.each([
  [{ connectionType: 'desktop_acp_mcp' }, { [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp' }],
  [{ connectionId: 'thread-7' }, {}],
  [undefined, { [CONNECTION_TYPE_HEADER]: expect.stringMatching(/mcp$/) }],
])('a forwarded caller %j is labelled only with the type it sent', (identity, headers) => {
  expect(forwardedTypeHeaders(identity)).toEqual(headers);
});

test('OK_AGENT_NAME with an emoji refuses locally instead of returning headers that Fetch rejects', () => {
  expect(
    publicAgentIdentityHeaders({
      OK_AGENT_NAME: 'Release \u{1F600}',
      OK_CONNECTION_ID: 'writer-7',
    }),
  ).toEqual({ kind: 'unrepresentable', field: SESSION_NAME_HEADER });
  expect(publicAgentIdentityHeaders({ OK_AGENT_NAME: 'Release \u{1F600}' })).toEqual({
    kind: 'unrepresentable',
    field: SESSION_NAME_HEADER,
  });
});

test('a Latin-1 OK_AGENT_NAME becomes headers that Fetch accepts', () => {
  const identity = publicAgentIdentityHeaders({
    OK_AGENT_NAME: 'R\u00e9lease',
    OK_CONNECTION_ID: 'writer-7',
  });
  if (identity.kind !== 'headers') throw new Error(`expected headers, got ${identity.kind}`);
  expect(new Headers(identity.headers).get(SESSION_NAME_HEADER)).toBe('R\u00e9lease');
});
