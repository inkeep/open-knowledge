import { afterEach, describe, expect, test, vi } from 'vitest';
import { ossInstall } from './oss-install.test-helper.ts';
import {
  backgroundProcessRestartAdvice,
  brainCliDownloadUrl,
  brainCliProduct,
  brainCliProductName,
  brainCliUpdateAdvice,
  earlierBackgroundProcessAdvice,
} from './running-product.ts';

const STABLE_HELPER =
  '/Applications/OpenKnowledge.app/Contents/Frameworks/OpenKnowledge Server.app/Contents/MacOS/OpenKnowledge Helper';
const BETA_HELPER =
  '/Applications/OpenKnowledge Beta.app/Contents/Frameworks/OpenKnowledge Beta Server.app/Contents/MacOS/OpenKnowledge Beta Helper';
const CLOUD_HELPER =
  '/Applications/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Server.app/Contents/MacOS/OpenKnowledge Cloud Helper';

function downloadUrlFor(execPath: string, platform: NodeJS.Platform): string {
  const product = brainCliProductName(execPath);
  if (product === 'oss') throw new Error(`${execPath} runs as OSS, which has no download page`);
  return brainCliDownloadUrl(product, platform);
}

describe('the brain CLI takes the product of the app that runs it', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each([
    ['/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge', 'stable'],
    [STABLE_HELPER, 'stable'],
    ['/opt/OpenKnowledge/openknowledge', 'stable'],
    ['C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe', 'stable'],
    [BETA_HELPER, 'beta'],
    ['/opt/OpenKnowledge Beta/openknowledge-beta', 'beta'],
    [CLOUD_HELPER, 'cloud'],
    ['/opt/OpenKnowledge Cloud/openknowledge-cloud', 'cloud'],
  ] as const)('%s runs as %s', (execPath, product) => {
    expect(brainCliProductName(execPath)).toBe(product);
  });

  test.each([
    [STABLE_HELPER, 'beta', 'stable'],
    [BETA_HELPER, 'stable', 'beta'],
    [CLOUD_HELPER, 'stable', 'cloud'],
    ['/opt/OpenKnowledge Beta/openknowledge-beta', 'nightly', 'beta'],
  ] as const)(
    '%s keeps its own product whatever OPENKNOWLEDGE_CHANNEL=%s says',
    (execPath, channel, product) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      expect(brainCliProductName(execPath)).toBe(product);
    },
  );

  test('outside an app, as the npm package, it runs as Stable', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', undefined);
    expect(brainCliProductName('/usr/local/bin/node')).toBe('stable');
    expect(brainCliProduct('/usr/local/bin/node').cliCommandName).toBe('openknowledge');
  });

  test.each([
    ['beta', 'beta'],
    ['cloud', 'cloud'],
  ] as const)('outside an app, OPENKNOWLEDGE_CHANNEL=%s picks %s', (channel, product) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    expect(brainCliProductName('/usr/local/bin/node')).toBe(product);
  });

  test('a Stable app gives Stable names, folders and scheme', () => {
    expect(brainCliProduct(STABLE_HELPER)).toMatchObject({
      productName: 'OpenKnowledge',
      cliCommandName: 'openknowledge',
      userHomeDirName: '.openknowledge',
      protocolScheme: 'openknowledge',
      appId: 'com.inkeep.open-knowledge',
    });
  });

  test('OSS recommends a source rebuild and has no vendor download', () => {
    ossInstall('https://selected.test');
    const executable = '/opt/OpenKnowledge-OSS/openknowledge-oss';
    expect(brainCliUpdateAdvice(executable, 'linux')).toBe(
      'Rebuild from newer source and reopen the app',
    );
    expect(brainCliProductName(executable)).toBe('oss');
  });

  test.each([
    ['an older process', earlierBackgroundProcessAdvice],
    ['a restart', backgroundProcessRestartAdvice],
  ] as const)(
    'background guidance for %s follows the admitted update policy',
    (_reason, advice) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
      expect(advice()).toMatch(/update OpenKnowledge Beta/i);
      ossInstall();
      const message = advice();
      expect(message).toContain('Rebuild from newer source and reopen the app');
      expect(message).not.toMatch(/update OpenKnowledge-OSS|download/i);
      expect(message).toContain('ask the user');
    },
  );

  test('each product points at its own download page', () => {
    expect(downloadUrlFor(STABLE_HELPER, 'darwin')).toBe('https://openknowledge.ai/download');
    expect(downloadUrlFor(BETA_HELPER, 'darwin')).toBe('https://openknowledge.ai/download/beta');
    expect(downloadUrlFor(CLOUD_HELPER, 'darwin')).toBe('https://openknowledge.ai/download/cloud');
  });

  test.each([
    [
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge Beta\\OpenKnowledge Beta.exe',
      'win32',
    ],
    ['/opt/OpenKnowledge Beta/openknowledge-beta', 'linux'],
  ] as const)(
    'Beta at %s on %s points at the beta releases list, since the Beta download page serves the macOS app',
    (execPath, platform) => {
      expect(downloadUrlFor(execPath, platform)).toBe(
        'https://github.com/inkeep/openknowledge/releases?q=beta&expanded=true',
      );
    },
  );

  test.each([
    [
      STABLE_HELPER,
      'Update the app (run `openknowledge update`, or download it from https://openknowledge.ai/download)',
    ],
    [
      BETA_HELPER,
      'Update the app (run `openknowledge-beta update`, or download it from https://openknowledge.ai/download/beta)',
    ],
    [
      CLOUD_HELPER,
      'Update the app (run `openknowledge-cloud update`, or download it from https://openknowledge.ai/download/cloud)',
    ],
  ] as const)(
    'the update advice from %s names its own command and download page',
    (execPath, advice) => {
      expect(brainCliUpdateAdvice(execPath, 'darwin')).toBe(advice);
    },
  );
});
