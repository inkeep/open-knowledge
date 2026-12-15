import { describe, expect, test } from 'vitest';
import { AGENT_REGISTRY } from '../agent-registry/agents.ts';
import { displayNameFromClientName, iconFromClientName } from './client-names.ts';

describe('iconFromClientName', () => {
  test('maps known clients to brand icons', () => {
    expect(iconFromClientName('claude-code')).toBe('claude');
    expect(iconFromClientName('claude-ai')).toBe('claude');
    expect(iconFromClientName('cursor')).toBe('cursor');
    expect(iconFromClientName('codex-mcp-client')).toBe('openai');
  });
  test.each(['Cursor', 'cursor-vscode'])('maps %s to the Cursor icon', (name) => {
    expect(iconFromClientName(name)).toBe('cursor');
  });
  test('maps ACP registry agent ids to brand icons', () => {
    expect(iconFromClientName('claude-acp')).toBe('claude');
    expect(iconFromClientName('codex-acp')).toBe('openai');
    expect(iconFromClientName('github-copilot-cli')).toBe('github');
    expect(iconFromClientName('cursor')).toBe('cursor');
  });
  test('registry agents outside the first brands have their own icon', () => {
    expect(iconFromClientName('gemini')).toBe('gemini');
    expect(iconFromClientName('opencode')).toBe('opencode');
    expect(iconFromClientName('pi-acp')).toBe('pi');
  });
  test('maps Claude Cowork local-agent-mode-* to claude', () => {
    expect(iconFromClientName('local-agent-mode-open-knowledge')).toBe('claude');
    expect(iconFromClientName('local-agent-mode-some-other-server')).toBe('claude');
  });
  test('maps the name the Claude.ai connector sends to claude', () => {
    expect(iconFromClientName('Anthropic/ClaudeAI')).toBe('claude');
    expect(iconFromClientName('Anthropic-ClaudeAI')).toBe('claude');
  });
  test("maps the name Claude's hosted tool client sends to claude", () => {
    expect(iconFromClientName('Anthropic/Toolbox')).toBe('claude');
  });
  test.each(['Claude Code', ' claude-code ', 'CLAUDE-CODE'])(
    'spacing and case do not matter: %s',
    (name) => {
      expect(iconFromClientName(name)).toBe('claude');
    },
  );
  test.each(['claude-notes-exporter', 'my-cursor-tool', 'codexa'])(
    'a name that only contains a brand is not that brand: %s',
    (name) => {
      expect(iconFromClientName(name)).toBe('bot');
    },
  );
  test('unknown or absent → bot', () => {
    expect(iconFromClientName('mystery-client')).toBe('bot');
    expect(iconFromClientName(undefined)).toBe('bot');
    expect(iconFromClientName('')).toBe('bot');
    expect(iconFromClientName('local-agent-mode')).toBe('bot');
  });
  test('a client named like an object property is unknown, not a brand', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      expect(iconFromClientName(name), name).toBe('bot');
  });
});

describe('displayNameFromClientName', () => {
  test('known clients → brand name', () => {
    expect(displayNameFromClientName('claude-code')).toBe('Claude');
    expect(displayNameFromClientName('local-agent-mode-open-knowledge')).toBe('Claude');
    expect(displayNameFromClientName('cursor')).toBe('Cursor');
    expect(displayNameFromClientName('codex-mcp-client')).toBe('Codex');
  });
  test.each(['Claude', 'Cursor', 'Windsurf', 'Codex', 'Copilot', 'Cline'])(
    'a name already shown as %s keeps its name and icon',
    (name) => {
      expect(displayNameFromClientName(name)).toBe(name);
      expect(iconFromClientName(name)).not.toBe('bot');
    },
  );
  test.each(
    Object.values(AGENT_REGISTRY).flatMap(({ id, acp }) => (acp ? [id, acp.acpAgentId] : [id])),
  )('a supported agent never shows its internal id: %s', (id) => {
    expect(displayNameFromClientName(id)).not.toBe(id);
  });
  test('unknown client → raw sanitized name preserved', () => {
    expect(displayNameFromClientName('some-custom-agent')).toBe('some-custom-agent');
  });
  test.each([
    ['openai-mcp', 'Codex', 'openai'],
    ['ChatGPT', 'Codex', 'openai'],
    ['antigravity-client', 'Gemini', 'gemini'],
    ['openclaw', 'OpenClaw', 'openclaw'],
    ['hermes', 'Hermes', 'hermes'],
    ['LM Studio', 'LM Studio', 'lm-studio'],
    ['gemini-cli-mcp-client', 'Gemini', 'gemini'],
    ['github-copilot-developer', 'Copilot', 'github'],
    ['windsurf-client', 'Windsurf', 'windsurf'],
    ['Visual-Studio-Code', 'Visual Studio Code', 'bot'],
    ['Cursor (via mcp-remote 0.1.31)', 'Cursor', 'cursor'],
    ['some-app (via mcp-remote 0.1.37)', 'some-app', 'bot'],
  ])('%s is shown as %s', (name, label, icon) => {
    expect(displayNameFromClientName(name)).toBe(label);
    expect(iconFromClientName(name)).toBe(icon);
  });
  test('absent/empty → Agent', () => {
    expect(displayNameFromClientName(undefined)).toBe('Agent');
    expect(displayNameFromClientName('   ')).toBe('Agent');
  });
});
