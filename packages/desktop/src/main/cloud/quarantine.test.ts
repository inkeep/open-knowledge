import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { afterEach, describe, expect, test } from 'vitest';
import { runningAsRoot } from '../../../../../test-support/capabilities.test-helper.ts';
import { createDownloadQuarantine, quarantineValue } from './quarantine.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fileWith(bytes: string, name = 'plan.zip'): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-quarantine-'));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

function errnoNumber(name: string): number {
  for (const [code, [entry]] of getSystemErrorMap()) if (entry === name) return -code;
  throw new Error(`no errno is named ${name}`);
}

function exitedWith(stderr: string) {
  return (
    file: string,
    args: readonly string[],
    callback: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const cmd = [file, ...args].join(' ');
    callback(
      Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
        code: 1,
        killed: false,
        signal: null,
        cmd,
      }),
      '',
      stderr,
    );
  };
}

describe('the macOS downloaded-from-the-internet mark', () => {
  test('is written in the flags;time;agent; form browsers write, with the time in hex seconds', () => {
    expect(quarantineValue(Date.UTC(2026, 9, 15) + 999, 'OpenKnowledge')).toBe(
      `0081;${Math.floor(Date.UTC(2026, 9, 15) / 1000).toString(16)};OpenKnowledge;`,
    );
  });

  test('does not run xattr on Linux', async () => {
    const calls: string[][] = [];
    const quarantine = createDownloadQuarantine({
      agent: 'OpenKnowledge',
      platform: 'linux',
      execFile: (_file, args, callback) => {
        calls.push([...args]);
        callback(null, '', '');
      },
    });

    await quarantine('/downloads/plan.zip');

    expect(calls).toEqual([]);
  });

  test('passes the file to xattr as its own argument, named by the build that downloaded it', async () => {
    const calls: { file: string; args: string[] }[] = [];
    const quarantine = createDownloadQuarantine({
      agent: 'OpenKnowledge Cloud',
      platform: 'darwin',
      now: () => 0x6000_0000 * 1000,
      execFile: (file, args, callback) => {
        calls.push({ file, args: [...args] });
        callback(null, '', '');
      },
    });

    await quarantine('/downloads/bad; name.zip');

    expect(calls).toEqual([
      {
        file: '/usr/bin/xattr',
        args: [
          '-w',
          'com.apple.quarantine',
          '0081;60000000;OpenKnowledge Cloud;',
          '/downloads/bad; name.zip',
        ],
      },
    ]);
  });

  test('names why xattr failed by its errno, never by its exit status or its message', async () => {
    const failure = (execFile: Parameters<typeof createDownloadQuarantine>[0]['execFile']) =>
      createDownloadQuarantine({ agent: 'OpenKnowledge', platform: 'darwin', execFile })(
        '/downloads/.a.okdownload',
      ).then(
        () => null,
        (err: Error & { code?: unknown }) => ({ ...err, message: err.message }),
      );

    const failures = await Promise.all([
      failure(
        exitedWith(
          `xattr: [Errno ${errnoNumber('ENOTSUP')}] Operation not supported: '/downloads/.a.okdownload'\n`,
        ),
      ),
      failure(
        exitedWith(
          `xattr: [Errno ${errnoNumber('EACCES')}] Permission denied: '/downloads/.a.okdownload'\n`,
        ),
      ),
      failure(exitedWith('xattr: No such file: /downloads/.a.okdownload\n')),
      failure(exitedWith('usage: xattr [-slz] file [file ...]\n')),
      failure((file, args, callback) => {
        callback(
          Object.assign(new Error(`spawn ${file} ENOENT`), {
            errno: -errnoNumber('ENOENT'),
            code: 'ENOENT',
            syscall: `spawn ${file}`,
            path: file,
            spawnargs: [...args],
            cmd: [file, ...args].join(' '),
          }),
          '',
          '',
        );
      }),
    ]);

    expect(failures.map((failed) => failed?.code ?? null)).toEqual([
      'ENOTSUP',
      'EACCES',
      'ENOENT',
      null,
      'spawn-ENOENT',
    ]);
    expect(JSON.stringify(failures)).not.toContain('okdownload');
  });

  test('gives up on an xattr that never exits, and says it timed out', async () => {
    const quarantine = createDownloadQuarantine({
      agent: 'OpenKnowledge',
      platform: 'darwin',
      timeoutMs: 20,
      execFile: () => undefined,
    });

    await expect(quarantine('/downloads/plan.zip')).rejects.toMatchObject({ code: 'timeout' });
  });

  test.runIf(process.platform === 'darwin')(
    'leaves the real file carrying the mark macOS reads, and names a file that is gone',
    async () => {
      const path = fileWith('zip bytes');
      const quarantine = createDownloadQuarantine({
        agent: 'OpenKnowledge',
        now: () => 0x6000_0000 * 1000,
      });

      await quarantine(path);

      expect({
        mark: execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], {
          encoding: 'utf8',
        }).trim(),
        gone: await quarantine(join(dirname(path), 'gone.zip')).catch(
          (err: { code?: unknown }) => err.code,
        ),
      }).toEqual({ mark: '0081;60000000;OpenKnowledge;', gone: 'ENOENT' });
    },
  );

  test.runIf(process.platform === 'darwin' && !runningAsRoot)(
    'names the real refusal of a file it may not change',
    async () => {
      const path = fileWith('zip bytes');
      chmodSync(path, 0o444);

      await expect(
        createDownloadQuarantine({ agent: 'OpenKnowledge' })(path),
      ).rejects.toMatchObject({ code: 'EACCES' });
    },
  );
});
