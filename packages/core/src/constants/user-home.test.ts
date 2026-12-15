import { posix } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { OPENKNOWLEDGE_DIR } from './openknowledge-dir.ts';
import { OK_CHANNEL_ENV } from './product.ts';
import { openKnowledgeUserHomeDisplayPath, posixOpenKnowledgeManagedBinDir } from './user-home.ts';

beforeEach(() => {
  vi.stubEnv(OK_CHANNEL_ENV, '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('openKnowledgeUserHomeDisplayPath', () => {
  test('names the Stable home folder by default', () => {
    expect(openKnowledgeUserHomeDisplayPath()).toBe('~/.openknowledge');
    expect(openKnowledgeUserHomeDisplayPath('global.yml')).toBe('~/.openknowledge/global.yml');
    expect(openKnowledgeUserHomeDisplayPath('logs')).toBe('~/.openknowledge/logs');
  });

  test('names the Beta home folder when the running channel is Beta', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    expect(openKnowledgeUserHomeDisplayPath('global.yml')).toBe('~/.openknowledge-beta/global.yml');
    expect(openKnowledgeUserHomeDisplayPath('secrets.yml')).toBe(
      '~/.openknowledge-beta/secrets.yml',
    );
  });
});

describe('posixOpenKnowledgeManagedBinDir', () => {
  test('is the config dir plus the bin dirname, under the given home', () => {
    expect(posixOpenKnowledgeManagedBinDir('/Users/alice')).toBe(
      `/Users/alice/${OPENKNOWLEDGE_DIR}/bin`,
    );
    expect(posixOpenKnowledgeManagedBinDir('/Users/alice')).toBe('/Users/alice/.openknowledge/bin');
  });

  test('normalizes trailing separators on the home it is given', () => {
    expect(posixOpenKnowledgeManagedBinDir('/Users/alice/')).toBe(
      '/Users/alice/.openknowledge/bin',
    );
    expect(posixOpenKnowledgeManagedBinDir('/Users/alice///')).toBe(
      '/Users/alice/.openknowledge/bin',
    );
  });

  test('collapses repeated interior separators the way posix.join would', () => {
    expect(posixOpenKnowledgeManagedBinDir('/Users//alice')).toBe(
      '/Users/alice/.openknowledge/bin',
    );
    expect(posixOpenKnowledgeManagedBinDir('//Users/alice')).toBe(
      '/Users/alice/.openknowledge/bin',
    );
  });

  test('leaves a backslash alone, since it is a legal character in a POSIX home', () => {
    expect(posixOpenKnowledgeManagedBinDir('/home/a\\b')).toBe('/home/a\\b/.openknowledge/bin');
  });

  test('leaves a root home resolvable', () => {
    expect(posixOpenKnowledgeManagedBinDir('/')).toBe('/.openknowledge/bin');
  });

  test('stays byte-identical to a posix join of the same parts', () => {
    for (const home of ['/Users/alice', '/Users/alice/', '/home/a\\b', '/']) {
      expect(posixOpenKnowledgeManagedBinDir(home)).toBe(
        posix.join(home, OPENKNOWLEDGE_DIR, 'bin'),
      );
    }
  });

  test('names the Beta home bin dir when the running channel is Beta', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    expect(posixOpenKnowledgeManagedBinDir('/Users/alice')).toBe(
      '/Users/alice/.openknowledge-beta/bin',
    );
  });

  test('takes an explicit home dir name over the running channel', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    expect(posixOpenKnowledgeManagedBinDir('/Users/alice', OPENKNOWLEDGE_DIR)).toBe(
      '/Users/alice/.openknowledge/bin',
    );
  });
});
