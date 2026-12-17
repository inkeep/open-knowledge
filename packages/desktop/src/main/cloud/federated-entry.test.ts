import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManagedServerEntry } from '@inkeep/openknowledge';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { federatedEntryInstalled } from './federated-entry.ts';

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

  test('Stable recognizes a revision 2 launcher from a non-retired family', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(
      federatedEntryInstalled(
        withClaudeEntry({ command: '/bin/sh', args: ['-l', '-c', '# ok-mcp-v2\nexec ok mcp'] }),
      ),
    ).toBe(true);
  });

  test.each([
    ['stable', 'openknowledge', '# ok-mcp-v6'],
    ['beta', 'openknowledge-beta', '# ok-mcp-beta-v6'],
    ['cloud', 'openknowledge-cloud', '# ok-mcp-cloud-v6'],
  ])('%s counts its revision 6 launcher as connected', (channel, command, marker) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const home = withClaudeEntry(
      { command: '/bin/sh', args: ['-l', '-c', `${marker}\nexec ${command} mcp`] },
      command,
    );
    expect(federatedEntryInstalled(home)).toBe(true);
  });

  test('OSS rejects shell launchers even under its own editor key', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    for (const marker of ['# ok-mcp-v6', '# ok-mcp-oss-v6']) {
      const home = withClaudeEntry(
        { command: '/bin/sh', args: ['-l', '-c', `${marker}\nexec openknowledge mcp`] },
        'openknowledge-oss',
      );
      expect(federatedEntryInstalled(home)).toBe(false);
    }
  });

  test('a historical setup answer is not a connection when the editor entry is gone', () => {
    const home = withClaudeEntry({ command: 'unrelated', args: [] }, 'other');
    expect(federatedEntryInstalled(home)).toBe(false);
  });

  test('distinguishes current and retired launchers in Standard or Cloud channel', () => {
    const retiredHome = withClaudeEntry({
      command: '/bin/sh',
      args: ['-l', '-c', '# ok-mcp-cloud-v1\nexec ok mcp --sqlite'],
    });
    expect(federatedEntryInstalled(retiredHome)).toBe(false);

    const activeStandardHome = withClaudeEntry(
      buildManagedServerEntry({ mode: 'published', platformName: 'darwin' }),
    );
    expect(federatedEntryInstalled(activeStandardHome)).toBe(true);

    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const retiredCloudHome = withClaudeEntry(
      {
        command: '/bin/sh',
        args: ['-l', '-c', '# ok-mcp-cloud-v1\nexec openknowledge-cloud mcp --sqlite'],
      },
      'openknowledge-cloud',
    );
    expect(federatedEntryInstalled(retiredCloudHome)).toBe(false);

    const workingCloudV5Home = withClaudeEntry(
      {
        command: '/bin/sh',
        args: ['-l', '-c', '# ok-mcp-cloud-v5\nexec openknowledge-cloud mcp'],
      },
      'openknowledge-cloud',
    );
    expect(federatedEntryInstalled(workingCloudV5Home)).toBe(true);

    const activeCloudHome = withClaudeEntry(
      buildManagedServerEntry({ mode: 'published', platformName: 'darwin' }),
      'openknowledge-cloud',
    );
    expect(federatedEntryInstalled(activeCloudHome)).toBe(true);
  });
});
