import { describe, expect, test } from 'vitest';
import {
  acpReportedToolIdentity,
  acpToolIdentity,
  CODEX_AGENT_ID,
  identifyOpenKnowledgeToolCall,
  openKnowledgeToolName,
  shellCommandFromRawInput,
  unwrapMcpInput,
} from './tool-call-input.ts';

describe('unwrapMcpInput', () => {
  test('non-JSON arguments string falls back to the outer input', () => {
    const input = { tool: 'write', arguments: 'not valid json' };
    expect(unwrapMcpInput(input)).toEqual({ args: input });
  });

  test('JSON-string arguments that parse to a non-object fall back to the outer input', () => {
    const input = { tool: 'write', arguments: '"just a string"' };
    expect(unwrapMcpInput(input)).toEqual({ args: input });
  });

  test('non-object rawInput is rejected', () => {
    expect(unwrapMcpInput('write')).toBeNull();
    expect(unwrapMcpInput(null)).toBeNull();
    expect(unwrapMcpInput(7)).toBeNull();
  });
});

const claudeCall = (toolName: string, server?: string, rawInput: unknown = {}) => ({
  _meta: {
    claudeCode: { toolName, ...(server === undefined ? {} : { mcpServer: { name: server } }) },
  },
  rawInput,
});

describe('acpToolIdentity', () => {
  test('a Claude Code call is named by the tool name and MCP server its adapter reports', () => {
    expect(
      acpToolIdentity(null, claudeCall('mcp__openknowledge__search', 'openknowledge')),
    ).toEqual({ name: 'mcp__openknowledge__search', server: 'openknowledge', tool: 'search' });
    expect(acpToolIdentity('claude-acp', claudeCall('Read'))).toEqual({
      name: 'Read',
      server: null,
      tool: 'Read',
    });
  });

  test.each([
    'open-knowledge',
    'open-knowledge-cloud',
    'open-knowledge-local',
    'open-knowledge-cloud-hosted',
  ])('a call through the server key %s older builds used is still OpenKnowledge', (server) => {
    expect(acpToolIdentity(null, claudeCall(`mcp__${server}__search`, server))).toEqual({
      name: `mcp__${server}__search`,
      server,
      tool: 'search',
    });
  });

  test('a Claude Code MCP tool whose name does not belong to the reported server has no identity', () => {
    expect(acpToolIdentity(null, claudeCall('mcp__github__search', 'openknowledge'))).toBeNull();
    expect(acpToolIdentity(null, claudeCall('mcp__openknowledge__search'))).toBeNull();
    expect(acpToolIdentity(null, claudeCall('mcp__openknowledge__', 'openknowledge'))).toBeNull();
  });

  test('a Codex MCP call is named by the server and tool its input carries', () => {
    const rawInput = { server: 'openknowledge', tool: 'edit', arguments: { document: 'a' } };
    expect(acpToolIdentity(CODEX_AGENT_ID, { rawInput })).toEqual({
      name: 'mcp__openknowledge__edit',
      server: 'openknowledge',
      tool: 'edit',
    });
    expect(
      acpToolIdentity(CODEX_AGENT_ID, { rawInput: { command: ['bash', '-lc', 'ls'] } }),
    ).toBeNull();
  });

  test('a server name the tool name cannot be split back into has no identity, so its tools never share a name with another server', () => {
    expect(acpToolIdentity(null, claudeCall('mcp__a__b__c', 'a__b'))).toBeNull();
    expect(acpToolIdentity(null, claudeCall('mcp__a___b', 'a_'))).toBeNull();
    expect(acpToolIdentity(null, claudeCall('mcp__a___b', 'a'))).toEqual({
      name: 'mcp__a___b',
      server: 'a',
      tool: '_b',
    });
    expect(
      acpToolIdentity(CODEX_AGENT_ID, { rawInput: { server: 'a_', tool: 'b', arguments: {} } }),
    ).toBeNull();
    expect(acpToolIdentity(null, claudeCall('mcp__a__b__c', 'a'))).toEqual({
      name: 'mcp__a__b__c',
      server: 'a',
      tool: 'b__c',
    });
    expect(
      acpToolIdentity(CODEX_AGENT_ID, { rawInput: { server: 'a__b', tool: 'c', arguments: {} } }),
    ).toBeNull();
    expect(
      acpToolIdentity(CODEX_AGENT_ID, { rawInput: { server: 'a', tool: 'b__c', arguments: {} } }),
    ).toEqual({ name: 'mcp__a__b__c', server: 'a', tool: 'b__c' });
  });

  test('another agent has no identity, whatever its title or input claims', () => {
    for (const agentId of [null, 'pi-acp', 'gemini', 'cursor']) {
      expect(
        acpToolIdentity(agentId, { rawInput: { server: 'openknowledge', tool: 'delete' } }),
      ).toBeNull();
    }
  });
});

describe('acpReportedToolIdentity', () => {
  test('an OpenKnowledge server in a Claude Code tool report, which names no server, is split from its tool name', () => {
    expect(acpReportedToolIdentity(null, claudeCall('mcp__openknowledge__write'))).toEqual({
      name: 'mcp__openknowledge__write',
      server: 'openknowledge',
      tool: 'write',
    });
    expect(acpReportedToolIdentity(null, claudeCall('mcp__openknowledge-cloud__projects'))).toEqual(
      {
        name: 'mcp__openknowledge-cloud__projects',
        server: 'openknowledge-cloud',
        tool: 'projects',
      },
    );
  });

  test('another server in a Claude Code tool report is named by its first separator', () => {
    expect(acpReportedToolIdentity(null, claudeCall('mcp__linear_server__list_issues'))).toEqual({
      name: 'mcp__linear_server__list_issues',
      server: 'linear_server',
      tool: 'list_issues',
    });
    expect(acpReportedToolIdentity(null, claudeCall('mcp__github__'))).toBeNull();
    expect(acpReportedToolIdentity(null, claudeCall('Read'))).toEqual({
      name: 'Read',
      server: null,
      tool: 'Read',
    });
  });

  test('a report that carries no structured tool name has no identity, whatever its title', () => {
    expect(
      acpReportedToolIdentity('pi-acp', { rawInput: { server: 'openknowledge', tool: 'write' } }),
    ).toBeNull();
    expect(acpReportedToolIdentity(null, {})).toBeNull();
  });
});

describe('identifyOpenKnowledgeToolCall', () => {
  test('an OK tool on an OK server is an OK call, with its arguments unwrapped', () => {
    const rawInput = { server: 'openknowledge', tool: 'edit', arguments: { document: 'a' } };
    expect(
      identifyOpenKnowledgeToolCall(acpToolIdentity(CODEX_AGENT_ID, { rawInput }), rawInput),
    ).toEqual({ tool: 'edit', args: { document: 'a' } });
    expect(
      openKnowledgeToolName(
        acpToolIdentity(null, claudeCall('mcp__openknowledge-local__write', 'openknowledge-local')),
      ),
    ).toBe('write');
  });

  test('another server, a tool outside the OK list, or no identity is not an OK call', () => {
    for (const identity of [
      acpToolIdentity(null, claudeCall('mcp__github__search', 'github')),
      acpToolIdentity(null, claudeCall('mcp__ok-payments__write', 'ok-payments')),
      acpToolIdentity(null, claudeCall('mcp__openknowledge__format_disk', 'openknowledge')),
      acpToolIdentity(null, claudeCall('search')),
      null,
    ]) {
      expect(identifyOpenKnowledgeToolCall(identity, {})).toBeNull();
    }
  });
});

describe('shellCommandFromRawInput', () => {
  test('reads the command a bash tool call carries', () => {
    expect(shellCommandFromRawInput({ command: 'ls -la', description: 'list' })).toBe('ls -la');
  });

  test('reads the script out of the shell wrapper a Codex exec approval carries', () => {
    const approval = {
      call_id: 'call_1',
      command: ['bash', '-lc', 'ls; pwd'],
      cwd: '/repo',
      parsed_cmd: [],
    };
    expect(shellCommandFromRawInput(approval)).toBe('ls; pwd');
    expect(shellCommandFromRawInput({ command: ['/bin/zsh', '-lc', 'echo hi'] })).toBe('echo hi');
    expect(shellCommandFromRawInput({ command: ['sh', '-c', 'make test'] })).toBe('make test');
  });

  test('an interpreter outside the system bin dirs is never elided from the gate', () => {
    for (const shell of ['./sh', '/tmp/agent-work/bash', 'C:\\Users\\x\\evil\\bash.exe']) {
      expect(shellCommandFromRawInput({ command: [shell, '-lc', 'ls'] })).toContain(shell);
    }
    expect(shellCommandFromRawInput({ command: ['/usr/local/bin/bash', '-lc', 'ls'] })).toBe('ls');
  });

  test('joins any other argv into the line a shell would read the same way', () => {
    expect(
      shellCommandFromRawInput({ command: ['git', 'commit', '-m', "fix the user's bug"] }),
    ).toBe("git commit -m 'fix the user'\\''s bug'");
    expect(shellCommandFromRawInput({ command: ['bash', '-x', 'script.sh'] })).toBe(
      'bash -x script.sh',
    );
    expect(shellCommandFromRawInput({ command: ['echo', ''] })).toBe("echo ''");
  });

  test('declines anything that is not a usable command', () => {
    for (const input of [
      null,
      undefined,
      {},
      [],
      'ls',
      { command: '' },
      { command: '   ' },
      { command: 42 },
      { command: [] },
      { command: ['ls', 1] },
      { command: ['bash', '-lc', '  '] },
    ]) {
      expect({ input, got: shellCommandFromRawInput(input) }).toEqual({ input, got: null });
    }
  });
});
