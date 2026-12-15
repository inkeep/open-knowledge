import { afterEach, describe, expect, test, vi } from 'vitest';
import { okCliCommandName, okUserHomeLabel } from './channel-cli-copy';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('channel CLI copy', () => {
  test('names Stable without a desktop bridge', () => {
    expect(okCliCommandName()).toBe('openknowledge');
    expect(okUserHomeLabel('secrets.yml')).toBe('~/.openknowledge/secrets.yml');
  });

  test('names Beta when main hands the window the Beta command', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'openknowledge-beta' } });
    expect(okCliCommandName()).toBe('openknowledge-beta');
    expect(okUserHomeLabel('secrets.yml')).toBe('~/.openknowledge-beta/secrets.yml');
  });

  test('names Cloud when main hands the window the Cloud command', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'openknowledge-cloud' } });
    expect(okCliCommandName()).toBe('openknowledge-cloud');
    expect(okUserHomeLabel('secrets.yml')).toBe('~/.openknowledge-cloud/secrets.yml');
  });

  test('falls back to Stable for a command no channel owns', () => {
    vi.stubGlobal('window', { okDesktop: { cliCommandName: 'rm -rf' } });
    expect(okCliCommandName()).toBe('openknowledge');
  });
});
