import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManagedServerEntry } from '@inkeep/openknowledge';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { federatedEntryInstalled, isExternalAgentConnected } from './federated-entry.ts';

const homes: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function withClaudeEntry(entry: Record<string, unknown>, key = 'openknowledge'): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-federated-entry-'));
  homes.push(dir);
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { [key]: entry } }));
  return dir;
}

describe('federatedEntryInstalled', () => {
  test('the current launcher counts', () => {
    expect(
      federatedEntryInstalled(
        withClaudeEntry(buildManagedServerEntry({ mode: 'published', platformName: 'darwin' })),
      ),
    ).toBe(true);
  });

  test('a retired --sqlite launcher does not count as connected', () => {
    expect(
      federatedEntryInstalled(
        withClaudeEntry({
          command: '/bin/sh',
          args: ['-l', '-c', '# ok-mcp-cloud-v1\nexec ok mcp --sqlite'],
        }),
      ),
    ).toBe(false);
  });

  test('an older launcher that still serves the old tools does not', () => {
    expect(
      federatedEntryInstalled(
        withClaudeEntry({ command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v2\nexec ok mcp'] }),
      ),
    ).toBe(false);
  });

  test('isExternalAgentConnected ignores a stale configured status only for retired launchers in Standard or Cloud channel', () => {
    const retiredHome = withClaudeEntry({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-cloud-v1\nexec ok mcp --sqlite'],
    });
    expect(isExternalAgentConnected(retiredHome, true)).toBe(false);

    const activeStandardHome = withClaudeEntry(
      buildManagedServerEntry({ mode: 'published', platformName: 'darwin' }),
    );
    expect(isExternalAgentConnected(activeStandardHome, false)).toBe(true);

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const retiredCloudHome = withClaudeEntry(
      {
        command: '/bin/sh',
        args: ['-l', '-c', '# ok-mcp-cloud-v1\nexec openknowledge-cloud mcp --sqlite'],
      },
      'openknowledge-cloud',
    );
    expect(isExternalAgentConnected(retiredCloudHome, true)).toBe(false);

    const workingCloudV5Home = withClaudeEntry(
      {
        command: '/bin/sh',
        args: ['-l', '-c', '# ok-mcp-cloud-v5\nexec openknowledge-cloud mcp'],
      },
      'openknowledge-cloud',
    );
    expect(isExternalAgentConnected(workingCloudV5Home, true)).toBe(true);

    const activeCloudHome = withClaudeEntry(
      buildManagedServerEntry({ mode: 'published', platformName: 'darwin' }),
      'openknowledge-cloud',
    );
    expect(isExternalAgentConnected(activeCloudHome, false)).toBe(true);
  });
});
