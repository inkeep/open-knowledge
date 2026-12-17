import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  cleanupBuilderFixtures,
  runBuilder,
} from '../support/electron-builder-wrapper.test-helper';

afterEach(cleanupBuilderFixtures);

function generatedConfig(fixture: string) {
  return parseYaml(readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'));
}

test.each([
  ['oss', '--mac', 'OpenKnowledge-OSS', 'com.openknowledge.oss', '.openknowledge-oss', 'oss'],
  ['stable', '--mac', 'OpenKnowledge', 'com.inkeep.open-knowledge', '.openknowledge', 'stable'],
  ['stable', '--dir', 'OpenKnowledge', 'com.inkeep.open-knowledge', '.openknowledge', 'stable'],
  [
    'beta',
    '--mac',
    'OpenKnowledge Beta',
    'com.inkeep.open-knowledge.beta',
    '.openknowledge-beta',
    'beta',
  ],
  [
    'legacy-beta',
    '--mac',
    'OpenKnowledge',
    'com.inkeep.open-knowledge',
    '.openknowledge',
    'stable',
  ],
  [
    'cloud',
    '--mac',
    'OpenKnowledge Cloud',
    'com.inkeep.open-knowledge.cloud',
    '.openknowledge-cloud',
    'cloud',
  ],
] as const)(
  'a %s %s build bundles the menu bar program as %s, with its app id, home folder and channel, among its login items',
  async (variant, target, productName, appId, userHomeDirName, channel) => {
    const { fixture, result } = await runBuilder(
      [target, '--publish', 'never'],
      0,
      false,
      'darwin',
      variant,
    );
    expect(result.status, result.stderr).toBe(0);
    const generated = generatedConfig(fixture);
    expect(JSON.parse(readFileSync(join(fixture, 'menubar.json'), 'utf8'))).toMatchObject({
      productName,
      appId,
      userHomeDirName,
      channel,
      icon: generated.mac.icon,
    });
    expect(generated.mac.extraFiles).toEqual(
      expect.arrayContaining([
        {
          from: '.variant-build/helper-Info.plist',
          to: `Frameworks/${productName} Server.app/Contents/Info.plist`,
        },
        {
          from: `menubar/${productName} Menu.app`,
          to: `Library/LoginItems/${productName} Menu.app`,
        },
        {
          from: `menubar/${productName} Launcher.app`,
          to: `Library/LoginItems/${productName} Launcher.app`,
        },
        { from: 'menubar/login-item', to: 'MacOS/login-item' },
      ]),
    );
  },
);

test.each([
  ['stable', '--win', 'win32'],
  ['beta', '--win', 'darwin'],
  ['stable', '--linux', 'linux'],
  ['cloud', '--linux', 'darwin'],
  ['stable', '--dir', 'linux'],
  ['stable', '--dir', 'win32'],
  ['stable', '--linux --dir', 'darwin'],
] as const)(
  'a %s %s build on %s builds no menu bar program and places nothing among login items',
  async (variant, target, platform) => {
    const { fixture, result } = await runBuilder(
      [...target.split(' '), '--publish', 'never'],
      0,
      false,
      platform,
      variant,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(fixture, 'project-cli.json'))).toBe(false);
    expect(existsSync(join(fixture, 'menubar.json'))).toBe(false);
    expect(generatedConfig(fixture).mac?.extraFiles ?? []).not.toContainEqual(
      expect.objectContaining({ to: expect.stringContaining('Library/LoginItems/') }),
    );
  },
);
