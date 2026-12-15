import { afterAll, describe, expect, test, vi } from 'vitest';
import { okManagedBinDirs } from '../shared/ok-child-env.ts';
import { macAppBundle } from './mac-app-bundle.test-helper.ts';
import {
  chmodSync,
  computePathInstallDescriptor,
  computePathInstallStatus,
  computePathLeg,
  createTempDirFactory,
  dirname,
  type EnsureCliOnPathResult,
  ensureCliOnPath,
  existsSync,
  join,
  lstatSync,
  pathInstallMarkerPath as markerPathForPlatform,
  markPathFailuresReported,
  mkdirSync,
  pathInstallOutcome,
  pathReportOnDelivery,
  readFileSync,
  readlinkSync,
  removePathShimFromRcFiles,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from './path-install.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

function stableApp(launchers: readonly string[] = ['ok.sh', 'openknowledge.sh']) {
  return macAppBundle(makeTempDir('ok-path-install-app-'), 'OpenKnowledge', launchers);
}

const APP = stableApp();
const EXE = APP.executablePath;
const WRAPPER = APP.launcher('openknowledge.sh');
const RETIRED_WRAPPER = join(dirname(WRAPPER), 'open-knowledge.sh');
const MOVED_APP = stableApp();

const GRANTED = { status: 'granted', at: '2026-07-02T00:00:00.000Z' } as const;
const DECLINED = { status: 'declined', at: '2026-07-02T00:00:00.000Z' } as const;

function home() {
  return makeTempDir('ok-path-install-');
}

type EnsureOpts = Parameters<typeof ensureCliOnPath>[0];

function baseOpts(h: string, overrides: Partial<EnsureOpts> = {}): EnsureOpts {
  return {
    executablePath: EXE,
    isPackaged: true,
    platform: 'darwin',
    home: h,
    bundleVersion: '0.5.0-test',
    env: { HOME: h, SHELL: '/bin/zsh' },
    spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
    ...overrides,
  };
}

function pathInstallMarkerPath(h: string): string {
  return markerPathForPlatform(h, 'darwin', {});
}

function readMarkerFile(h: string): Record<string, unknown> {
  return JSON.parse(readFileSync(pathInstallMarkerPath(h), 'utf8'));
}

describe('ensureCliOnPath — consent gate (nothing is written without a consent decision)', () => {
  test('a launch without a decision writes nothing', async () => {
    const h = home();
    const result = await ensureCliOnPath(baseOpts(h));
    expect(result).toEqual({ status: 'skipped', reason: 'consent-required' });
    expect(existsSync(join(h, '.openknowledge'))).toBe(false);
    expect(existsSync(join(h, '.zshrc'))).toBe(false);
    expect(existsSync(join(h, '.zprofile'))).toBe(false);
    expect(existsSync(pathInstallMarkerPath(h))).toBe(false);
  });

  test('an existing .zshrc stays byte-identical across undecided launches', async () => {
    const h = home();
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');
    await ensureCliOnPath(baseOpts(h));
    await ensureCliOnPath(baseOpts(h));
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe('export FOO=1\n');
  });

  test('granted decision appends the managed block, records consent, and discloses the files', async () => {
    const h = home();
    const events: Array<Record<string, unknown>> = [];
    const result = await ensureCliOnPath(
      baseOpts(h, { consentDecision: GRANTED, logger: { event: (e) => events.push(e) } }),
    );
    expect(result.status).toBe('installed');
    if (result.status === 'installed') {
      expect(result.summary).toBe(
        'Added openknowledge to your PATH — managed block in ~/.zshrc, ~/.zprofile.',
      );
    }
    const zshrc = readFileSync(join(h, '.zshrc'), 'utf8');
    expect(zshrc).toContain('# >>> openknowledge cli >>>');
    expect(zshrc).toContain('Delete this whole block to opt out');
    expect(readFileSync(join(h, '.zprofile'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    expect(readlinkSync(join(h, '.openknowledge', 'bin', 'openknowledge'))).toBe(WRAPPER);
    expect(existsSync(join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish'))).toBe(false);
    const marker = readMarkerFile(h);
    expect(marker.consent).toEqual({ status: 'granted', at: GRANTED.at });
    const granted = events.find((e) => e.event === 'path-install-consent-granted');
    expect(granted).toMatchObject({ source: 'dialog' });
  });

  test('a launch after a grant leaves the installed command as it is', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const zshrc = readFileSync(join(h, '.zshrc'), 'utf8');
    const marker = readMarkerFile(h);

    const relaunch = await ensureCliOnPath(baseOpts(h));

    expect(relaunch).toEqual({ status: 'skipped', reason: 'consent-required' });
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe(zshrc);
    expect(readMarkerFile(h)).toEqual(marker);
  });

  test('a declined decision writes nothing, and later launches never append', async () => {
    const h = home();
    const events: Array<Record<string, unknown>> = [];
    const declined = await ensureCliOnPath(
      baseOpts(h, { consentDecision: DECLINED, logger: { event: (e) => events.push(e) } }),
    );
    expect(declined).toEqual({ status: 'skipped', reason: 'consent-declined' });
    expect(existsSync(join(h, '.openknowledge'))).toBe(false);
    expect(existsSync(pathInstallMarkerPath(h))).toBe(false);
    expect(events).toEqual([]);
    const relaunch = await ensureCliOnPath(baseOpts(h));
    expect(relaunch.status).toBe('skipped');
    expect(existsSync(join(h, '.zshrc'))).toBe(false);
  });

  test('a new rc file is left alone at launch, even from a moved app, and the next grant adds it', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    writeFileSync(join(h, '.bash_profile'), 'export BAR=1\n');
    const newExe = MOVED_APP.executablePath;

    const launch = await ensureCliOnPath(baseOpts(h, { executablePath: newExe }));
    expect(launch.status).toBe('skipped');
    expect(readFileSync(join(h, '.bash_profile'), 'utf8')).toBe('export BAR=1\n');

    const result = await ensureCliOnPath(
      baseOpts(h, { executablePath: newExe, consentDecision: GRANTED }),
    );
    expect(result.status).toBe('installed');
    if (result.status === 'installed') expect(result.summary).toContain('~/.bash_profile');
    expect(readFileSync(join(h, '.bash_profile'), 'utf8')).toContain('# >>> openknowledge cli >>>');
  });

  test('a marker from before consent was recorded is not read as consent at launch', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const markerPath = pathInstallMarkerPath(h);
    const preConsent = readMarkerFile(h);
    delete preConsent.consent;
    writeFileSync(markerPath, JSON.stringify(preConsent, null, 2));
    const zshrcBefore = readFileSync(join(h, '.zshrc'), 'utf8');

    const events: Array<Record<string, unknown>> = [];
    const result = await ensureCliOnPath(baseOpts(h, { logger: { event: (e) => events.push(e) } }));

    expect(result).toEqual({ status: 'skipped', reason: 'consent-required' });
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe(zshrcBefore);
    expect(readMarkerFile(h).consent).toBeUndefined();
    expect(events.map((e) => e.event)).not.toContain('path-install-consent-granted');
  });

  test('a managed block with no marker is not read as consent at launch', async () => {
    const h = home();
    const staleBlock =
      '# >>> open-knowledge cli >>>\nstale contents\n# <<< open-knowledge cli <<<\n';
    writeFileSync(join(h, '.zshrc'), staleBlock);

    const result = await ensureCliOnPath(baseOpts(h));

    expect(result).toEqual({ status: 'skipped', reason: 'consent-required' });
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe(staleBlock);
    expect(existsSync(pathInstallMarkerPath(h))).toBe(false);
  });

  test('a malformed consent field is tolerated and replaced by the next grant', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const markerPath = pathInstallMarkerPath(h);
    const corrupt = readMarkerFile(h);
    corrupt.consent = { status: 'maybe' };
    writeFileSync(markerPath, JSON.stringify(corrupt, null, 2));
    const events: Array<Record<string, unknown>> = [];
    const result = await ensureCliOnPath(
      baseOpts(h, { consentDecision: GRANTED, logger: { event: (e) => events.push(e) } }),
    );
    expect(events.some((e) => e.event === 'path-install-marker-consent-invalid')).toBe(true);
    expect(result.status).toBe('installed-silent');
    expect(readMarkerFile(h).consent).toEqual(GRANTED);
  });
});

describe('ensureCliOnPath', () => {
  test('a deleted command link is flagged at launch, not repaired, and the next grant restores it', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const link = join(h, '.openknowledge', 'bin', 'openknowledge');
    unlinkSync(link);
    const status = () =>
      computePathInstallStatus({
        home: h,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
        executablePath: EXE,
      });

    expect((await ensureCliOnPath(baseOpts(h))).status).toBe('skipped');
    expect(existsSync(link)).toBe(false);
    expect(status()).toMatchObject({ state: 'installed', needsFix: true });

    const repaired = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    expect(repaired.status).toBe('installed-silent');
    expect(readlinkSync(link)).toBe(WRAPPER);
    expect(status().needsFix).toBeUndefined();
  });
  test('a managed block removed by hand stays removed across launches', async () => {
    const h = home();
    const first = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    expect(first.status).toBe('installed');
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');

    await ensureCliOnPath(baseOpts(h));
    await ensureCliOnPath(baseOpts(h));

    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toBe('export FOO=1\n');
  });
  test('does not seed symlinks into other PATH dirs and pads the zshrc block with blank lines', async () => {
    const h = home();
    const bin = join(h, 'bin');
    mkdirSync(bin);
    writeFileSync(join(h, '.zshrc'), 'export FOO=1');
    const result = await ensureCliOnPath(
      baseOpts(h, {
        consentDecision: GRANTED,
        spawn: async () => ({ code: 0, stdout: `${bin}:/usr/bin`, stderr: '' }),
      }),
    );
    expect(result.status).toBe('installed');
    expect(() => lstatSync(join(bin, 'ok'))).toThrow();
    expect(() => lstatSync(join(bin, 'open-knowledge'))).toThrow();
    const zshrc = readFileSync(join(h, '.zshrc'), 'utf8');
    expect(zshrc).toContain('export FOO=1\n\n# >>> openknowledge cli >>>');
    expect(zshrc.endsWith('# <<< openknowledge cli <<<\n\n')).toBe(true);
  });

  test('removes legacy marker-recorded extra symlinks, leaves re-pointed ones, retries failures', async () => {
    const h = home();
    const bin = join(h, 'bin');
    mkdirSync(bin);
    symlinkSync(WRAPPER, join(bin, 'ok'));
    symlinkSync('/elsewhere/ok.sh', join(bin, 'open-knowledge'));
    const markerPath = pathInstallMarkerPath(h);
    mkdirSync(dirname(markerPath), { recursive: true });
    const entry = (path: string) => ({
      path,
      target: WRAPPER,
      createdAt: '2026-05-01T00:00:00.000Z',
      kind: 'created' as const,
    });
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        installedAt: '2026-05-01T00:00:00.000Z',
        bundleVersion: '0.4.0',
        bundleWrapperPath: WRAPPER,
        binDir: join(h, '.ok', 'bin'),
        envShimPath: join(h, '.ok', 'env.sh'),
        rcFiles: [],
        pathDiscovery: null,
        extraSymlinks: [
          entry(join(bin, 'ok')),
          entry(join(bin, 'open-knowledge')),
          entry(join(bin, 'gone')),
        ],
      }),
    );
    const events: Array<Record<string, unknown>> = [];
    const result = await ensureCliOnPath(
      baseOpts(h, {
        consentDecision: GRANTED,
        spawn: async () => ({ code: 0, stdout: `${h}/.openknowledge/bin:/usr/bin`, stderr: '' }),
        logger: { event: (e) => events.push(e) },
      }),
    );
    expect(result.status).toBe('installed');
    if (result.status === 'installed') expect(result.summary).toContain('leftover symlink');
    expect(() => lstatSync(join(bin, 'ok'))).toThrow();
    expect(readlinkSync(join(bin, 'open-knowledge'))).toBe('/elsewhere/ok.sh');
    const marker = readMarkerFile(h);
    expect(marker.extraSymlinks).toEqual([]);
    expect(events.some((e) => e.event === 'path-install-extra-symlink-removed')).toBe(true);
  });

  test('skips outside supported packaged contexts', async () => {
    const h = home();
    const base = baseOpts(h, {
      consentDecision: GRANTED,
      spawn: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    expect(await ensureCliOnPath({ ...base, reclaimDisableEnv: '1' })).toEqual({
      status: 'skipped',
      reason: 'reclaim-disabled',
    });
    expect(await ensureCliOnPath({ ...base, platform: 'win32' })).toEqual({
      status: 'skipped',
      reason: 'installer-managed',
    });
    expect(
      await ensureCliOnPath({
        ...base,
        platform: 'linux',
        executablePath: '/tmp/.mount_okXYZ/openknowledge',
        env: {
          HOME: h,
          SHELL: '/bin/bash',
          APPIMAGE: '/home/u/OK.AppImage',
          APPDIR: '/tmp/.mount_okXYZ',
        },
      }),
    ).toEqual({
      status: 'skipped',
      reason: 'appimage-ephemeral',
    });
    expect(await ensureCliOnPath({ ...base, platform: 'freebsd' })).toEqual({
      status: 'skipped',
      reason: 'platform',
    });
    expect(await ensureCliOnPath({ ...base, isPackaged: false })).toEqual({
      status: 'skipped',
      reason: 'dev-mode',
    });
    expect(await ensureCliOnPath({ ...base, executablePath: '/usr/local/bin/electron' })).toEqual({
      status: 'skipped',
      reason: 'bad-executable-path',
    });
  });

  test('darwin bash creates .bash_profile from scratch', async () => {
    const h = home();
    const result = await ensureCliOnPath(
      baseOpts(h, {
        env: { HOME: h, SHELL: '/bin/bash' },
        consentDecision: GRANTED,
      }),
    );
    expect(result.status).toBe('installed');
    expect(readFileSync(join(h, '.bash_profile'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    expect(existsSync(join(h, '.zshrc'))).toBe(false);
    expect(existsSync(join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish'))).toBe(false);
  });

  test('linux deb install: symlinks target the flat-layout wrapper and bash gets .bashrc', async () => {
    const h = home();
    const result = await ensureCliOnPath(
      baseOpts(h, {
        platform: 'linux',
        executablePath: '/opt/OpenKnowledge/openknowledge',
        env: { HOME: h, SHELL: '/bin/bash' },
        consentDecision: GRANTED,
      }),
    );
    expect(result.status).toBe('installed');
    expect(readlinkSync(join(h, '.openknowledge', 'bin', 'openknowledge'))).toBe(
      '/opt/OpenKnowledge/resources/cli/bin/ok.sh',
    );
    expect(readFileSync(join(h, '.bashrc'), 'utf8')).toContain('.openknowledge/env.sh');
    expect(existsSync(join(h, '.config', 'OpenKnowledge', 'path-install.json'))).toBe(true);
    expect(existsSync(join(h, 'Library'))).toBe(false);
  });

  test('returns failed-all instead of throwing when an fs operation fails', async () => {
    const h = home();
    const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const result = await ensureCliOnPath(
      baseOpts(h, {
        consentDecision: GRANTED,
        fs: {
          copyFileSync: () => {},
          rmdirSync: () => {},
          existsSync: () => false,
          readFileSync: () => '',
          writeFileSync: () => {},
          mkdirSync: () => {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          },
          unlinkSync: () => {},
          symlinkSync: () => {},
          renameSync: () => {},
          readlinkSync: () => {
            throw enoent();
          },
          lstatSync: () => {
            throw enoent();
          },
          rmSync: () => {},
        },
        logger: { event: () => {} },
      }),
    );
    expect(result.status).toBe('failed-all');
    if (result.status === 'failed-all') expect(result.error).toContain('EACCES');
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an unreadable env.sh reads as needing a fix and is logged with its path and code',
    async () => {
      const h = home();
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const shim = join(h, '.openknowledge', 'env.sh');
      chmodSync(shim, 0o200);
      const events: Array<Record<string, unknown>> = [];
      try {
        const status = computePathInstallStatus({
          home: h,
          platform: 'darwin',
          env: { SHELL: '/bin/zsh' },
          executablePath: EXE,
          logger: { event: (e) => events.push(e) },
        });

        expect(status).toMatchObject({ state: 'installed', needsFix: true });
        expect(events).toContainEqual(
          expect.objectContaining({
            event: 'path-install-probe-read-failed',
            path: shim,
            code: 'EACCES',
          }),
        );
      } finally {
        chmodSync(shim, 0o644);
      }
    },
  );
  test.each([
    { label: 'env.sh', file: (h: string) => join(h, '.openknowledge', 'env.sh') },
    { label: 'recorded rc file', file: (h: string) => join(h, '.zshrc') },
  ])('a deleted $label is read without a failed-read event', async ({ file }) => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    unlinkSync(file(h));
    const events: Array<Record<string, unknown>> = [];

    const status = computePathInstallStatus({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
      executablePath: EXE,
      logger: { event: (e) => events.push(e) },
    });

    expect(status.state).toBe('installed');
    expect(events.map((e) => e.event)).not.toContain('path-install-probe-read-failed');
  });
  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an unreadable Fish conf.d fails that file only, and the next grant finds it current',
    async () => {
      const h = home();
      const fishEnv = { env: { HOME: h, SHELL: '/opt/homebrew/bin/fish' } };
      await ensureCliOnPath(baseOpts(h, { ...fishEnv, consentDecision: GRANTED }));
      const confD = join(h, '.config', 'fish', 'conf.d');
      const fishConf = join(confD, 'openknowledge.fish');
      chmodSync(confD, 0o000);
      const events: Array<Record<string, unknown>> = [];
      try {
        const blocked = await ensureCliOnPath(
          baseOpts(h, {
            ...fishEnv,
            consentDecision: GRANTED,
            logger: { event: (e) => events.push(e) },
          }),
        );

        expect(blocked.status).toBe('installed-partial');
        expect(events).toContainEqual(
          expect.objectContaining({
            event: 'path-install-rc-update-failed',
            path: fishConf,
            code: 'EACCES',
          }),
        );
      } finally {
        chmodSync(confD, 0o755);
      }

      expect(readMarkerFile(h).rcFiles).toEqual([fishConf]);
      const regrant = await ensureCliOnPath(baseOpts(h, { ...fishEnv, consentDecision: GRANTED }));
      expect(regrant.status).toBe('installed-silent');
    },
  );
  test('fish login shell gets a fish-syntax conf.d block, not a POSIX block', async () => {
    const h = home();
    await ensureCliOnPath(
      baseOpts(h, {
        env: { HOME: h, SHELL: '/opt/homebrew/bin/fish' },
        consentDecision: GRANTED,
      }),
    );
    const fish = readFileSync(join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish'), 'utf8');
    expect(fish).toContain('# >>> openknowledge cli >>>');
    expect(fish).toContain('set -gx PATH');
    expect(fish).not.toContain('export PATH');
    expect(existsSync(join(h, '.zshrc'))).toBe(false);
  });

  test('a full pass retains a previously recorded Fish file for later cleanup', async () => {
    const h = home();
    const fishConf = join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish');
    await ensureCliOnPath(
      baseOpts(h, {
        env: { HOME: h, SHELL: '/opt/homebrew/bin/fish' },
        consentDecision: GRANTED,
      }),
    );

    const newExe = MOVED_APP.executablePath;
    await ensureCliOnPath(baseOpts(h, { executablePath: newExe, consentDecision: GRANTED }));

    const marker = readMarkerFile(h);
    expect(marker.rcFiles).toEqual([fishConf, join(h, '.zshrc'), join(h, '.zprofile')]);
    expect(
      removePathShimFromRcFiles({ platform: 'darwin', home: h, env: { SHELL: '/bin/zsh' } }).status,
    ).toBe('removed');
    expect(existsSync(fishConf)).toBe(false);
  });

  test('a recorded Fish file with a stale block is repaired once Fish is no longer detected', async () => {
    const h = home();
    const fishConf = join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish');
    await ensureCliOnPath(
      baseOpts(h, {
        env: { HOME: h, SHELL: '/opt/homebrew/bin/fish' },
        consentDecision: GRANTED,
      }),
    );
    writeFileSync(
      fishConf,
      readFileSync(fishConf, 'utf8').replaceAll('$HOME/.openknowledge/bin', '$HOME/.ok/bin'),
    );

    const repair = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

    expect(repair.status).toBe('installed');
    expect(readFileSync(fishConf, 'utf8')).toContain('"$HOME/.openknowledge/bin"');
    expect(readFileSync(fishConf, 'utf8')).not.toContain('$HOME/.ok/bin');
    expect(regrant.status).toBe('installed-silent');
  });

  test('a read-only rc file whose current-layout block differs only in bytes stays healthy', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const zshrc = join(h, '.zshrc');
    writeFileSync(
      zshrc,
      readFileSync(zshrc, 'utf8').replace(
        '# <<< openknowledge cli <<<',
        '# my note\n# <<< openknowledge cli <<<',
      ),
    );
    chmodSync(zshrc, 0o444);
    try {
      const first = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const second = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

      expect(first.status).toBe('installed-silent');
      expect(second.status).toBe('installed-silent');
      expect(readFileSync(zshrc, 'utf8')).toContain('# my note');
    } finally {
      chmodSync(zshrc, 0o644);
    }
  });

  test('a full pass leaves a current-layout block with a user note untouched in a read-only rc file', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const zshrc = join(h, '.zshrc');
    writeFileSync(
      zshrc,
      readFileSync(zshrc, 'utf8').replace(
        '# <<< openknowledge cli <<<',
        '# my note\n# <<< openknowledge cli <<<',
      ),
    );
    const edited = readFileSync(zshrc, 'utf8');
    chmodSync(zshrc, 0o444);
    try {
      const movedExe = MOVED_APP.executablePath;
      const result = await ensureCliOnPath(
        baseOpts(h, { executablePath: movedExe, consentDecision: GRANTED }),
      );

      expect(result.status).toBe('installed-silent');
      expect(readFileSync(zshrc, 'utf8')).toBe(edited);
    } finally {
      chmodSync(zshrc, 0o644);
    }
  });

  test('rewrites a stale managed block that never used ~/.ok without announcing the ok removal', async () => {
    const h = home();
    const staleBlock =
      '# >>> open-knowledge cli >>>\n# ! Contents within this block are managed by OpenKnowledge. Do not edit.\nexport PATH="$HOME/.local/share/open-knowledge/bin:$PATH"\n# <<< open-knowledge cli <<<\n';
    writeFileSync(join(h, '.zshrc'), `export FOO=1\n\n${staleBlock}`);

    const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

    expect(result.status).toBe('installed');
    if (result.status === 'installed') {
      expect(result.summary).toBe(
        'Added openknowledge to your PATH — managed block in ~/.zshrc, ~/.zprofile.',
      );
      expect(result.summary).not.toContain('Removed the ok command');
    }
    const zshrc = readFileSync(join(h, '.zshrc'), 'utf8');
    expect(zshrc).toContain(
      '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"',
    );
    expect(zshrc).not.toContain('.local/share/open-knowledge/bin');
  });

  test('rewrites a managed block that sources another env.sh in place and records the current layout', async () => {
    const h = home();
    const retiredBlock =
      '# >>> open-knowledge cli >>>\n# ! Contents within this block are managed by OpenKnowledge. Do not edit.\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n';
    writeFileSync(join(h, '.zshrc'), `export FOO=1\n\n${retiredBlock}\nexport BAR=2\n`);
    const markerPath = pathInstallMarkerPath(h);
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        installedAt: '2026-05-01T00:00:00.000Z',
        bundleVersion: '0.4.0',
        bundleWrapperPath: WRAPPER,
        binDir: join(h, '.ok', 'bin'),
        envShimPath: join(h, '.ok', 'env.sh'),
        rcFiles: [join(h, '.zshrc')],
        pathDiscovery: null,
        extraSymlinks: [],
        consent: GRANTED,
      }),
    );

    const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

    expect(result.status).toBe('installed');
    if (result.status === 'installed') {
      expect(result.summary).toBe(
        'Added openknowledge to your PATH — managed block in ~/.zshrc, ~/.zprofile.',
      );
    }
    const zshrc = readFileSync(join(h, '.zshrc'), 'utf8');
    expect(zshrc).toContain(
      '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"',
    );
    expect(zshrc).not.toContain('$HOME/.ok/env.sh');
    expect(zshrc.split('# >>> openknowledge cli >>>')).toHaveLength(2);
    expect(zshrc.startsWith('export FOO=1\n\n')).toBe(true);
    expect(zshrc).toContain('export BAR=2\n');
    expect(readMarkerFile(h)).toMatchObject({
      binDir: join(h, '.openknowledge', 'bin'),
      envShimPath: join(h, '.openknowledge', 'env.sh'),
      rcFiles: [join(h, '.zshrc'), join(h, '.zprofile')],
    });
  });

  test('a second managed block that still sources the retired env.sh is rewritten too', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const zshrc = join(h, '.zshrc');
    const retiredBlock =
      '# >>> open-knowledge cli >>>\n# ! Contents within this block are managed by OpenKnowledge. Do not edit.\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n';
    writeFileSync(zshrc, `${readFileSync(zshrc, 'utf8')}export FOO=1\n\n${retiredBlock}`);

    const repair = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

    expect(repair.status).toBe('installed');
    const repaired = readFileSync(zshrc, 'utf8');
    expect(repaired).not.toContain('$HOME/.ok/env.sh');
    expect(repaired).toContain('export FOO=1\n');
    expect(regrant.status).toBe('installed-silent');
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an unwritable rc file with a retired block does not stop the rest of the upgrade',
    async () => {
      const h = home();
      const retiredBlock =
        '# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n';
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(zshrc, retiredBlock);
      writeFileSync(bashProfile, retiredBlock);
      const bin = join(h, '.openknowledge', 'bin');
      mkdirSync(bin, { recursive: true });
      symlinkSync(WRAPPER, join(bin, 'ok'));
      const markerPath = pathInstallMarkerPath(h);
      mkdirSync(dirname(markerPath), { recursive: true });
      writeFileSync(
        markerPath,
        JSON.stringify({
          version: 1,
          installedAt: '2026-05-01T00:00:00.000Z',
          bundleVersion: '0.4.0',
          bundleWrapperPath: WRAPPER,
          binDir: join(h, '.ok', 'bin'),
          envShimPath: join(h, '.ok', 'env.sh'),
          rcFiles: [zshrc, bashProfile],
          rcOptOuts: [],
          pathDiscovery: null,
          extraSymlinks: [],
          consent: GRANTED,
        }),
      );
      chmodSync(zshrc, 0o444);
      const events: Array<Record<string, unknown>> = [];
      try {
        const blocked = await ensureCliOnPath(
          baseOpts(h, { consentDecision: GRANTED, logger: { event: (e) => events.push(e) } }),
        );

        expect(blocked.status).toBe('installed-partial');
        expect(events).toContainEqual(
          expect.objectContaining({
            event: 'path-install-rc-update-failed',
            path: zshrc,
            code: 'EACCES',
          }),
        );
        expect(readFileSync(zshrc, 'utf8')).toBe(retiredBlock);
        expect(readFileSync(bashProfile, 'utf8')).toContain(
          '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"',
        );
        expect(readFileSync(bashProfile, 'utf8')).not.toContain('$HOME/.ok/env.sh');
        expect(() => lstatSync(join(bin, 'ok'))).toThrow();
        expect(readMarkerFile(h)).toMatchObject({
          binDir: bin,
          rcFiles: [zshrc, bashProfile, join(h, '.zprofile')],
        });
      } finally {
        chmodSync(zshrc, 0o644);
      }

      const repaired = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

      expect(repaired.status).toBe('installed');
      expect(readFileSync(zshrc, 'utf8')).not.toContain('$HOME/.ok/env.sh');
      expect(regrant.status).toBe('installed-silent');
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a grant that cannot append to a read-only rc file does not later read it as an opt-out',
    async () => {
      const h = home();
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      try {
        const blocked = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(blocked.status).toBe('installed-partial');
        expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
        expect(readMarkerFile(h).rcFiles).toEqual([join(h, '.zshrc'), join(h, '.zprofile')]);
      } finally {
        chmodSync(bashProfile, 0o644);
      }

      const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

      expect(regrant.status).toBe('installed');
      expect(readFileSync(bashProfile, 'utf8')).toContain('# >>> openknowledge cli >>>');
      expect(readMarkerFile(h).rcOptOuts).toEqual([]);
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a granted rc file that could not be written stays offered and is added by the next grant',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      writeFileSync(zshrc, 'export FOO=1\n');
      chmodSync(zshrc, 0o444);
      try {
        await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(
          computePathInstallDescriptor({ home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } })
            .alreadyInstalled,
        ).toBe(false);
      } finally {
        chmodSync(zshrc, 0o644);
      }

      const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

      expect(regrant.status).toBe('installed');
      expect(readFileSync(zshrc, 'utf8')).toContain('# >>> openknowledge cli >>>');
      expect(readMarkerFile(h).rcOptOuts).toEqual([]);
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a pass that cannot write some rc files keeps its notices and names each failed file under ~',
    async () => {
      const h = home();
      const bin = join(h, '.openknowledge', 'bin');
      mkdirSync(bin, { recursive: true });
      symlinkSync(WRAPPER, join(bin, 'ok'));
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(zshrc, 'export FOO=1\n');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(zshrc, 0o444);
      chmodSync(bashProfile, 0o444);
      try {
        const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(computePathLeg(result)).toEqual({
          status: 'partial',
          summary:
            "Couldn't update ~/.zshrc, ~/.bash_profile. Check their permissions. openknowledge is on your PATH through the managed block in ~/.zprofile. Removed the ok command. Use openknowledge instead. Fix the file's permissions, then try again.",
        });
        expect(result.status).toBe('installed-partial');
      } finally {
        chmodSync(zshrc, 0o644);
        chmodSync(bashProfile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a recorded rc file outside the current targets that cannot be rewritten is named in the failure',
    async () => {
      const h = home();
      const fishConf = join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish');
      await ensureCliOnPath(
        baseOpts(h, {
          env: { HOME: h, SHELL: '/opt/homebrew/bin/fish' },
          consentDecision: GRANTED,
        }),
      );
      writeFileSync(
        fishConf,
        readFileSync(fishConf, 'utf8').replaceAll('$HOME/.openknowledge/bin', '$HOME/.ok/bin'),
      );
      chmodSync(fishConf, 0o444);
      try {
        const leg = computePathLeg(
          await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED })),
        );

        expect(leg.status === 'partial' ? leg.summary : '').toContain(
          '~/.config/fish/conf.d/openknowledge.fish',
        );
        expect(readMarkerFile(h).rcFiles).toContain(fishConf);
      } finally {
        chmodSync(fishConf, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'every grant that cannot write an rc file reports it, and a later grant adds it',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(zshrc, 'export FOO=1\n');
      chmodSync(zshrc, 0o444);
      const events: Array<Record<string, unknown>> = [];
      const grant = () =>
        ensureCliOnPath(
          baseOpts(h, { consentDecision: GRANTED, logger: { event: (e) => events.push(e) } }),
        );
      try {
        const grants = [await grant(), await grant()];

        expect(grants.map(computePathLeg)).toEqual([
          {
            status: 'partial',
            summary:
              "Couldn't update ~/.zshrc. Check its permissions. openknowledge is on your PATH through the managed block in ~/.zprofile. Fix the file's permissions, then try again.",
          },
          {
            status: 'partial',
            summary:
              "Couldn't update ~/.zshrc. Check its permissions. openknowledge is on your PATH through the managed block in ~/.zprofile. Fix the file's permissions, then try again.",
          },
        ]);
        expect(events).toContainEqual({
          event: 'path-install-installed-partial',
          failedRcFiles: [zshrc],
        });

        writeFileSync(bashProfile, 'export BAR=1\n');
        chmodSync(bashProfile, 0o444);
        const widened = computePathLeg(await grant());

        expect(widened.status).toBe('partial');
        expect(widened.status === 'partial' ? widened.summary : '').toContain(
          "Couldn't update ~/.zshrc, ~/.bash_profile.",
        );
      } finally {
        chmodSync(zshrc, 0o644);
        if (existsSync(bashProfile)) chmodSync(bashProfile, 0o644);
      }

      const repaired = await grant();

      expect(repaired.status).toBe('installed');
      expect(readFileSync(zshrc, 'utf8')).toContain('# >>> openknowledge cli >>>');
      expect(readFileSync(bashProfile, 'utf8')).toContain('# >>> openknowledge cli >>>');
    },
  );
  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a partial pass states what it set up in one message with one retry statement',
    async () => {
      const h = home();
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      try {
        const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(computePathLeg(result)).toEqual({
          status: 'partial',
          summary:
            "Couldn't update ~/.bash_profile. Check its permissions. openknowledge is on your PATH through the managed block in ~/.zshrc, ~/.zprofile. Fix the file's permissions, then try again.",
        });
      } finally {
        chmodSync(bashProfile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a partial pass tells an out-of-date block apart from a missing one and does not offer the command as ready',
    async () => {
      const h = home();
      const bin = join(h, '.openknowledge', 'bin');
      mkdirSync(bin, { recursive: true });
      symlinkSync(WRAPPER, join(bin, 'ok'));
      const zshrc = join(h, '.zshrc');
      const zprofile = join(h, '.zprofile');
      writeFileSync(
        zshrc,
        '# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n',
      );
      writeFileSync(zprofile, 'export BAR=1\n');
      chmodSync(zshrc, 0o444);
      chmodSync(zprofile, 0o444);
      try {
        const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(computePathLeg(result)).toEqual({
          status: 'partial',
          summary:
            "Couldn't update ~/.zshrc, ~/.zprofile. Check their permissions. The managed block in ~/.zshrc is out of date. No shell file has a current managed block yet. Removed the ok command. Fix the file's permissions, then try again.",
        });
      } finally {
        chmodSync(zshrc, 0o644);
        chmodSync(zprofile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a late redelivery of a report leaves a newer pass record alone',
    async () => {
      const h = home();
      const bashProfile = join(h, '.bash_profile');
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      const movedExe = MOVED_APP.executablePath;
      let startup: EnsureCliOnPathResult;
      try {
        startup = await ensureCliOnPath(
          baseOpts(h, { executablePath: movedExe, consentDecision: GRANTED }),
        );
      } finally {
        chmodSync(bashProfile, 0o644);
      }
      if (startup.status !== 'installed-partial') throw new Error(startup.status);
      const deliver = () =>
        markPathFailuresReported({
          home: h,
          platform: 'darwin',
          pass: startup.marker,
          failedRcFiles: startup.failedRcFiles,
        });

      deliver();
      expect(readMarkerFile(h).rcFailuresReported).toEqual([bashProfile]);

      await ensureCliOnPath(baseOpts(h, { executablePath: movedExe, consentDecision: GRANTED }));
      expect(readMarkerFile(h).rcFailuresReported).toEqual([]);

      deliver();
      expect(readMarkerFile(h).rcFailuresReported).toEqual([]);
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'recording a delivered report changes only the report record, and an unwritable marker leaves the set reportable',
    async () => {
      const h = home();
      const bashProfile = join(h, '.bash_profile');
      const markerPath = pathInstallMarkerPath(h);
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      const movedExe = MOVED_APP.executablePath;
      const launch = () =>
        ensureCliOnPath(baseOpts(h, { executablePath: movedExe, consentDecision: GRANTED }));
      try {
        const first = await launch();
        const events: Array<Record<string, unknown>> = [];
        chmodSync(markerPath, 0o444);
        try {
          expect(() =>
            pathReportOnDelivery({
              home: h,
              platform: 'darwin',
              result: first,
              logger: { event: (e) => events.push(e) },
            })?.(),
          ).not.toThrow();
        } finally {
          chmodSync(markerPath, 0o644);
        }
        expect(events).toContainEqual(
          expect.objectContaining({ event: 'path-install-report-record-failed' }),
        );

        const second = await launch();
        expect(computePathLeg(second).status).toBe('partial');
        const before = readMarkerFile(h);
        const record = pathReportOnDelivery({ home: h, platform: 'darwin', result: second });
        expect(record).toBeTypeOf('function');
        record?.();

        expect(readMarkerFile(h)).toEqual({ ...before, rcFailuresReported: [bashProfile] });
        expect(
          pathReportOnDelivery({ home: h, platform: 'darwin', result: await launch() }),
        ).toBeTypeOf('function');
      } finally {
        chmodSync(bashProfile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a failure that clears and later recurs is reported again',
    async () => {
      const h = home();
      const bashProfile = join(h, '.bash_profile');
      const staleBlock =
        'export BAR=1\n# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n';
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const movedExe = MOVED_APP.executablePath;
      writeFileSync(bashProfile, staleBlock);
      chmodSync(bashProfile, 0o444);
      try {
        const failed = await ensureCliOnPath(
          baseOpts(h, { executablePath: movedExe, consentDecision: GRANTED }),
        );
        pathReportOnDelivery({ home: h, platform: 'darwin', result: failed })?.();
        chmodSync(bashProfile, 0o644);

        const cleared = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
        expect(cleared.status).toBe('installed');
        expect(readMarkerFile(h).rcFailuresReported).toEqual([]);

        writeFileSync(bashProfile, staleBlock);
        chmodSync(bashProfile, 0o444);
        const recurred = await ensureCliOnPath(
          baseOpts(h, { executablePath: movedExe, consentDecision: GRANTED }),
        );

        expect(computePathLeg(recurred).status).toBe('partial');
      } finally {
        chmodSync(bashProfile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a partial pass with a held file and a removed ok link names the replacement and keeps its other notices',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      const fishConfig = join(h, '.config', 'fish');
      mkdirSync(fishConfig, { recursive: true });
      writeFileSync(join(fishConfig, 'config.fish'), '');
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const fishConf = join(fishConfig, 'conf.d', 'openknowledge.fish');
      expect(readFileSync(fishConf, 'utf8')).toContain('# >>> openknowledge cli >>>');
      unlinkSync(fishConf);
      symlinkSync(WRAPPER, join(h, '.openknowledge', 'bin', 'ok'));
      const leftover = join(h, 'old-bin', 'open-knowledge');
      mkdirSync(dirname(leftover), { recursive: true });
      symlinkSync(WRAPPER, leftover);
      const marker = readMarkerFile(h);
      writeFileSync(
        pathInstallMarkerPath(h),
        JSON.stringify({
          ...marker,
          extraSymlinks: [
            { path: leftover, target: WRAPPER, createdAt: GRANTED.at, kind: 'created' },
          ],
        }),
      );
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      try {
        const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(readFileSync(zshrc, 'utf8')).toContain('# >>> openknowledge cli >>>');
        expect(readFileSync(fishConf, 'utf8')).toContain('# >>> openknowledge cli >>>');
        expect(computePathLeg(result)).toEqual({
          status: 'partial',
          summary:
            "Couldn't update ~/.bash_profile. Check its permissions. openknowledge is on your PATH through the managed block in ~/.zshrc, ~/.zprofile, ~/.config/fish/conf.d/openknowledge.fish. Removed the ok command. Use openknowledge instead. Removed 1 leftover symlink(s) created by an older version. Fix the file's permissions, then try again.",
        });
      } finally {
        chmodSync(bashProfile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a failure set that shrinks is reported again',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(zshrc, 'export FOO=1\n');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(zshrc, 0o444);
      chmodSync(bashProfile, 0o444);
      try {
        await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
        chmodSync(bashProfile, 0o644);

        const shrunk = computePathLeg(
          await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED })),
        );

        expect(shrunk).toEqual({
          status: 'partial',
          summary:
            "Couldn't update ~/.zshrc. Check its permissions. openknowledge is on your PATH through the managed block in ~/.zprofile, ~/.bash_profile. Fix the file's permissions, then try again.",
        });
      } finally {
        chmodSync(zshrc, 0o644);
        chmodSync(bashProfile, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a pending rc file is retried by the next grant even when the managed bin dir is already on PATH',
    async () => {
      const h = home();
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      const onPath = {
        spawn: async () => ({ code: 0, stdout: `${h}/.openknowledge/bin:/usr/bin`, stderr: '' }),
      };
      try {
        await ensureCliOnPath(baseOpts(h, { ...onPath, consentDecision: GRANTED }));
      } finally {
        chmodSync(bashProfile, 0o644);
      }

      const regrant = await ensureCliOnPath(baseOpts(h, { ...onPath, consentDecision: GRANTED }));

      expect(regrant.status).toBe('installed');
      expect(readFileSync(bashProfile, 'utf8')).toContain('# >>> openknowledge cli >>>');
      expect(readMarkerFile(h).rcPending).toEqual([]);
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a recorded rc file outside the current targets that cannot be read is named and stays recorded',
    async () => {
      const h = home();
      const fishConf = join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish');
      await ensureCliOnPath(
        baseOpts(h, {
          env: { HOME: h, SHELL: '/opt/homebrew/bin/fish' },
          consentDecision: GRANTED,
        }),
      );
      chmodSync(dirname(fishConf), 0o000);
      try {
        const leg = computePathLeg(
          await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED })),
        );

        expect(leg.status === 'partial' ? leg.summary : '').toContain(
          "Couldn't update ~/.config/fish/conf.d/openknowledge.fish.",
        );
        expect(readMarkerFile(h).rcFiles).toContain(fishConf);
      } finally {
        chmodSync(dirname(fishConf), 0o755);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a managed block that could not be rewritten stays recorded rather than pending',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      writeFileSync(
        zshrc,
        'export FOO=1\n\n# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n',
      );
      chmodSync(zshrc, 0o444);
      try {
        const blocked = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(blocked.status).toBe('installed-partial');
        expect(readMarkerFile(h)).toMatchObject({
          rcFiles: [zshrc, join(h, '.zprofile')],
          rcPending: [],
        });
      } finally {
        chmodSync(zshrc, 0o644);
      }
    },
  );
  test.each([
    {
      label: 'nothing else puts the managed bin dir on PATH',
      path: (_h: string) => '/usr/bin:/bin',
    },
    {
      label: 'the managed bin dir is already on PATH',
      path: (h: string) => `${h}/.openknowledge/bin:/usr/bin`,
    },
  ])('repairs a ~/.ok folder renamed to ~/.openknowledge when $label', async ({ path }) => {
    const h = home();
    const bin = join(h, '.openknowledge', 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(WRAPPER, join(bin, 'ok'));
    symlinkSync(RETIRED_WRAPPER, join(bin, 'open-knowledge'));
    writeFileSync(
      join(h, '.openknowledge', 'env.sh'),
      'case ":$' +
        '{PATH}:" in\n  *:"$' +
        '{HOME}/.ok/bin":*) ;;\n  *) export PATH="$' +
        '{HOME}/.ok/bin:$' +
        '{PATH}" ;;\nesac\n',
    );
    writeFileSync(
      join(h, '.zshrc'),
      '# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n',
    );
    const markerPath = pathInstallMarkerPath(h);
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        installedAt: '2026-05-01T00:00:00.000Z',
        bundleVersion: '0.4.0',
        bundleWrapperPath: WRAPPER,
        binDir: join(h, '.ok', 'bin'),
        envShimPath: join(h, '.ok', 'env.sh'),
        rcFiles: [join(h, '.zshrc')],
        rcOptOuts: [],
        pathDiscovery: null,
        extraSymlinks: [],
        consent: GRANTED,
      }),
    );
    const grant = () =>
      ensureCliOnPath(
        baseOpts(h, {
          consentDecision: GRANTED,
          spawn: async () => ({ code: 0, stdout: path(h), stderr: '' }),
        }),
      );

    const result = await grant();

    expect(result.status).toBe('installed');
    expect(() => lstatSync(join(bin, 'ok'))).toThrow();
    expect(() => lstatSync(join(bin, 'open-knowledge'))).toThrow();
    expect(readlinkSync(join(bin, 'openknowledge'))).toBe(WRAPPER);
    const zshrc = readFileSync(join(h, '.zshrc'), 'utf8');
    expect(zshrc).toContain('# >>> openknowledge cli >>>');
    expect(zshrc).not.toContain('open-knowledge cli');
    expect(zshrc).toContain(
      '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"',
    );
    expect(zshrc).not.toContain('$HOME/.ok/');
    const envSh = readFileSync(join(h, '.openknowledge', 'env.sh'), 'utf8');
    expect(envSh).toContain('$' + '{HOME}/.openknowledge/bin');
    expect(envSh).not.toContain('.ok/bin');
    expect(existsSync(join(h, '.ok'))).toBe(false);
    expect((await grant()).status).toBe('installed-silent');
  });

  test('repairs a ~/.ok folder renamed onto ~/.openknowledge after this build already ran', async () => {
    const h = home();
    const retiredBin = join(h, '.ok', 'bin');
    mkdirSync(retiredBin, { recursive: true });
    symlinkSync(WRAPPER, join(retiredBin, 'ok'));
    symlinkSync(RETIRED_WRAPPER, join(retiredBin, 'open-knowledge'));
    writeFileSync(
      join(h, '.ok', 'env.sh'),
      'case ":$' +
        '{PATH}:" in\n  *:"$' +
        '{HOME}/.ok/bin":*) ;;\n  *) export PATH="$' +
        '{HOME}/.ok/bin:$' +
        '{PATH}" ;;\nesac\n',
    );
    writeFileSync(
      join(h, '.zshrc'),
      '# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n',
    );
    const markerPath = pathInstallMarkerPath(h);
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        installedAt: '2026-05-01T00:00:00.000Z',
        bundleVersion: '0.4.0',
        bundleWrapperPath: WRAPPER,
        binDir: retiredBin,
        envShimPath: join(h, '.ok', 'env.sh'),
        rcFiles: [join(h, '.zshrc')],
        rcOptOuts: [],
        pathDiscovery: null,
        extraSymlinks: [],
        consent: GRANTED,
      }),
    );
    const grant = () => ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    expect((await grant()).status).toBe('installed');
    renameSync(join(h, '.openknowledge'), join(h, '.openknowledge-aside'));
    renameSync(join(h, '.ok'), join(h, '.openknowledge'));

    const result = await grant();

    expect(result.status).toBe('installed');
    const bin = join(h, '.openknowledge', 'bin');
    expect(() => lstatSync(join(bin, 'ok'))).toThrow();
    expect(() => lstatSync(join(bin, 'open-knowledge'))).toThrow();
    expect(readlinkSync(join(bin, 'openknowledge'))).toBe(WRAPPER);
    const envSh = readFileSync(join(h, '.openknowledge', 'env.sh'), 'utf8');
    expect(envSh).toContain('$' + '{HOME}/.openknowledge/bin');
    expect(envSh).not.toContain('.ok/bin');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain(
      '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"',
    );
    expect((await grant()).status).toBe('installed-silent');
  });

  test('leaves an ok link the user put in the managed bin dir alone', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const userLink = join(h, '.openknowledge', 'bin', 'ok');
    symlinkSync('/usr/local/bin/my-ok', userLink);

    const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

    expect(result.status).toBe('installed-silent');
    expect(readlinkSync(userLink)).toBe('/usr/local/bin/my-ok');
  });

  test('removes a retired ok link in the managed bin dir that points at this wrapper', async () => {
    const h = home();
    const bin = join(h, '.openknowledge', 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(WRAPPER, join(bin, 'ok'));
    const events: Array<Record<string, unknown>> = [];

    const result = await ensureCliOnPath(
      baseOpts(h, { consentDecision: GRANTED, logger: { event: (e) => events.push(e) } }),
    );

    expect(result.status).toBe('installed');
    if (result.status === 'installed') {
      expect(result.summary).toBe(
        'Added openknowledge to your PATH — managed block in ~/.zshrc, ~/.zprofile. Removed the ok command. Use openknowledge instead.',
      );
    }
    expect(() => lstatSync(join(bin, 'ok'))).toThrow();
    expect(readlinkSync(join(bin, 'openknowledge'))).toBe(WRAPPER);
    expect(events).toContainEqual({
      event: 'path-install-extra-symlink-removed',
      path: join(bin, 'ok'),
    });
    expect(readMarkerFile(h).extraSymlinks).toEqual([]);
  });

  test('records a refused retired ok link once and removes it once the refusal clears', async () => {
    const h = home();
    const retired = join(h, '.openknowledge', 'bin', 'ok');
    mkdirSync(dirname(retired), { recursive: true });
    symlinkSync(WRAPPER, retired);
    let refuseRetired = true;
    const fs: NonNullable<EnsureOpts['fs']> = {
      existsSync,
      readFileSync,
      writeFileSync,
      mkdirSync,
      symlinkSync,
      renameSync,
      readlinkSync,
      lstatSync,
      unlinkSync: (path) => {
        if (refuseRetired && path === retired) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        unlinkSync(path);
      },
    };
    const launch = () =>
      ensureCliOnPath(baseOpts(h, { fs, consentDecision: GRANTED, logger: { event: () => {} } }));

    await launch();
    await launch();
    await launch();

    expect(readlinkSync(retired)).toBe(WRAPPER);
    expect(readMarkerFile(h).extraSymlinks).toEqual([
      expect.objectContaining({ path: retired, target: WRAPPER }),
    ]);

    refuseRetired = false;
    await launch();

    expect(() => lstatSync(retired)).toThrow();
    expect(readMarkerFile(h).extraSymlinks).toEqual([]);
    expect((await launch()).status).toBe('installed-silent');
  });

  test('leaves an ok link in the managed bin dir that points somewhere else', async () => {
    const h = home();
    const bin = join(h, '.openknowledge', 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync('/usr/local/bin/my-ok', join(bin, 'ok'));

    const result = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

    expect(result.status).toBe('installed');
    expect(readlinkSync(join(bin, 'ok'))).toBe('/usr/local/bin/my-ok');
    expect(readMarkerFile(h).extraSymlinks).toEqual([]);
  });

  test('an app update is flagged at launch and the next grant repoints the command to the new bundle', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const newExe = MOVED_APP.executablePath;
    const newWrapper = MOVED_APP.launcher('openknowledge.sh');
    const link = join(h, '.openknowledge', 'bin', 'openknowledge');
    const status = () =>
      computePathInstallStatus({
        home: h,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
        executablePath: newExe,
      });

    expect((await ensureCliOnPath(baseOpts(h, { executablePath: newExe }))).status).toBe('skipped');
    expect(readlinkSync(link)).toBe(WRAPPER);
    expect(status()).toMatchObject({ state: 'installed', needsFix: true });

    const result = await ensureCliOnPath(
      baseOpts(h, { executablePath: newExe, consentDecision: GRANTED }),
    );
    expect(result.status).toBe('installed-silent');
    expect(readlinkSync(link)).toBe(newWrapper);
    expect(status().needsFix).toBeUndefined();
  });
  test('a command an earlier build linked to the main CLI wrapper links to the launcher the app ships, and its retired links go', async () => {
    const linked = 'openknowledge.sh';
    const app = stableApp(['ok.sh', linked]);
    const mainCliWrapper = app.launcher('ok.sh');
    const h = home();
    const bin = join(h, '.openknowledge', 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(mainCliWrapper, join(bin, 'open-knowledge'));
    symlinkSync(mainCliWrapper, join(bin, 'ok'));
    mkdirSync(dirname(pathInstallMarkerPath(h)), { recursive: true });
    writeFileSync(
      pathInstallMarkerPath(h),
      JSON.stringify({
        version: 1,
        installedAt: '2026-07-01T00:00:00.000Z',
        bundleVersion: '0.4.0',
        bundleWrapperPath: mainCliWrapper,
        binDir: bin,
        envShimPath: join(h, '.openknowledge', 'env.sh'),
        rcFiles: [],
        extraSymlinks: [],
      }),
    );

    const result = await ensureCliOnPath(
      baseOpts(h, { executablePath: app.executablePath, consentDecision: GRANTED }),
    );

    expect(result).toMatchObject({
      status: 'installed',
      summary:
        'Added openknowledge to your PATH — managed block in ~/.zshrc, ~/.zprofile. Removed the ok and open-knowledge commands. Use openknowledge instead.',
    });
    const command = readlinkSync(join(bin, 'openknowledge'));
    expect(command).toBe(app.launcher(linked));
    expect(existsSync(command)).toBe(true);
    expect(() => lstatSync(join(bin, 'ok'))).toThrow();
    expect(() => lstatSync(join(bin, 'open-knowledge'))).toThrow();
    expect(readMarkerFile(h).bundleWrapperPath).toBe(app.launcher(linked));
  });
});

describe('computePathInstallDescriptor', () => {
  test('a granted install whose command link was deleted is offered for setup again', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const descriptor = () =>
      computePathInstallDescriptor({
        home: h,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
        executablePath: EXE,
      });
    expect(descriptor().alreadyInstalled).toBe(true);

    unlinkSync(join(h, '.openknowledge', 'bin', 'openknowledge'));

    expect(descriptor().alreadyInstalled).toBe(false);
  });

  test('fresh zsh machine: touchable rc files listed tildified, nothing installed yet', () => {
    const h = home();
    const descriptor = computePathInstallDescriptor({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(descriptor).toEqual({
      commandName: 'openknowledge',
      shellDetected: true,
      rcFilesToTouch: ['~/.zshrc', '~/.zprofile'],
      alreadyInstalled: false,
    });
  });

  test('a fresh macOS Bash machine gets .bash_profile and .bashrc; an existing profile remains sufficient evidence', () => {
    const freshHome = home();
    expect(
      computePathInstallDescriptor({
        home: freshHome,
        platform: 'darwin',
        env: { SHELL: '/bin/bash' },
      }).rcFilesToTouch,
    ).toEqual(['~/.bash_profile', '~/.bashrc']);

    const configuredHome = home();
    writeFileSync(join(configuredHome, '.bash_profile'), 'export BAR=1\n');
    expect(
      computePathInstallDescriptor({
        home: configuredHome,
        platform: 'darwin',
        env: { SHELL: '/bin/sh' },
      }).rcFilesToTouch,
    ).toEqual(['~/.bash_profile']);
  });

  test.each([
    { existing: '.bash_login', platform: 'darwin' },
    { existing: '.profile', platform: 'darwin' },
    { existing: '.bash_login', platform: 'linux' },
  ])(
    'a Bash user whose login file is $existing on $platform gets that file and .bashrc',
    ({ existing, platform }) => {
      const h = home();
      writeFileSync(join(h, existing), 'export BAR=1\n');
      expect(
        computePathInstallDescriptor({ home: h, platform, env: { SHELL: '/bin/bash' } })
          .rcFilesToTouch,
      ).toEqual([`~/${existing}`, '~/.bashrc']);
    },
  );

  test('a fresh Linux Bash machine gets .profile and .bashrc', () => {
    const h = home();
    expect(
      computePathInstallDescriptor({ home: h, platform: 'linux', env: { SHELL: '/bin/bash' } })
        .rcFilesToTouch,
    ).toEqual(['~/.profile', '~/.bashrc']);
  });

  test.each(['darwin', 'linux'])(
    'a grant on %s writes the block to the files a login shell reads',
    async (platform) => {
      const h = home();
      const zsh = await ensureCliOnPath(
        baseOpts(h, {
          platform,
          executablePath: platform === 'linux' ? '/opt/OpenKnowledge/openknowledge' : EXE,
          consentDecision: GRANTED,
        }),
      );
      expect(zsh.status).toBe('installed');
      expect(readFileSync(join(h, '.zprofile'), 'utf8')).toContain('# >>> openknowledge cli >>>');

      const b = home();
      await ensureCliOnPath(
        baseOpts(b, {
          platform,
          executablePath: platform === 'linux' ? '/opt/OpenKnowledge/openknowledge' : EXE,
          env: { HOME: b, SHELL: '/bin/bash' },
          consentDecision: GRANTED,
        }),
      );
      const login = platform === 'linux' ? '.profile' : '.bash_profile';
      expect(readFileSync(join(b, login), 'utf8')).toContain('# >>> openknowledge cli >>>');
      expect(readFileSync(join(b, '.bashrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    },
  );
  test('on Windows, where the installer owns PATH, the command reads as set up with nothing to toggle', () => {
    const h = home();
    writeFileSync(join(h, '.bash_profile'), '');
    const descriptor = (platform: string) =>
      computePathInstallDescriptor({ home: h, platform, env: { SHELL: '/usr/bin/bash' } });

    expect(descriptor('darwin')).toMatchObject({ shellDetected: true, alreadyInstalled: false });
    expect(descriptor('win32')).toMatchObject({ shellDetected: false, alreadyInstalled: true });
  });

  test('an unsupported shell with no recognized config has no PATH target', () => {
    const h = home();
    expect(
      computePathInstallDescriptor({
        home: h,
        platform: 'darwin',
        env: { SHELL: '/bin/nu' },
      }),
    ).toEqual({
      commandName: 'openknowledge',
      shellDetected: false,
      rcFilesToTouch: [],
      alreadyInstalled: false,
    });
  });

  test('fish is targeted when it is the login shell or has independent usage evidence', () => {
    const loginShellHome = home();
    expect(
      computePathInstallDescriptor({
        home: loginShellHome,
        platform: 'darwin',
        env: { SHELL: '/opt/homebrew/bin/fish' },
      }).rcFilesToTouch,
    ).toEqual(['~/.config/fish/conf.d/openknowledge.fish']);

    const configuredHome = home();
    mkdirSync(join(configuredHome, '.config', 'fish'), { recursive: true });
    writeFileSync(join(configuredHome, '.config', 'fish', 'config.fish'), '# user config\n');
    expect(
      computePathInstallDescriptor({
        home: configuredHome,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
      }).rcFilesToTouch,
    ).toEqual(['~/.zshrc', '~/.zprofile', '~/.config/fish/conf.d/openknowledge.fish']);

    const usedHome = home();
    mkdirSync(join(usedHome, '.config', 'fish'), { recursive: true });
    writeFileSync(
      join(usedHome, '.config', 'fish', 'fish_variables'),
      '# This file contains fish universal variable definitions.\n',
    );
    expect(
      computePathInstallDescriptor({
        home: usedHome,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
      }).rcFilesToTouch,
    ).toEqual(['~/.zshrc', '~/.zprofile', '~/.config/fish/conf.d/openknowledge.fish']);
  });

  test('a legacy OK-created fish directory and conf file are not Fish-detection evidence', async () => {
    const h = home();
    const fishConf = join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish');
    mkdirSync(dirname(fishConf), { recursive: true });
    const legacyBlock =
      '# >>> open-knowledge cli >>>\n# legacy OK-owned block\n# <<< open-knowledge cli <<<\n';
    writeFileSync(fishConf, legacyBlock);

    const descriptor = computePathInstallDescriptor({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(descriptor.rcFilesToTouch).toEqual(['~/.zshrc', '~/.zprofile']);
    expect(descriptor.alreadyInstalled).toBe(false);

    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    expect(readFileSync(fishConf, 'utf8')).toBe(legacyBlock);
    expect(readMarkerFile(h).rcFiles as string[]).not.toContain(fishConf);

    expect(
      removePathShimFromRcFiles({ platform: 'darwin', home: h, env: { SHELL: '/bin/zsh' } }).status,
    ).toBe('removed');
    expect(existsSync(fishConf)).toBe(false);
  });

  test('a healthy managed block flips alreadyInstalled', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const descriptor = computePathInstallDescriptor({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(descriptor.alreadyInstalled).toBe(true);
    expect(descriptor.shellDetected).toBe(true);
  });

  test('an explicit grant writes the promised block even when ~/.openknowledge/bin is already on the discovered PATH', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h));
    await ensureCliOnPath(
      baseOpts(h, {
        consentDecision: GRANTED,
        spawn: async () => ({ code: 0, stdout: `${h}/.openknowledge/bin:/usr/bin`, stderr: '' }),
      }),
    );
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    const descriptor = computePathInstallDescriptor({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(descriptor.alreadyInstalled).toBe(true);
  });

  test('an opted-out rc file stays in the touch list, since an explicit Add re-adds it', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');
    writeFileSync(
      pathInstallMarkerPath(h),
      JSON.stringify({ ...readMarkerFile(h), rcOptOuts: [join(h, '.zshrc')] }),
    );
    const descriptor = computePathInstallDescriptor({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(descriptor.rcFilesToTouch).toContain('~/.zshrc');
    expect(descriptor.shellDetected).toBe(true);

    const events: Array<{ event: string; [key: string]: unknown }> = [];
    await ensureCliOnPath(
      baseOpts(h, { consentDecision: GRANTED, logger: { event: (e) => events.push(e) } }),
    );
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    expect(readMarkerFile(h).rcOptOuts).toEqual([]);
    expect(events).toContainEqual({ event: 'path-install-rc-opt-outs-cleared', count: 1 });
  });
});

describe('computePathLeg', () => {
  const marker = {} as Extract<EnsureCliOnPathResult, { status: 'installed' }>['marker'];

  test('installed → installed leg with its summary (the only success that toasts)', () => {
    expect(
      computePathLeg({ status: 'installed', marker, summary: 'Added openknowledge to PATH.' }),
    ).toEqual({
      status: 'installed',
      summary: 'Added openknowledge to PATH.',
    });
  });

  test('installed-silent → none (symlink-only repoint stays silent)', () => {
    expect(computePathLeg({ status: 'installed-silent', marker })).toEqual({ status: 'none' });
  });

  test('failed-all → failed leg carrying the error', () => {
    expect(computePathLeg({ status: 'failed-all', error: 'EACCES' })).toEqual({
      status: 'failed',
      summary: 'EACCES',
    });
  });

  test('skipped / healthy-current → none', () => {
    expect(computePathLeg({ status: 'skipped', reason: 'platform' })).toEqual({ status: 'none' });
    expect(computePathLeg({ status: 'healthy-current', marker })).toEqual({ status: 'none' });
  });
});

describe('pathInstallOutcome', () => {
  const marker = {} as Extract<EnsureCliOnPathResult, { status: 'installed' }>['marker'];

  test('every pass that leaves PATH set up is ok', () => {
    expect(pathInstallOutcome({ status: 'installed', marker, summary: 'Added.' })).toEqual({
      ok: true,
    });
    expect(pathInstallOutcome({ status: 'installed-silent', marker })).toEqual({ ok: true });
    expect(pathInstallOutcome({ status: 'healthy-current', marker })).toEqual({ ok: true });
  });

  test('a partial pass fails with its composed message, marked partial', () => {
    expect(
      pathInstallOutcome({
        status: 'installed-partial',
        marker,
        summary: '',
        error: "Couldn't update ~/.zshrc.",
        alreadyReported: false,
      }),
    ).toEqual({ ok: false, error: "Couldn't update ~/.zshrc.", partial: true });
  });

  test('a pass that failed outright fails with its raw error', () => {
    expect(pathInstallOutcome({ status: 'failed-all', error: 'EACCES' })).toEqual({
      ok: false,
      error: 'EACCES',
    });
  });
});

describe('computePathInstallStatus / removePathShimFromRcFiles — the Settings → AI tools PATH toggle', () => {
  test('grant → installed reads true; remove strips every block, deletes the OK-owned fish conf, and records declined', async () => {
    const h = home();
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');
    mkdirSync(join(h, '.config', 'fish'), { recursive: true });
    writeFileSync(join(h, '.config', 'fish', 'config.fish'), '# user fish config\n');
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const env = { SHELL: '/bin/zsh' };
    expect(computePathInstallStatus({ platform: 'darwin', home: h, env }).state).toBe('installed');

    const result = removePathShimFromRcFiles({ platform: 'darwin', home: h, env });
    expect(result.status).toBe('removed');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).not.toContain('# >>> openknowledge cli >>>');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('export FOO=1');
    expect(existsSync(join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish'))).toBe(false);
    const marker = readMarkerFile(h);
    expect(marker.rcFiles).toEqual([]);
    expect((marker.consent as { status: string }).status).toBe('declined');
    expect(marker.rcOptOuts).toEqual([]);
    expect(computePathInstallStatus({ platform: 'darwin', home: h, env }).state).toBe(
      'not-installed',
    );
  });

  test('startup after a Settings removal never re-appends; a Settings re-install does', async () => {
    const h = home();
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    removePathShimFromRcFiles({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });

    await ensureCliOnPath(baseOpts(h));
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).not.toContain('# >>> openknowledge cli >>>');

    const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    expect(regrant.status).toBe('installed');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    expect(
      computePathInstallStatus({ home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } }).state,
    ).toBe('installed');
  });

  test('re-grant works even when the probe shell inherits a stale PATH containing ~/.openknowledge/bin', async () => {
    const h = home();
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');
    const stalePathSpawn = async () => ({
      code: 0,
      stdout: `${join(h, '.openknowledge', 'bin')}:/usr/bin:/bin`,
      stderr: '',
    });
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED, spawn: stalePathSpawn }));
    removePathShimFromRcFiles({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });

    const regrant = await ensureCliOnPath(
      baseOpts(h, { consentDecision: GRANTED, spawn: stalePathSpawn }),
    );
    expect(regrant.status).toBe('installed');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
    expect(
      computePathInstallStatus({ home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } }).state,
    ).toBe('installed');
  });

  test('a wedged granted-but-blockless marker heals on the next explicit grant', async () => {
    const h = home();
    writeFileSync(join(h, '.zshrc'), 'export FOO=1\n');
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    removePathShimFromRcFiles({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    const marker = readMarkerFile(h);
    writeFileSync(
      pathInstallMarkerPath(h),
      JSON.stringify({ ...marker, rcFiles: [], consent: GRANTED }, null, 2),
    );
    const probe = { home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } };

    expect(computePathInstallStatus(probe).state).toBe('not-installed');
    expect(computePathInstallDescriptor(probe).alreadyInstalled).toBe(false);

    const regrant = await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    expect(regrant.status).toBe('installed');
    expect(readFileSync(join(h, '.zshrc'), 'utf8')).toContain('# >>> openknowledge cli >>>');
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an unreadable rc file fails the removal and keeps the recorded consent',
    async () => {
      const h = home();
      const fishEnv = { SHELL: '/opt/homebrew/bin/fish' };
      await ensureCliOnPath(
        baseOpts(h, { env: { HOME: h, ...fishEnv }, consentDecision: GRANTED }),
      );
      const confD = join(h, '.config', 'fish', 'conf.d');
      chmodSync(confD, 0o000);
      try {
        const result = removePathShimFromRcFiles({ home: h, platform: 'darwin', env: fishEnv });

        expect(result.status).toBe('failed');
        expect(readMarkerFile(h).consent).toEqual(GRANTED);
      } finally {
        chmodSync(confD, 0o755);
      }
      expect(readFileSync(join(confD, 'openknowledge.fish'), 'utf8')).toContain(
        '# >>> openknowledge cli >>>',
      );
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a removal that cannot read one candidate strips nothing and names that file',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const granted = readFileSync(zshrc, 'utf8');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o000);
      try {
        const result = removePathShimFromRcFiles({
          home: h,
          platform: 'darwin',
          env: { SHELL: '/bin/zsh' },
        });

        expect(result).toEqual({
          status: 'failed',
          error: "Couldn't read ~/.bash_profile. Check its permissions, then try again.",
        });
      } finally {
        chmodSync(bashProfile, 0o644);
      }
      expect(readFileSync(zshrc, 'utf8')).toBe(granted);
      expect(readMarkerFile(h)).toMatchObject({
        consent: GRANTED,
        rcFiles: [zshrc, join(h, '.zprofile')],
      });
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a removal that cannot rewrite one file records the withdrawal over the files it stripped',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(bashProfile, 'export BAR=1\n');
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const held = readFileSync(bashProfile, 'utf8');
      chmodSync(bashProfile, 0o444);
      try {
        const result = removePathShimFromRcFiles({
          home: h,
          platform: 'darwin',
          env: { SHELL: '/bin/zsh' },
        });

        expect(result).toEqual({
          status: 'failed',
          error:
            "Couldn't remove the managed block from ~/.bash_profile. Check its permissions, then try again.",
        });
      } finally {
        chmodSync(bashProfile, 0o644);
      }
      expect(readFileSync(zshrc, 'utf8')).not.toContain('# >>> openknowledge cli >>>');
      expect(readFileSync(bashProfile, 'utf8')).toBe(held);
      expect(readMarkerFile(h)).toMatchObject({
        consent: { status: 'declined' },
        rcFiles: [bashProfile],
      });

      await ensureCliOnPath(baseOpts(h));

      expect(readFileSync(zshrc, 'utf8')).not.toContain('# >>> openknowledge cli >>>');
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a pending grant reads the same in Settings and the dialog, and Settings can withdraw it',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(bashProfile, 'export BAR=1\n');
      chmodSync(bashProfile, 0o444);
      const probe = { home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } };
      try {
        await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(computePathInstallStatus(probe)).toMatchObject({
          state: 'pending',
          pendingRcFiles: ['~/.bash_profile'],
        });
        expect(computePathInstallDescriptor(probe).alreadyInstalled).toBe(false);

        expect(removePathShimFromRcFiles(probe).status).toBe('removed');

        expect(computePathInstallStatus(probe).state).toBe('not-installed');
      } finally {
        chmodSync(bashProfile, 0o644);
      }

      const relaunch = await ensureCliOnPath(baseOpts(h));

      expect(computePathLeg(relaunch)).toEqual({ status: 'none' });
      expect(readFileSync(bashProfile, 'utf8')).toBe('export BAR=1\n');
      expect(readFileSync(zshrc, 'utf8')).not.toContain('# >>> openknowledge cli >>>');
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an out-of-date block that could not be rewritten reads as waiting in Settings and the dialog, and Settings can withdraw it',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      writeFileSync(
        zshrc,
        '# >>> open-knowledge cli >>>\n[ -f "$HOME/.ok/env.sh" ] && . "$HOME/.ok/env.sh"\n# <<< open-knowledge cli <<<\n',
      );
      chmodSync(zshrc, 0o444);
      const probe = { home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } };
      try {
        await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));

        expect(readMarkerFile(h).rcFiles).toEqual([zshrc, join(h, '.zprofile')]);
        expect(computePathInstallStatus(probe)).toMatchObject({
          state: 'outdated',
          outdatedRcFiles: ['~/.zshrc'],
        });
        expect(computePathInstallDescriptor(probe).alreadyInstalled).toBe(false);
      } finally {
        chmodSync(zshrc, 0o644);
      }

      expect(removePathShimFromRcFiles(probe).status).toBe('removed');
      expect(computePathInstallStatus(probe).state).toBe('not-installed');
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'an unreadable rc file keeps the PATH row in the dialog and Settings',
    async () => {
      const h = home();
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const zshrc = join(h, '.zshrc');
      chmodSync(zshrc, 0o000);
      const events: Array<Record<string, unknown>> = [];
      const probe = {
        home: h,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
        logger: { event: (e: Record<string, unknown> & { event: string }) => events.push(e) },
      };
      try {
        expect(computePathInstallDescriptor(probe)).toMatchObject({
          shellDetected: true,
          rcFilesToTouch: ['~/.zshrc', '~/.zprofile'],
        });
        expect(computePathInstallStatus(probe)).toMatchObject({
          shellDetected: true,
          rcFilesToTouch: ['~/.zshrc', '~/.zprofile'],
        });
        expect(events).toContainEqual(
          expect.objectContaining({
            event: 'path-install-probe-read-failed',
            path: zshrc,
            code: 'EACCES',
          }),
        );
      } finally {
        chmodSync(zshrc, 0o644);
      }
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a removal that cannot record the withdrawal strips nothing and names the record',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      const granted = readFileSync(zshrc, 'utf8');
      chmodSync(pathInstallMarkerPath(h), 0o444);
      try {
        const result = removePathShimFromRcFiles({
          home: h,
          platform: 'darwin',
          env: { SHELL: '/bin/zsh' },
        });

        expect(result).toEqual({
          status: 'failed',
          error:
            "Couldn't save your choice to ~/Library/Application Support/OpenKnowledge/path-install.json. Check its permissions, then try again.",
        });
      } finally {
        chmodSync(pathInstallMarkerPath(h), 0o644);
      }
      expect(readFileSync(zshrc, 'utf8')).toBe(granted);
      expect(readMarkerFile(h).consent).toEqual(GRANTED);
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a removal with no recorded consent records the withdrawal, so a surviving block does not re-grant it',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      const bashProfile = join(h, '.bash_profile');
      writeFileSync(bashProfile, 'export BAR=1\n');
      await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
      unlinkSync(pathInstallMarkerPath(h));
      chmodSync(bashProfile, 0o444);
      try {
        expect(
          removePathShimFromRcFiles({ home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } })
            .status,
        ).toBe('failed');
      } finally {
        chmodSync(bashProfile, 0o644);
      }

      const relaunch = await ensureCliOnPath(baseOpts(h));

      expect(computePathLeg(relaunch)).toEqual({ status: 'none' });
      expect(readFileSync(zshrc, 'utf8')).not.toContain('# >>> openknowledge cli >>>');
      expect(readMarkerFile(h).consent).toMatchObject({ status: 'declined' });
    },
  );

  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'withdrawing a grant that never wrote a file ends it, and the next launch leaves the file alone',
    async () => {
      const h = home();
      const zshrc = join(h, '.zshrc');
      writeFileSync(zshrc, 'export FOO=1\n');
      chmodSync(zshrc, 0o444);
      const probe = { home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } };
      try {
        await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
        expect(computePathInstallStatus(probe).state).toBe('pending');

        expect(removePathShimFromRcFiles(probe).status).toBe('removed');

        expect(computePathInstallStatus(probe).state).toBe('not-installed');
        expect(readMarkerFile(h).consent).toMatchObject({ status: 'declined' });
      } finally {
        chmodSync(zshrc, 0o644);
      }

      await ensureCliOnPath(baseOpts(h));

      expect(readFileSync(zshrc, 'utf8')).toBe('export FOO=1\n');
    },
  );

  test('a withdrawal after a dialog decline clears the recorded files, so the next launch records no opt-out', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    await ensureCliOnPath(baseOpts(h, { consentDecision: DECLINED }));

    expect(
      removePathShimFromRcFiles({ home: h, platform: 'darwin', env: { SHELL: '/bin/zsh' } }).status,
    ).toBe('removed');
    expect(readMarkerFile(h).rcFiles).toEqual([]);

    await ensureCliOnPath(baseOpts(h));

    expect(readMarkerFile(h).rcOptOuts).toEqual([]);
  });

  test('nothing installed and no marker → not-installed no-op', () => {
    const h = home();
    const result = removePathShimFromRcFiles({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(result.status).toBe('not-installed');
    expect(existsSync(pathInstallMarkerPath(h))).toBe(false);
  });

  test('a doubled managed block (dotfile-sync merge) comes out fully clean', async () => {
    const h = home();
    await ensureCliOnPath(baseOpts(h, { consentDecision: GRANTED }));
    const zshrc = join(h, '.zshrc');
    const withBlock = readFileSync(zshrc, 'utf8');
    const block = withBlock.slice(
      withBlock.indexOf('# >>> openknowledge cli >>>'),
      withBlock.indexOf('# <<< openknowledge cli <<<') + '# <<< openknowledge cli <<<\n'.length,
    );
    writeFileSync(zshrc, `${withBlock}\n${block}`);
    const result = removePathShimFromRcFiles({
      home: h,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
    });
    expect(result.status).toBe('removed');
    expect(readFileSync(zshrc, 'utf8')).not.toContain('openknowledge cli');
  });
});

describe('Stable installer and runtime agree on the bin dir', () => {
  test('the marker, env.sh and rc block all name the dir the runtime puts on PATH', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    try {
      const h = home();
      const result = await ensureCliOnPath(
        baseOpts(h, { env: { HOME: h, SHELL: '/usr/bin/fish' }, consentDecision: GRANTED }),
      );
      if (result.status !== 'installed') throw new Error(`unexpected ${result.status}`);
      const runtimeBin = okManagedBinDirs({ platform: 'darwin', home: h })[0];
      expect(runtimeBin).toBe(join(h, '.openknowledge', 'bin'));
      expect(result.marker.binDir).toBe(runtimeBin);
      const relative = runtimeBin?.slice(h.length);
      expect(readFileSync(result.marker.envShimPath, 'utf8')).toContain(`"$\{HOME}${relative}"`);
      expect(
        readFileSync(join(h, '.config', 'fish', 'conf.d', 'openknowledge.fish'), 'utf8'),
      ).toContain(`"$HOME${relative}"`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
