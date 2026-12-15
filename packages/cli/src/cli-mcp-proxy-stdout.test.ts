import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';

const CLI_SOURCE = resolve(import.meta.dirname, 'cli.ts');
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const BRIDGE_LOG_PROBE = pathToFileURL(
  resolve(import.meta.dirname, '../tests/support/cloud-bridge-log-probe.test-helper.ts'),
).href;
const RESOURCE = 'https://cloud-bridge-log-probe.invalid/mcp';
const TEST_TIMEOUT_MS = 60_000;
const WINDOWS_SYSTEM_ENV = ['SystemRoot', 'windir'] as const;

let home: string | undefined;

afterEach(() => {
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function childEnv(isolatedHome: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    NO_COLOR: '1',
  };
  for (const name of WINDOWS_SYSTEM_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

test(
  'a console log line written while host mcp-proxy runs goes to stderr, not stdout',
  () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-mcp-proxy-stdio-logs-')));
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        TSX,
        '--import',
        BRIDGE_LOG_PROBE,
        '--conditions=development',
        CLI_SOURCE,
        'host',
        'mcp-proxy',
        '--resource',
        RESOURCE,
      ],
      {
        cwd: home,
        env: childEnv(home),
        encoding: 'utf-8',
        input: '',
        timeout: TEST_TIMEOUT_MS - 10_000,
      },
    );
    const transcript = `status: ${result.status}, signal: ${result.signal}, error: ${result.error?.message}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;

    expect(result.status, transcript).toBe(0);
    expect(result.stdout, transcript).toBe('');
    expect(result.stderr, transcript).toContain(`cloud bridge serving ${RESOURCE}`);
  },
  TEST_TIMEOUT_MS,
);
