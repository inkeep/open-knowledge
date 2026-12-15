import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findStartErrorMarker } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { markBrainConverted, openLocalBrain } from '@inkeep/openknowledge-local-brain';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { START_BRAIN_CONVERTED_EXIT_CODE } from '../constants.ts';

const CLI_PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const CLOUD_TARGET = {
  projectUrl: 'https://openknowledge.ai/p/acme/handbook',
  cloudProjectId: 'cloud-project-1',
  attemptId: 'attempt-1',
};

function runStart(args: readonly string[]) {
  return spawnSync(
    'node',
    [
      '--import',
      'tsx',
      '--conditions=development',
      '-e',
      `
      process.argv = [process.execPath, process.cwd() + '/src/cli.ts', ...${JSON.stringify(args)}];
      await import('./src/cli.ts');
      `,
    ],
    { cwd: CLI_PACKAGE_ROOT, env: { ...process.env, NO_COLOR: '1' }, encoding: 'utf-8' },
  );
}

describe('open-knowledge start on a brain moved to the Cloud', () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'ok-start-converted-')));
    writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
    mkdirSync(join(sandbox, 'home'));
    vi.stubEnv('HOME', join(sandbox, 'home'));
    vi.stubEnv('USERPROFILE', join(sandbox, 'home'));
    vi.stubEnv('OK_TEST_STATE_ROOT', join(sandbox, 'state'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  function expectConvertedRefusal(result: ReturnType<typeof runStart>) {
    expect(result.status).toBe(START_BRAIN_CONVERTED_EXIT_CODE);
    expect(findStartErrorMarker(result.stderr)).toEqual({
      kind: 'project-converted',
      conversion: { state: 'converted', projectUrl: CLOUD_TARGET.projectUrl },
    });
    expect(result.stderr).toContain(`Open it in the cloud: ${CLOUD_TARGET.projectUrl}`);
  }

  test('a folder reports the move and its Cloud brain as a structured refusal a non-terminal reader can parse', async () => {
    const folder = join(sandbox, 'handbook');
    mkdirSync(join(folder, '.openknowledge'), { recursive: true });
    writeFileSync(join(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    writeFileSync(join(folder, 'note.md'), '# Note\n', 'utf-8');
    const brain = await openLocalBrain({ projectDir: folder, folder });
    brain.close();
    await markBrainConverted(folder, CLOUD_TARGET);

    expectConvertedRefusal(runStart(['--cwd', folder, 'start', '--port', '0', '--only', 'server']));
  }, 60_000);
});
