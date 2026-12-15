import { describe, expect, test, vi } from 'vitest';
import {
  requestTerminalCommand,
  subscribeToTerminalCommandRequests,
  terminalCommandFor,
  windowsTerminalCommandFor,
} from './terminal-command-events';

describe('terminalCommandFor', () => {
  test('resolves a registered id to its POSIX command line', () => {
    expect(terminalCommandFor('git-status')).toBe('git status');
  });

  test('resolves nothing for an id outside the union', () => {
    expect(terminalCommandFor('rm -rf /')).toBeUndefined();
    expect(terminalCommandFor('constructor')).toBeUndefined();
    expect(terminalCommandFor('__proto__')).toBeUndefined();
  });

  test('keeps the Windows command structured until shell composition', () => {
    expect(windowsTerminalCommandFor('git-status')).toEqual({
      executable: 'git',
      args: ['status'],
    });
    expect(windowsTerminalCommandFor('npm publish')).toBeUndefined();
  });
});

describe('the bus', () => {
  test('delivers a known id to a subscriber', () => {
    const target = new EventTarget();
    const seen = vi.fn();
    const unsubscribe = subscribeToTerminalCommandRequests(seen, target);

    requestTerminalCommand('git-status', target);

    expect(seen).toHaveBeenCalledWith('git-status');
    unsubscribe();
  });

  test('drops an event whose id is not in the union', () => {
    const target = new EventTarget();
    const seen = vi.fn();
    const unsubscribe = subscribeToTerminalCommandRequests(seen, target);

    target.dispatchEvent(
      new CustomEvent('openknowledge:terminal-command', { detail: 'npm publish' }),
    );

    expect(seen).not.toHaveBeenCalled();
    unsubscribe();
  });

  test('stops delivering after unsubscribe', () => {
    const target = new EventTarget();
    const seen = vi.fn();
    subscribeToTerminalCommandRequests(seen, target)();

    requestTerminalCommand('git-status', target);

    expect(seen).not.toHaveBeenCalled();
  });
});
