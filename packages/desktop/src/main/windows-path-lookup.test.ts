import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { realProbeTimers } from './probe-spawn.ts';
import { lookUpOnWindowsPath, spawnPathLookup } from './windows-path-lookup.ts';

const PRINTS_WHERE_OUTPUT = [
  "process.stdout.write('C:\\\\Users\\\\alice\\\\Tools\\\\Power');",
  "setTimeout(() => process.stdout.write('Shell\\\\pwsh.exe\\r\\nC:\\\\Other\\\\pwsh.exe\\r\\n'), 20);",
].join('\n');

const CHILD_ENV = { SystemRoot: process.env.SystemRoot };

describe('looking a command up on the Windows PATH', () => {
  it('reads the first executable from everything the lookup process printed before it closed', async () => {
    const answer = await lookUpOnWindowsPath(
      () => spawnPathLookup(process.execPath, ['-e', PRINTS_WHERE_OUTPUT], CHILD_ENV),
      'C:\\Windows\\System32\\where.exe',
      'pwsh',
      realProbeTimers,
    );

    expect(answer).toEqual({
      kind: 'answered',
      path: 'C:\\Users\\alice\\Tools\\PowerShell\\pwsh.exe',
    });
  });

  it('answers not found when the lookup process exits with the no-match code', async () => {
    const answer = await lookUpOnWindowsPath(
      () =>
        spawnPathLookup(
          process.execPath,
          ['-e', "process.stdout.write('C:\\\\Tools\\\\pwsh.exe\\r\\n'); process.exitCode = 1;"],
          CHILD_ENV,
        ),
      'C:\\Windows\\System32\\where.exe',
      'pwsh',
      realProbeTimers,
    );

    expect(answer).toEqual({ kind: 'answered', path: null });
  });

  it('gives no answer when the lookup process exits with an error code instead of a match or a miss', async () => {
    const answer = await lookUpOnWindowsPath(
      () => spawnPathLookup(process.execPath, ['-e', 'process.exitCode = 2;'], CHILD_ENV),
      'C:\\Windows\\System32\\where.exe',
      'pwsh',
      realProbeTimers,
    );

    expect(answer).toEqual({ kind: 'no-answer' });
  });

  it('gives no answer when the lookup process closes without an exit code', async () => {
    const answer = await lookUpOnWindowsPath(
      () => ({
        onOutput: () => {},
        onClose: (cb) => queueMicrotask(() => cb(null)),
        onError: () => {},
        kill: () => {},
      }),
      'C:\\Windows\\System32\\where.exe',
      'pwsh',
      realProbeTimers,
    );

    expect(answer).toEqual({ kind: 'no-answer' });
  });

  it.skipIf(process.platform === 'win32')(
    'settles as not found without an unhandled error when the process table has no descriptors left for the spawn',
    () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-where-emfile-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const moduleUrl = (name: string) =>
        JSON.stringify(pathToFileURL(join(import.meta.dirname, name)).href);
      const script = [
        `const { lookUpOnWindowsPath, spawnPathLookup } = await import(${moduleUrl('windows-path-lookup.ts')});`,
        `const { realProbeTimers } = await import(${moduleUrl('probe-spawn.ts')});`,
        `const { getLogger } = await import(${moduleUrl('desktop-logger.ts')});`,
        "const { openSync } = await import('node:fs');",
        "getLogger('windows-terminal-shells').info('opened before the descriptor table fills');",
        'const exhaust = () => { try { for (;;) openSync(process.execPath, "r"); } catch (err) { return err.code; } };',
        'const before = exhaust();',
        "const answer = await lookUpOnWindowsPath(() => spawnPathLookup(process.execPath, ['-e', ''], {}), 'where.exe', 'pwsh', realProbeTimers, 5000);",
        'await new Promise((resolve) => setImmediate(resolve));',
        'process.stdout.write(JSON.stringify({ before, answer, after: exhaust() }));',
        'process.exit(0);',
      ].join('\n');

      const run = spawnSync(
        '/bin/sh',
        ['-c', 'ulimit -n 256 && exec "$0" --input-type=module -e "$1"', process.execPath, script],
        { env: { HOME: home }, encoding: 'utf8', timeout: 15_000 },
      );

      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
      expect(JSON.parse(run.stdout)).toEqual({
        before: 'EMFILE',
        answer: { kind: 'no-answer' },
        after: 'EMFILE',
      });
    },
    30_000,
  );
});
