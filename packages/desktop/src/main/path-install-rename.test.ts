import { afterAll, describe, expect, test } from 'vitest';
import { macAppBundle } from './mac-app-bundle.test-helper.ts';
import {
  computePathInstallStatus,
  createTempDirFactory,
  dirname,
  ensureCliOnPath,
  existsSync,
  join,
  lstatSync,
  mkdirSync,
  pathInstallMarkerPath,
  readFileSync,
  readlinkSync,
  removePathShimFromRcFiles,
  symlinkSync,
  writeFileSync,
} from './path-install.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

const APP = macAppBundle(makeTempDir('ok-path-rename-app-'), 'OpenKnowledge', [
  'ok.sh',
  'openknowledge.sh',
]);
const WRAPPER = APP.launcher('openknowledge.sh');
const RETIRED_WRAPPER = join(dirname(WRAPPER), 'open-knowledge.sh');
const GRANTED = { status: 'granted', at: '2026-11-01T00:00:00.000Z' } as const;
const DECLINED = { status: 'declined', at: '2026-11-01T00:00:00.000Z' } as const;

const MANAGED_HINT =
  '# ! Contents within this block are managed by OpenKnowledge. Do not edit.\n# ! Delete this whole block to opt out — OpenKnowledge will not re-add it.';
const RETIRED_SOURCE_LINE =
  '[ -f "$HOME/.open-knowledge/env.sh" ] && . "$HOME/.open-knowledge/env.sh"';
const SOURCE_LINE = '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"';
const RETIRED_BLOCK = `# >>> open-knowledge cli >>>\n${MANAGED_HINT}\n${RETIRED_SOURCE_LINE}\n# <<< open-knowledge cli <<<\n`;
const CURRENT_BLOCK = `# >>> openknowledge cli >>>\n${MANAGED_HINT}\n${SOURCE_LINE}\n# <<< openknowledge cli <<<\n`;
const RETIRED_FISH_BIN = '"$HOME/.open-knowledge/bin"';
const FISH_BIN = '"$HOME/.openknowledge/bin"';
const RETIRED_FISH_BLOCK = `# >>> open-knowledge cli >>>\n${MANAGED_HINT}\nif test -d ${RETIRED_FISH_BIN}\n  if not contains ${RETIRED_FISH_BIN} $PATH\n    set -gx PATH ${RETIRED_FISH_BIN} $PATH\n  end\nend\n# <<< open-knowledge cli <<<\n`;
const ENV_SH = `# OpenKnowledge CLI environment — managed file, do not edit.\ncase ":\${PATH}:" in\n  *:"\${HOME}/.open-knowledge/bin":*) ;;\n  *) export PATH="\${HOME}/.open-knowledge/bin:\${PATH}" ;;\nesac\n`;

type Consent = typeof GRANTED | typeof DECLINED;

interface InstallOfToday {
  readonly h: string;
  readonly bin: string;
  readonly rcFiles: Record<string, string>;
}

function installOfToday(
  consent: Consent | 'none' | 'no-marker',
  extra: { fish?: string } = {},
): InstallOfToday {
  const h = makeTempDir('ok-path-rename-');
  const bin = join(h, '.open-knowledge', 'bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(RETIRED_WRAPPER, join(bin, 'open-knowledge'));
  writeFileSync(join(h, '.open-knowledge', 'env.sh'), ENV_SH);
  const rcFiles = {
    [join(h, '.zshrc')]: `export FOO=1\n\n${RETIRED_BLOCK}\nalias ll='ls -la'\n`,
    [join(h, '.zprofile')]: `${RETIRED_BLOCK}`,
    [join(h, '.bash_profile')]: `export BAR=1\n\n${RETIRED_BLOCK}`,
  };
  for (const [path, text] of Object.entries(rcFiles)) writeFileSync(path, text);
  const fishPath = join(h, '.config', 'fish', 'conf.d', 'open-knowledge.fish');
  if (extra.fish !== undefined) {
    mkdirSync(dirname(fishPath), { recursive: true });
    writeFileSync(fishPath, extra.fish);
  }
  if (consent !== 'no-marker') {
    const markerPath = pathInstallMarkerPath(h, 'darwin', {});
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        installedAt: '2026-11-01T00:00:00.000Z',
        bundleVersion: '0.95.0',
        bundleWrapperPath: RETIRED_WRAPPER,
        binDir: bin,
        envShimPath: join(h, '.open-knowledge', 'env.sh'),
        rcFiles: [...Object.keys(rcFiles), ...(extra.fish === undefined ? [] : [fishPath])],
        rcOptOuts: [],
        rcPending: [],
        rcFailuresReported: [],
        pathDiscovery: null,
        extraSymlinks: [],
        ...(consent === 'none' ? {} : { consent }),
      }),
    );
  }
  return { h, bin, rcFiles };
}

function launch(h: string, shell = '/bin/zsh') {
  return ensureCliOnPath({
    executablePath: APP.executablePath,
    isPackaged: true,
    platform: 'darwin',
    home: h,
    bundleVersion: '0.96.0',
    env: { HOME: h, SHELL: shell },
    spawn: async () => {
      throw new Error('a launch must not probe the login shell');
    },
    logger: { event: () => {} },
  });
}

function update(h: string, shell = '/bin/zsh') {
  return ensureCliOnPath({
    executablePath: APP.executablePath,
    isPackaged: true,
    platform: 'darwin',
    home: h,
    bundleVersion: '0.96.0',
    env: { HOME: h, SHELL: shell },
    spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
    logger: { event: () => {} },
    consentDecision: { status: 'granted', at: '2026-12-10T00:00:00.000Z' },
  });
}

function status(h: string, shell = '/bin/zsh') {
  return computePathInstallStatus({
    home: h,
    platform: 'darwin',
    env: { SHELL: shell },
    executablePath: APP.executablePath,
  });
}

function snapshot(paths: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(
    paths.map((path) => [path, existsSync(path) ? readFileSync(path, 'utf8') : null]),
  );
}

describe('an install the person agreed to before the rename', () => {
  test.each([
    ['an agreed install', GRANTED],
    ['no marker', 'no-marker'],
    ['a marker from before consent was recorded', 'none'],
    ['a declined marker', DECLINED],
  ] as const)('with %s a launch writes nothing', async (_label, consent) => {
    const { h, bin, rcFiles } = installOfToday(consent);
    const markerPath = pathInstallMarkerPath(h, 'darwin', {});
    const files = [...Object.keys(rcFiles), markerPath, join(h, '.open-knowledge', 'env.sh')];
    const before = snapshot(files);

    const result = await launch(h);

    expect(result).toEqual({ status: 'skipped', reason: 'consent-required' });
    expect(snapshot(files)).toEqual(before);
    expect(readlinkSync(join(bin, 'open-knowledge'))).toBe(RETIRED_WRAPPER);
    expect(() => lstatSync(join(h, '.openknowledge', 'bin', 'openknowledge'))).toThrow();
  });

  test('Settings reads it as outdated, naming each file with an old-label block', async () => {
    const { h } = installOfToday(GRANTED);

    await launch(h);

    expect(status(h)).toMatchObject({
      commandName: 'openknowledge',
      state: 'outdated',
      outdatedRcFiles: ['~/.zshrc', '~/.zprofile', '~/.bash_profile'],
    });
  });

  test('Update rewrites each old-label block in place and moves the command link, and Settings then reads it as added', async () => {
    const { h, bin } = installOfToday(GRANTED);

    const result = await update(h);

    expect(result).toMatchObject({
      status: 'installed',
      summary: expect.stringContaining(
        'Removed the open-knowledge command. Use openknowledge instead.',
      ),
    });
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe(
      `export FOO=1\n\n${CURRENT_BLOCK}\nalias ll='ls -la'\n`,
    );
    expect(readFileSync(join(h, '.zprofile'), 'utf8')).toBe(CURRENT_BLOCK);
    expect(readFileSync(join(h, '.bash_profile'), 'utf8')).toBe(`export BAR=1\n\n${CURRENT_BLOCK}`);
    expect(readlinkSync(join(h, '.openknowledge', 'bin', 'openknowledge'))).toBe(WRAPPER);
    expect(() => lstatSync(join(bin, 'open-knowledge'))).toThrow();
    const after = status(h);
    expect(after).toMatchObject({ commandName: 'openknowledge', state: 'installed' });
    expect(after).not.toHaveProperty('needsFix');

    const files = [join(h, '.zshrc'), join(h, '.zprofile'), join(h, '.bash_profile')];
    const settled = snapshot(files);
    await update(h);
    expect(snapshot(files)).toEqual(settled);
  });

  test('Update leaves a bash user with both blocks in one file a single current block', async () => {
    const { h } = installOfToday(GRANTED);
    const bashProfile = join(h, '.bash_profile');
    writeFileSync(bashProfile, `${RETIRED_BLOCK}export BAR=1\n${CURRENT_BLOCK}`);

    await update(h, '/bin/bash');

    expect(readFileSync(bashProfile, 'utf8')).toBe(`${CURRENT_BLOCK}export BAR=1\n`);
  });

  test('Settings reads an old Fish file as outdated, and Update moves it to its new name', async () => {
    const { h } = installOfToday(GRANTED, { fish: RETIRED_FISH_BLOCK });
    const confD = join(h, '.config', 'fish', 'conf.d');
    const fishShell = '/opt/homebrew/bin/fish';

    expect(status(h, fishShell)).toMatchObject({
      state: 'outdated',
      outdatedRcFiles: expect.arrayContaining(['~/.config/fish/conf.d/open-knowledge.fish']),
    });

    await update(h, fishShell);

    expect(existsSync(join(confD, 'open-knowledge.fish'))).toBe(false);
    const fish = readFileSync(join(confD, 'openknowledge.fish'), 'utf8');
    expect(fish).toContain('# >>> openknowledge cli >>>');
    expect(fish).toContain(`set -gx PATH ${FISH_BIN} $PATH`);
    const marker = JSON.parse(readFileSync(pathInstallMarkerPath(h, 'darwin', {}), 'utf8'));
    expect(marker.rcFiles).toContain(join(confD, 'openknowledge.fish'));
    expect(marker.rcFiles).not.toContain(join(confD, 'open-knowledge.fish'));
  });

  test('Update keeps what the person added to the old Fish file', async () => {
    const { h } = installOfToday(GRANTED, { fish: `set -gx EDITOR vim\n${RETIRED_FISH_BLOCK}` });
    const confD = join(h, '.config', 'fish', 'conf.d');

    await update(h, '/opt/homebrew/bin/fish');

    expect(readFileSync(join(confD, 'open-knowledge.fish'), 'utf8')).toBe('set -gx EDITOR vim\n');
    expect(readFileSync(join(confD, 'openknowledge.fish'), 'utf8')).toContain(
      '# >>> openknowledge cli >>>',
    );
  });

  test('Update leaves an old-name link that points somewhere else', async () => {
    const { h, bin } = installOfToday(GRANTED);
    const theirs = join(bin, 'ok');
    symlinkSync('/usr/local/bin/my-ok', theirs);

    await update(h);

    expect(readlinkSync(theirs)).toBe('/usr/local/bin/my-ok');
  });

  test('turning the command off removes blocks under both labels and both Fish files', async () => {
    const { h } = installOfToday(GRANTED, { fish: RETIRED_FISH_BLOCK });
    const confD = join(h, '.config', 'fish', 'conf.d');
    writeFileSync(join(confD, 'openknowledge.fish'), CURRENT_BLOCK);
    writeFileSync(join(h, '.zshrc'), `export FOO=1\n${RETIRED_BLOCK}${CURRENT_BLOCK}`);

    const result = removePathShimFromRcFiles({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });

    expect(result.status).toBe('removed');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe('export FOO=1\n');
    expect(readFileSync(join(h, '.bash_profile'), 'utf8')).toBe('export BAR=1\n\n');
    expect(existsSync(join(confD, 'open-knowledge.fish'))).toBe(false);
    expect(existsSync(join(confD, 'openknowledge.fish'))).toBe(false);
  });
});
