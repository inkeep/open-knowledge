import { posix } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const installed = vi.hoisted(() => new Set<string>());
const denied = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => installed.has(String(path)),
    statSync: (path: Parameters<typeof actual.statSync>[0]) => {
      const target = String(path);
      if (denied.has(target)) {
        throw Object.assign(new Error(`EACCES: permission denied, stat '${target}'`), {
          code: 'EACCES',
        });
      }
      if (installed.has(target)) return actual.statSync('.');
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${target}'`), {
        code: 'ENOENT',
      });
    },
  };
});

const { isOwnManagedEntry, isReclaimableOwnEntry } = await import('./editors.ts');

function useLinuxOss(onTestFinished: (cleanup: () => void) => void, installDir: string) {
  const execPath = posix.join(installDir, 'openknowledge-oss');
  const wrapper = posix.join(installDir, 'resources', 'cli', 'bin', 'ok.sh');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalExecPath = process.execPath;
  installed.add(wrapper);
  onTestFinished(() => {
    installed.delete(wrapper);
    if (platform) Object.defineProperty(process, 'platform', platform);
    process.execPath = originalExecPath;
  });
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  process.execPath = execPath;
  return wrapper;
}

describe('the Linux OpenKnowledge-OSS MCP entry reclaim check', () => {
  it('reclaims deleted OSS and custom Linux install folders while rejecting deleted official installs, existing side-by-side builds, unreadable paths and non-layout files', ({
    onTestFinished,
  }) => {
    useLinuxOss(onTestFinished, '/srv/current/OpenKnowledge-OSS');

    for (const allowed of [
      '/opt/OpenKnowledge-OSS/resources/cli/bin/ok.sh',
      '/home/alice/my-oss-build/resources/cli/bin/ok.sh',
      '/home/alice/OpenKnowledge OSS build/resources/cli/bin/ok.sh',
    ]) {
      expect.soft(isOwnManagedEntry({ command: allowed, args: ['mcp'] })).toBe(false);
      expect.soft(isReclaimableOwnEntry({ command: allowed, args: ['mcp'] })).toBe(true);
    }

    const sideBySide = '/home/alice/other-oss/resources/cli/bin/ok.sh';
    installed.add(sideBySide);
    onTestFinished(() => installed.delete(sideBySide));
    expect.soft(isReclaimableOwnEntry({ command: sideBySide, args: ['mcp'] })).toBe(false);

    const unreadable = '/home/alice/denied-oss/resources/cli/bin/ok.sh';
    denied.add(unreadable);
    onTestFinished(() => denied.delete(unreadable));
    expect.soft(isReclaimableOwnEntry({ command: unreadable, args: ['mcp'] })).toBe(false);

    for (const rejected of [
      '/opt/OpenKnowledge/resources/cli/bin/ok.sh',
      '/opt/OpenKnowledge Beta/resources/cli/bin/ok.sh',
      '/opt/OpenKnowledge Cloud/resources/cli/bin/ok.sh',
      '/opt/OpenKnowledge Internal/resources/cli/bin/ok.sh',
      '/opt/OpenKnowledge Internal 0123456789abcdef/resources/cli/bin/ok.sh',
      '/opt/openknowledge-internal-0123456789abcdef/resources/cli/bin/ok.sh',
      '/opt/openknowledge/resources/cli/bin/ok.sh',
      '/tmp/outside/ok.sh',
    ]) {
      expect.soft(isOwnManagedEntry({ command: rejected, args: ['mcp'] })).toBe(false);
      expect.soft(isReclaimableOwnEntry({ command: rejected, args: ['mcp'] })).toBe(false);
    }
  });
});
