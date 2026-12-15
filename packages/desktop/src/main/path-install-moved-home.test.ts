import { afterAll, describe, expect, test, vi } from 'vitest';
import { commandWrapperPathInBundle } from './bundle-paths.ts';

const { MOVED_HOME } = vi.hoisted(() => ({ MOVED_HOME: '.openknowledge-cloud' }));

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

vi.mock('@inkeep/openknowledge-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core')>();
  return {
    ...actual,
    pathShimHomeDirName: (channel: Parameters<typeof actual.pathShimHomeDirName>[0]) =>
      channel === 'cloud' ? MOVED_HOME : actual.pathShimHomeDirName(channel),
    pathShimBinDir: (channel: Parameters<typeof actual.pathShimBinDir>[0], home: string) =>
      channel === 'cloud' ? `${home}/${MOVED_HOME}/bin` : actual.pathShimBinDir(channel, home),
    pathShimMarkerPath: (...args: Parameters<typeof actual.pathShimMarkerPath>) =>
      args[0] === 'cloud'
        ? `${args[1]}/${MOVED_HOME}/path-install.json`
        : actual.pathShimMarkerPath(...args),
  };
});

import {
  createTempDirFactory,
  dirname,
  ensureCliOnPath,
  existsSync,
  join,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from './path-install.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

function cloudHomeMovedInPlace() {
  const h = makeTempDir('ok-path-moved-home-');
  const exe = join(h, 'OpenKnowledge Cloud.app', 'Contents', 'MacOS', 'OpenKnowledge Cloud');
  const wrapper = commandWrapperPathInBundle(exe, 'cloud', 'darwin');
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, '#!/bin/sh\nexit 0\n');
  const retiredWrapper = join(dirname(wrapper), 'open-knowledge-cloud.sh');
  const bin = join(h, MOVED_HOME, 'bin');
  const oldBin = join(h, '.open-knowledge-cloud', 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(oldBin, { recursive: true });
  symlinkSync(retiredWrapper, join(bin, 'open-knowledge-cloud'));
  symlinkSync(retiredWrapper, join(oldBin, 'open-knowledge-cloud'));
  symlinkSync(wrapper, join(oldBin, 'ok-cloud'));
  writeFileSync(join(oldBin, 'my-tool'), '#!/bin/sh\n');
  writeFileSync(
    join(h, MOVED_HOME, 'env.sh'),
    `# OpenKnowledge Cloud CLI environment — managed file, do not edit.\ncase ":\${PATH}:" in\n  *:"\${HOME}/.open-knowledge-cloud/bin":*) ;;\n  *) export PATH="\${HOME}/.open-knowledge-cloud/bin:\${PATH}" ;;\nesac\n`,
  );
  writeFileSync(
    join(h, '.zshrc'),
    'export FOO=1\n# >>> open-knowledge cloud cli >>>\n[ -f "$HOME/.open-knowledge-cloud/env.sh" ] && . "$HOME/.open-knowledge-cloud/env.sh"\n# <<< open-knowledge cloud cli <<<\n',
  );
  writeFileSync(
    join(h, MOVED_HOME, 'path-install.json'),
    JSON.stringify({
      version: 1,
      installedAt: '2026-11-01T00:00:00.000Z',
      bundleVersion: '0.95.0-cloud.0',
      bundleWrapperPath: retiredWrapper,
      binDir: oldBin,
      envShimPath: join(h, '.open-knowledge-cloud', 'env.sh'),
      rcFiles: [join(h, '.zshrc')],
      rcOptOuts: [],
      pathDiscovery: null,
      extraSymlinks: [],
      consent: { status: 'granted', at: '2026-11-01T00:00:00.000Z' },
    }),
  );
  return { h, exe, wrapper, bin, oldBin };
}

describe('a Cloud home moved to ~/.openknowledge-cloud', () => {
  test('Update points PATH at the folder that exists and removes the old command from both bins', async () => {
    const { h, exe, wrapper, bin, oldBin } = cloudHomeMovedInPlace();

    const result = await ensureCliOnPath({
      executablePath: exe,
      isPackaged: true,
      platform: 'darwin',
      home: h,
      bundleVersion: '0.96.0-cloud.0',
      env: { HOME: h, SHELL: '/bin/zsh' },
      spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
      logger: { event: () => {} },
      consentDecision: { status: 'granted', at: '2026-12-10T00:00:00.000Z' },
    });

    expect(result).toMatchObject({
      status: 'installed',
      summary: expect.stringContaining(
        'Removed the ok-cloud and open-knowledge-cloud commands. Use openknowledge-cloud instead.',
      ),
    });
    expect(readlinkSync(join(bin, 'openknowledge-cloud'))).toBe(wrapper);
    expect(() => lstatSync(join(bin, 'open-knowledge-cloud'))).toThrow();
    expect(() => lstatSync(join(oldBin, 'open-knowledge-cloud'))).toThrow();
    expect(() => lstatSync(join(oldBin, 'ok-cloud'))).toThrow();
    expect(readFileSync(join(oldBin, 'my-tool'), 'utf8')).toBe('#!/bin/sh\n');
    expect(existsSync(oldBin)).toBe(true);
    const envSh = readFileSync(join(h, MOVED_HOME, 'env.sh'), 'utf8');
    expect(envSh).toContain(`\${HOME}/.openknowledge-cloud/bin`);
    expect(envSh).not.toContain('.open-knowledge-cloud');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe(
      'export FOO=1\n# >>> openknowledge cloud cli >>>\n# ! Contents within this block are managed by OpenKnowledge. Do not edit.\n# ! Delete this whole block to opt out — OpenKnowledge will not re-add it.\n[ -f "$HOME/.openknowledge-cloud/env.sh" ] && . "$HOME/.openknowledge-cloud/env.sh"\n# <<< openknowledge cloud cli <<<\n',
    );
  });
});
