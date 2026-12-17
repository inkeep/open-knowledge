import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export function ossBundle(root: string, appDir: string) {
  const base = join(root, appDir, 'OpenKnowledge-OSS.app', 'Contents');
  const bin = join(base, process.platform === 'darwin' ? 'Resources' : 'resources', 'cli', 'bin');
  mkdirSync(bin, { recursive: true });
  const wrapper = join(bin, process.platform === 'win32' ? 'openknowledge-oss.cmd' : 'ok.sh');
  writeFileSync(wrapper, '', { mode: 0o755 });
  const execPath =
    process.platform === 'darwin'
      ? join(base, 'MacOS', 'OpenKnowledge-OSS')
      : join(base, process.platform === 'win32' ? 'OpenKnowledge-OSS.exe' : 'openknowledge-oss');
  return { wrapper, execPath };
}

export function expectedOssLauncher(wrapper: string) {
  return process.platform === 'win32'
    ? {
        command: 'powershell',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `& '${wrapper}' mcp; exit $LASTEXITCODE`,
        ],
      }
    : { command: wrapper, args: ['mcp'] };
}

export function useOssWrapper(root: string) {
  const { wrapper, execPath } = ossBundle(root, 'Apps with spaces');
  const original = process.execPath;
  onTestFinished(() => {
    process.execPath = original;
  });
  process.execPath = execPath;
  return wrapper;
}
