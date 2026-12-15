import {
  agentCliCommandPathId,
  buildConnectionsView,
  CENTRAL_SKILL_STORE_PATH_ID,
  editorPathId,
} from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { connectionPathDisplay } from './agent-connection-paths.ts';

describe('connectionPathDisplay', () => {
  test('names the project config file per editor', () => {
    expect(connectionPathDisplay(editorPathId('editor-project-config', 'claude'))).toBe(
      '.mcp.json',
    );
    expect(connectionPathDisplay(editorPathId('editor-project-config', 'codex'))).toBe(
      '.codex/config.toml',
    );
    expect(connectionPathDisplay(editorPathId('editor-project-config', 'opencode'))).toBe(
      'opencode.json',
    );
  });

  test('names the installed folder for a project skill, not just its root', () => {
    expect(connectionPathDisplay(editorPathId('editor-project-skill-root', 'codex'))).toBe(
      '.agents/skills/openknowledge/',
    );
  });

  test('names the openknowledge skill folder in user scope, at its own or shared root', () => {
    expect(connectionPathDisplay(editorPathId('editor-user-skill-root', 'copilot'))).toBe(
      '~/.copilot/skills/openknowledge/',
    );
    expect(connectionPathDisplay(editorPathId('editor-user-skill-root', 'cursor'))).toBe(
      '~/.cursor/skills/openknowledge/',
    );
    expect(connectionPathDisplay(editorPathId('editor-user-skill-root', 'codex'))).toBe(
      '~/.agents/skills/openknowledge/',
    );
  });

  test('names the openknowledge folder in the shared skill store', () => {
    expect(connectionPathDisplay(CENTRAL_SKILL_STORE_PATH_ID)).toBe(
      '~/.agents/skills/openknowledge/',
    );
  });

  test('declines the user-config family rather than guessing', () => {
    expect(connectionPathDisplay(editorPathId('editor-user-config', 'codex'))).toBeNull();
  });

  test('declines CLI commands because they have no file path', () => {
    expect(connectionPathDisplay(agentCliCommandPathId('codex'))).toBeNull();
  });

  test('returns null for absent and unparseable ids', () => {
    expect(connectionPathDisplay(undefined)).toBeNull();
    expect(connectionPathDisplay('not-a-path-id')).toBeNull();
    expect(connectionPathDisplay('editor-project-config:nope')).toBeNull();
  });

  test('a shared file is named by its owner, not by the agent reading it', () => {
    const row = buildConnectionsView({ agentIds: ['copilot'] }).rows[0];
    const cell = row?.scopes
      .flatMap((group) => group.cells)
      .find((candidate) => candidate.satisfierId === 'copilot/mcp/project/config-entry');
    expect(cell).toBeDefined();
    expect(connectionPathDisplay(cell?.pathId)).toBe('.mcp.json');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('the Pi brain bridge file', () => {
    test.each([
      ['openknowledge', '.pi/extensions/openknowledge.ts'],
      ['openknowledge-beta', '.pi/extensions/openknowledge-beta.ts'],
      ['openknowledge-cloud', '.pi/extensions/openknowledge-cloud.ts'],
    ])('is the running app’s own extension when its command is %s', (cliCommandName, path) => {
      vi.stubGlobal('window', { okDesktop: { cliCommandName } });
      expect(connectionPathDisplay(editorPathId('editor-project-config', 'pi'))).toBe(path);
    });

    test('is the Stable extension without a desktop bridge', () => {
      expect(connectionPathDisplay(editorPathId('editor-project-config', 'pi'))).toBe(
        '.pi/extensions/openknowledge.ts',
      );
    });
  });
});
