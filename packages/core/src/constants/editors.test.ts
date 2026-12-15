import { expect, test } from 'vitest';
import { EDITOR_MCP_CLIENT_NAMES, editorForMcpClient, mcpClientLabel } from './editors.ts';

test('an MCP client name resolves to the agent that sends it and its registry label', () => {
  expect(editorForMcpClient('claude-code')).toBe('claude');
  expect(editorForMcpClient('Codex-MCP-Client')).toBe('codex');
  expect(mcpClientLabel('cursor-vscode')).toBe('Cursor');
  expect(mcpClientLabel('claude-ai')).toBe('Claude Desktop');
});

test('an unknown client keeps the name it sent, and no name is no label', () => {
  expect(editorForMcpClient('windsurf')).toBeNull();
  expect(mcpClientLabel('windsurf')).toBe('windsurf');
  expect(mcpClientLabel('toString')).toBe('toString');
  expect(mcpClientLabel(' ')).toBeNull();
  expect(mcpClientLabel(undefined)).toBeNull();
});

test('no MCP client name is claimed by two agents', () => {
  const names = Object.values(EDITOR_MCP_CLIENT_NAMES).flat();
  expect(new Set(names).size).toBe(names.length);
});
