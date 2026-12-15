import { afterEach, describe, expect, test } from 'vitest';
import {
  getTerminalWindowContext,
  registerTerminalWindow,
  terminalWindowBrainFolder,
  unregisterTerminalWindow,
} from './terminal-window-registry.ts';

const WIN_A = 90_001;
const WIN_B = 90_002;

afterEach(() => {
  unregisterTerminalWindow(WIN_A);
  unregisterTerminalWindow(WIN_B);
});

describe('terminal-window registry', () => {
  test('round-trips a registered window context by windowId', () => {
    const context = {
      root: { kind: 'brain-folder', folder: '/Users/me/project' },
      projectName: 'draft.md',
    } as const;
    registerTerminalWindow(WIN_A, context);
    expect(getTerminalWindowContext(WIN_A)).toEqual(context);
  });

  test('returns undefined for an unregistered window', () => {
    expect(getTerminalWindowContext(WIN_B)).toBeUndefined();
  });

  test('unregister removes the entry', () => {
    registerTerminalWindow(WIN_A, {
      root: { kind: 'brain-folder', folder: '/Users/me/project' },
      projectName: 'project',
    });
    unregisterTerminalWindow(WIN_A);
    expect(getTerminalWindowContext(WIN_A)).toBeUndefined();
  });
});

describe('the brain folder a terminal window shows', () => {
  test('is the folder its shells start in when that is the brain folder', () => {
    registerTerminalWindow(WIN_A, {
      root: { kind: 'brain-folder', folder: '/Users/me/project' },
      projectName: 'project',
    });
    expect(terminalWindowBrainFolder(WIN_A)).toBe('/Users/me/project');
  });

  test('is none when its shells start in the home directory', () => {
    registerTerminalWindow(WIN_A, {
      root: { kind: 'home', folder: '/Users/me' },
      projectName: 'Team Notes',
    });
    expect(terminalWindowBrainFolder(WIN_A)).toBeNull();
  });

  test('is none for a window that is not a terminal window', () => {
    expect(terminalWindowBrainFolder(WIN_B)).toBeNull();
  });
});
