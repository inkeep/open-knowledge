import { afterAll, describe, expect, test, vi } from 'vitest';
import { macAppBundle } from './mac-app-bundle.test-helper.ts';
import {
  createTempDirFactory,
  existsSync,
  join,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  tmpdir,
  writeFileSync,
} from './path-install.test-helper.ts';

const previousChannel = vi.hoisted(() => {
  const previous = process.env.OPENKNOWLEDGE_CHANNEL;
  process.env.OPENKNOWLEDGE_CHANNEL = 'dev';
  return previous;
});

import { ensureCliOnPath, pathInstallMarkerPath } from './path-install.test-helper.ts';

afterAll(() => {
  if (previousChannel === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
  else process.env.OPENKNOWLEDGE_CHANNEL = previousChannel;
});

const STABLE_APP = macAppBundle(
  createTempDirFactory(afterAll)('ok-dev-path-install-app-'),
  'OpenKnowledge',
  ['ok.sh', 'openknowledge.sh'],
);
const STABLE_EXE = STABLE_APP.executablePath;
const STABLE_WRAPPER = STABLE_APP.launcher('openknowledge.sh');

describe('forced PATH install from a dev build', () => {
  test('lands in the dev home under dev command names, leaving Stable untouched', async () => {
    const userHome = mkdtempSync(join(tmpdir(), 'ok-dev-path-install-'));
    const zshrc = join(userHome, '.zshrc');
    const stableBlock = '# >>> open-knowledge cli >>>\nstable\n# <<< open-knowledge cli <<<\n';
    writeFileSync(zshrc, stableBlock);

    const result = await ensureCliOnPath({
      executablePath: STABLE_EXE,
      isPackaged: false,
      forceEnv: '1',
      platform: 'darwin',
      home: userHome,
      bundleVersion: '0.0.0-dev',
      env: { HOME: userHome, SHELL: '/bin/zsh' },
      spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
      consentDecision: { status: 'granted', at: '2026-10-13T00:00:00.000Z' },
    });

    expect(result.status).toBe('installed');
    const devRoot = join(userHome, '.openknowledge-dev');
    expect(pathInstallMarkerPath(userHome)).toBe(join(devRoot, 'path-install.json'));
    expect(readlinkSync(join(devRoot, 'bin', 'openknowledge-dev'))).toBe(STABLE_WRAPPER);
    expect(existsSync(join(devRoot, 'bin', 'ok-dev'))).toBe(false);
    expect(readFileSync(join(devRoot, 'env.sh'), 'utf8')).toContain(
      '$' + '{HOME}/.openknowledge-dev/bin',
    );
    const rc = readFileSync(zshrc, 'utf8');
    expect(rc).toContain(stableBlock);
    expect(rc).toContain('# >>> openknowledge dev cli >>>');
    expect(existsSync(join(userHome, '.openknowledge'))).toBe(false);
    expect(
      existsSync(
        join(userHome, 'Library', 'Application Support', 'OpenKnowledge', 'path-install.json'),
      ),
    ).toBe(false);
  });
});
