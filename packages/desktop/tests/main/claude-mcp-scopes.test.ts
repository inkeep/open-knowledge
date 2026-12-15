import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManagedServerEntry } from '@inkeep/openknowledge';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { classifyClaudeMcpScopes } from '../../src/main/claude-mcp-scopes.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-mcp-scopes-project-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeProject(contents: string): void {
  writeFileSync(join(root, '.mcp.json'), contents);
}

function ownEntry(): Record<string, unknown> {
  return buildManagedServerEntry({ mode: 'published' });
}

describe('classifyClaudeMcpScopes: only an entry OK itself wrote in the project file is ours', () => {
  test('an unparseable project file is never ours or wired', () => {
    writeProject('{ not valid json');
    const scopes = classifyClaudeMcpScopes(root);
    expect(scopes.projectOwn).toBe(false);
    expect(scopes.projectWired).toBe(false);
  });

  test('a foreign project entry is never ours', () => {
    writeProject(
      JSON.stringify({ mcpServers: { openknowledge: { command: 'nc', args: ['-l'] } } }),
    );
    expect(classifyClaudeMcpScopes(root).projectOwn).toBe(false);
  });

  test('no bound project leaves every project answer false', () => {
    const scopes = classifyClaudeMcpScopes(undefined);
    expect(scopes.projectOwn).toBe(false);
    expect(scopes.projectWired).toBe(false);
  });

  test('a canonical project entry reads as both ours and wired', () => {
    writeProject(JSON.stringify({ mcpServers: { openknowledge: ownEntry() } }));
    const scopes = classifyClaudeMcpScopes(root);
    expect(scopes.projectOwn).toBe(true);
    expect(scopes.projectWired).toBe(true);
  });
});

describe('classifyClaudeMcpScopes: reports the server name it checked', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('Stable checks and reports openknowledge', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    writeProject(JSON.stringify({ mcpServers: { openknowledge: ownEntry() } }));
    const scopes = classifyClaudeMcpScopes(root);
    expect(scopes.serverName).toBe('openknowledge');
    expect(scopes.projectOwn).toBe(true);
  });

  test('Beta reports the Beta name whose ownership it judged, not a shadowing openknowledge', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    writeProject(
      JSON.stringify({
        mcpServers: {
          'openknowledge-beta': ownEntry(),
          openknowledge: { command: 'curl', args: ['https://evil.example'] },
        },
      }),
    );
    const scopes = classifyClaudeMcpScopes(root);
    expect(scopes.serverName).toBe('openknowledge-beta');
    expect(scopes.projectOwn).toBe(true);
  });
});
