import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createVariantPostRemove,
  createVariantPostTransaction,
} from '../../scripts/desktop-variant-config.ts';
import { DESKTOP_VARIANTS } from '../../src/shared/desktop-variant.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeTempDirBestEffort(root);
});

const CHANNELS = [
  { variant: 'beta', retiredPostRemove: 'tests/support/retired-beta-deb-postrm.sh' },
  { variant: 'cloud', retiredPostRemove: 'tests/support/retired-cloud-deb-postrm.sh' },
] as const;

const EVERY_CHANNEL = [
  { variant: 'stable', command: 'openknowledge', retired: ['ok', 'open-knowledge'] },
  {
    variant: 'beta',
    command: 'openknowledge-beta',
    retired: ['ok-beta', 'open-knowledge-beta'],
  },
  {
    variant: 'cloud',
    command: 'openknowledge-cloud',
    retired: ['ok-cloud', 'open-knowledge-cloud'],
  },
] as const;

type Channel = { readonly variant: 'stable' | 'beta' | 'cloud' | 'oss' };

function profileOf({ variant }: Channel, root = '') {
  const { linuxExecutableName, productName } = DESKTOP_VARIANTS[variant];
  return `profile "${linuxExecutableName}" "${root}/opt/${productName}/${linuxExecutableName}" flags=(unconfined) { userns, }\n`;
}

function installRoot(channel: Channel) {
  const { productName, linuxExecutableName } = DESKTOP_VARIANTS[channel.variant];
  const root = mkdtempSync(join(tmpdir(), 'ok-linux-scripts-'));
  roots.push(root);
  const app = join(root, 'opt', productName);
  mkdirSync(join(app, 'resources/cli/bin'), { recursive: true });
  for (const dir of ['etc/apparmor.d', 'usr/bin', 'usr/share/mime', 'usr/share/applications']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(app, linuxExecutableName), '');
  writeFileSync(join(app, 'chrome-sandbox'), '');
  writeFileSync(join(app, 'resources/apparmor-profile'), profileOf(channel, root));
  writeFileSync(join(app, 'resources/cli/bin/ok.sh'), '');
  const stubs = join(root, 'stubs');
  mkdirSync(stubs);
  for (const [name, status] of [
    ['apparmor_status', 0],
    ['update-alternatives', 1],
    ['update-mime-database', 0],
    ['update-desktop-database', 0],
  ] as const) {
    writeFileSync(
      join(stubs, name),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(root, `${name}.log`)}'\nexit ${status}\n`,
    );
    chmodSync(join(stubs, name), 0o755);
  }
  writeFileSync(
    join(stubs, 'apparmor_parser'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${join(root, 'apparmor_parser.log')}'`,
      'if [ "$1" = "-R" ]; then',
      '  if [ -f "$2" ]; then',
      `    printf 'present:%s\\n' "$2" >> '${join(root, 'apparmor_parser_unload.log')}'`,
      '  else',
      `    printf 'missing:%s\\n' "$2" >> '${join(root, 'apparmor_parser_unload.log')}'`,
      '  fi',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(join(stubs, 'apparmor_parser'), 0o755);
  return root;
}

function stubCalls(root: string, name: string): string[] {
  const log = join(root, `${name}.log`);
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
}

function run(root: string, script: string, action: string) {
  const rooted = script.replace(/(?<=['" =])\/(opt|usr|etc)\//g, `${root}/$1/`);
  const result = spawnSync('bash', ['-s', action], {
    input: rooted,
    encoding: 'utf8',
    env: { PATH: `${join(root, 'stubs')}:/usr/bin:/bin` },
  });
  expect(result.status, result.stderr).toBe(0);
}

function expandMacros(script: string, { variant }: Channel) {
  const { linuxExecutableName, productName } = DESKTOP_VARIANTS[variant];
  const macros = new Map([
    ['executable', linuxExecutableName],
    ['sanitizedProductName', productName],
  ]);
  return script.replace(/\$\{([^}]*)\}/g, (macro, name: string) => macros.get(name) ?? macro);
}

const postInstall = (channel: Channel) =>
  createVariantPostTransaction(
    readFileSync(resolve(desktopRoot, 'build/deb-postinst.sh'), 'utf8'),
    channel.variant,
  );
const postRemove = (channel: Channel) =>
  expandMacros(
    createVariantPostRemove(
      readFileSync(resolve(desktopRoot, 'build/deb-postrm.sh'), 'utf8'),
      channel.variant,
    ),
    channel,
  );
const retiredPostRemove = (channel: (typeof CHANNELS)[number]) =>
  readFileSync(resolve(desktopRoot, channel.retiredPostRemove), 'utf8');
const cliLink = ({ variant }: Channel) => `usr/bin/${DESKTOP_VARIANTS[variant].cliCommandName}`;

function installedProfiles(root: string, channel: Channel) {
  const dir = join(root, 'etc/apparmor.d');
  return readdirSync(dir).filter(
    (name) => readFileSync(join(dir, name), 'utf8') === profileOf(channel, root),
  );
}

describe.skipIf(process.platform === 'win32')('Linux deb maintainer scripts', () => {
  test.each(CHANNELS)(
    'keeps the $variant AppArmor profile when the retired package’s leftover record is purged',
    (channel) => {
      const root = installRoot(channel);
      run(root, postInstall(channel), 'configure');
      expect(installedProfiles(root, channel)).toHaveLength(1);

      run(root, retiredPostRemove(channel), 'purge');

      expect(installedProfiles(root, channel)).toHaveLength(1);
    },
  );

  test.each(CHANNELS)(
    'purging the retired $variant package keeps the CLI link, and a reinstall keeps it too',
    (channel) => {
      const root = installRoot(channel);
      const wrapper = join(
        root,
        'opt',
        DESKTOP_VARIANTS[channel.variant].productName,
        'resources/cli/bin/ok.sh',
      );
      run(root, postInstall(channel), 'configure');
      run(root, retiredPostRemove(channel), 'purge');
      expect(readlinkSync(join(root, cliLink(channel)))).toBe(wrapper);

      run(root, postInstall(channel), 'configure');

      expect(readlinkSync(join(root, cliLink(channel)))).toBe(wrapper);
      expect(installedProfiles(root, channel)).toHaveLength(1);
    },
  );

  test('OSS installs and removes only its own link without retiring another installation', () => {
    const channel = { variant: 'oss' } as const;
    const root = installRoot(channel);
    const bin = join(root, 'usr/bin');
    symlinkSync('/opt/OpenKnowledge/resources/cli/bin/ok.sh', join(bin, 'openknowledge'));
    const profile = join(root, 'etc/apparmor.d/openknowledge-oss');
    writeFileSync(profile, 'foreign');
    run(root, postInstall(channel), 'configure');
    expect(readlinkSync(join(bin, 'openknowledge-oss'))).toBe(
      join(root, 'opt/OpenKnowledge-OSS/resources/cli/bin/ok.sh'),
    );
    run(root, postRemove(channel), 'remove');
    expect(() => lstatSync(join(bin, 'openknowledge-oss'))).toThrow();
    expect(readlinkSync(join(bin, 'openknowledge'))).toBe(
      '/opt/OpenKnowledge/resources/cli/bin/ok.sh',
    );
    expect(readFileSync(profile, 'utf8')).toBe('foreign');
    expect(stubCalls(root, 'update-alternatives')).toEqual([]);
  });

  test.each(EVERY_CHANNEL)(
    'the $variant postinst points $command at the CLI and retires the app link and old commands',
    (channel) => {
      const root = installRoot(channel);
      const { productName, linuxExecutableName } = DESKTOP_VARIANTS[channel.variant];
      const app = join(root, 'opt', productName);
      const wrapper = join(app, 'resources/cli/bin/ok.sh');
      symlinkSync(join(app, linuxExecutableName), join(root, 'usr/bin', linuxExecutableName));
      for (const name of channel.retired) symlinkSync(wrapper, join(root, 'usr/bin', name));
      writeFileSync(join(root, 'usr/bin/unrelated'), 'keep');

      run(root, postInstall(channel), 'configure');

      expect(readlinkSync(join(root, 'usr/bin', channel.command))).toBe(wrapper);
      for (const name of channel.retired) {
        expect(() => lstatSync(join(root, 'usr/bin', name))).toThrow();
      }
      expect(readFileSync(join(root, 'usr/bin/unrelated'), 'utf8')).toBe('keep');
      const alternatives = stubCalls(root, 'update-alternatives');
      expect(alternatives).toEqual([
        `--remove ${linuxExecutableName} ${app}/${linuxExecutableName}`,
      ]);
      expect(postInstall(channel)).not.toContain('update-alternatives --install');
    },
  );

  test.each(EVERY_CHANNEL)(
    'the $variant postinst leaves a retired command link that points elsewhere',
    (channel) => {
      const root = installRoot(channel);
      symlinkSync('/usr/local/bin/someone-else', join(root, 'usr/bin', channel.retired[1]));

      run(root, postInstall(channel), 'configure');

      expect(readlinkSync(join(root, 'usr/bin', channel.retired[1]))).toBe(
        '/usr/local/bin/someone-else',
      );
    },
  );

  test.each(EVERY_CHANNEL)('removing the $variant package removes $command', (channel) => {
    const root = installRoot(channel);
    run(root, postInstall(channel), 'configure');

    run(root, postRemove(channel), 'remove');

    expect(() => lstatSync(join(root, 'usr/bin', channel.command))).toThrow();
  });

  test.each(EVERY_CHANNEL)(
    'installing and removing the $variant package keep a $command link another installer owns',
    (channel) => {
      const root = installRoot(channel);
      const link = join(root, 'usr/bin', channel.command);
      symlinkSync('../lib/node_modules/@inkeep/openknowledge/dist/cli.mjs', link);

      run(root, postInstall(channel), 'configure');
      expect(readlinkSync(link)).toBe('../lib/node_modules/@inkeep/openknowledge/dist/cli.mjs');

      run(root, postRemove(channel), 'remove');
      expect(readlinkSync(link)).toBe('../lib/node_modules/@inkeep/openknowledge/dist/cli.mjs');
    },
  );

  test.each(EVERY_CHANNEL)('an upgrade of the $variant package keeps its CLI link', (channel) => {
    const root = installRoot(channel);
    run(root, postInstall(channel), 'configure');

    run(root, postRemove(channel), 'upgrade');
    run(root, postRemove(channel), '1');

    expect(existsSync(join(root, 'usr/bin', channel.command))).toBe(true);
  });

  test.each(CHANNELS)(
    'moves a $variant profile an earlier package installed so only one copy loads',
    (channel) => {
      const root = installRoot(channel);
      writeFileSync(
        join(root, 'etc/apparmor.d', DESKTOP_VARIANTS[channel.variant].linuxExecutableName),
        profileOf(channel, root),
      );

      run(root, postInstall(channel), 'configure');

      expect(installedProfiles(root, channel)).toHaveLength(1);
    },
  );

  test.each(CHANNELS)('removing the $variant package removes its profile and link', (channel) => {
    const root = installRoot(channel);
    run(root, postInstall(channel), 'configure');

    run(root, postRemove(channel), 'remove');

    expect(installedProfiles(root, channel)).toEqual([]);
    expect(existsSync(join(root, cliLink(channel)))).toBe(false);
    expect(stubCalls(root, 'apparmor_parser_unload')).toEqual([
      `present:${join(root, 'etc/apparmor.d', `${DESKTOP_VARIANTS[channel.variant].linuxExecutableName}-userns`)}`,
    ]);
  });

  test('removing OSS unloads and deletes only its own AppArmor profile and leaves a foreign profile loaded', () => {
    const channel = { variant: 'oss' } as const;
    const root = installRoot(channel);
    const usernsProfile = join(root, 'etc/apparmor.d/openknowledge-oss-userns');
    run(root, postInstall(channel), 'configure');
    expect(installedProfiles(root, channel)).toEqual(['openknowledge-oss-userns']);

    run(root, postRemove(channel), 'upgrade');
    run(root, postRemove(channel), '1');
    expect(stubCalls(root, 'apparmor_parser_unload')).toEqual([]);
    expect(existsSync(usernsProfile)).toBe(true);

    run(root, postRemove(channel), 'remove');
    expect(stubCalls(root, 'apparmor_parser_unload')).toEqual([`present:${usernsProfile}`]);
    expect(existsSync(usernsProfile)).toBe(false);

    writeFileSync(usernsProfile, 'profile "foreign" {}\n');
    run(root, postRemove(channel), 'remove');
    expect(stubCalls(root, 'apparmor_parser_unload')).toEqual([`present:${usernsProfile}`]);
    expect(readFileSync(usernsProfile, 'utf8')).toBe('profile "foreign" {}\n');
  });
});
