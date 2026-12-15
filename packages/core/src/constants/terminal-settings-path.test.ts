import { describe, expect, test } from 'vitest';
import {
  TERMINAL_SETTINGS_REL_RE,
  TERMINAL_SETTINGS_VARIANTS,
  terminalSettingsRelPath,
} from './terminal-settings-path.ts';

describe('terminalSettingsRelPath', () => {
  test('places the settings file under the machine-local terminal dir of the config dir', () => {
    expect(terminalSettingsRelPath('mcp')).toBe(
      '.openknowledge/local/terminal/claude-settings-mcp.json',
    );
  });
});

describe('TERMINAL_SETTINGS_REL_RE', () => {
  test('accepts every path the builder produces', () => {
    for (const variant of TERMINAL_SETTINGS_VARIANTS) {
      expect(TERMINAL_SETTINGS_REL_RE.test(terminalSettingsRelPath(variant)), variant).toBe(true);
    }
  });

  test('refuses the retired dir, other variants, traversal, and unanchored matches', () => {
    for (const path of [
      '.ok/local/terminal/claude-settings-mcp.json',
      '.openknowledge/local/terminal/claude-settings-.json',
      '.openknowledge/local/terminal/claude-settings-tools-mcp.json',
      '.openknowledge/local/terminal/claude-settings-mcp.jsonx',
      'x.open-knowledge/local/terminal/claude-settings-mcp.json',
      '/.openknowledge/local/terminal/claude-settings-mcp.json',
      '../.openknowledge/local/terminal/claude-settings-mcp.json',
      '.openknowledge/local/terminal/../claude-settings-mcp.json',
      'Xopen-knowledge/local/terminal/claude-settings-mcp.json',
      '.openknowledge/local/terminal/claude-settings-mcpXjson',
    ]) {
      expect(TERMINAL_SETTINGS_REL_RE.test(path), path).toBe(false);
    }
  });
});
