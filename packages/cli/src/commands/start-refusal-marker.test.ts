import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findStartErrorMarker } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';

const CLI_PACKAGE_ROOT = join(import.meta.dirname, '..', '..');

let sandbox: string;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'ok-start-refusal-marker-')));
  writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
  mkdirSync(join(sandbox, 'home'));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

test('a start refused before it opens the folder names its reason as a structured refusal for a non-terminal reader that is not the background host', () => {
  const folder = join(sandbox, 'field-notes');
  mkdirSync(folder);
  writeFileSync(join(folder, 'note.md'), '# Field notes\n', 'utf-8');
  const { OPENKNOWLEDGE_CHANNEL: _channel, ...env } = process.env;

  const result = spawnSync(
    'node',
    [
      '--import',
      'tsx',
      '--conditions=development',
      '-e',
      `
      process.argv = [process.execPath, process.cwd() + '/src/cli.ts', ...${JSON.stringify(['--cwd', folder, 'start', '--port', '0', '--only', 'server'])}];
      await import('./src/cli.ts');
      `,
    ],
    {
      cwd: CLI_PACKAGE_ROOT,
      env: {
        ...env,
        NO_COLOR: '1',
        HOME: join(sandbox, 'home'),
        USERPROFILE: join(sandbox, 'home'),
        OK_TEST_STATE_ROOT: join(sandbox, 'state'),
      },
      encoding: 'utf-8',
      timeout: 50_000,
      killSignal: 'SIGKILL',
    },
  );

  expect(result.status).toBe(1);
  expect(findStartErrorMarker(result.stderr)).toEqual({
    kind: 'project-open-refused',
    message: expect.stringContaining("This directory isn't set up yet."),
  });
}, 60_000);
