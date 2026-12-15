import { EMPTY_DETECTION_SNAPSHOT, EMPTY_PROBE_SNAPSHOT } from '@inkeep/openknowledge-core';
import { describe, expect, test, vi } from 'vitest';
import { LauncherArgumentError, windowsCmdWrap } from './acp/launch.ts';
import {
  type HandoffDispatchDeps,
  type HandoffDispatchRequest,
  type HandoffDispatchResult,
  resolveUrlOpenInvocation,
  runHandoffDispatch,
  type SpawnOutcome,
} from './handoff-dispatch-api.ts';
import { getLogger } from './logger.ts';
import type { SpawnDetachedOptions } from './spawn-detached.ts';

const CONTENT_DIR = '/Users/who/dragons';
const VALID_PATH = '/Users/who/dragons/specs';

const CLAUDE_URL = 'claude://code/new?folder=%2FUsers%2Fwho%2Fdragons';
const CODEX_URL = 'codex://new?path=%2FUsers%2Fwho%2Fdragons';
const CURSOR_URL = 'cursor://anysphere.cursor-deeplink/prompt?text=hi';

function makeDeps(overrides: Partial<HandoffDispatchDeps> = {}): HandoffDispatchDeps {
  return {
    contentDir: CONTENT_DIR,
    platform: 'darwin',
    sleep: async () => undefined,
    spawnDetached: async () => ({ ok: true }) as SpawnOutcome,
    resolveCursorBinary: async () => '/usr/local/bin/cursor',
    ...overrides,
  };
}

function dispatch(
  request: HandoffDispatchRequest,
  overrides: Partial<HandoffDispatchDeps> = {},
): Promise<HandoffDispatchResult> {
  return runHandoffDispatch(request, makeDeps(overrides));
}

describe('resolveUrlOpenInvocation — per-platform protocol-URL opener', () => {
  test('macOS → /usr/bin/open <url>', () => {
    expect(resolveUrlOpenInvocation(CLAUDE_URL, 'darwin')).toEqual({
      exec: '/usr/bin/open',
      args: [CLAUDE_URL],
    });
  });

  test('Windows → rundll32.exe url.dll,FileProtocolHandler <url> (no cmd, no shell parse)', () => {
    expect(resolveUrlOpenInvocation(CLAUDE_URL, 'win32')).toEqual({
      exec: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', CLAUDE_URL],
    });
  });

  test('Linux → xdg-open <url>', () => {
    expect(resolveUrlOpenInvocation(CLAUDE_URL, 'linux')).toEqual({
      exec: 'xdg-open',
      args: [CLAUDE_URL],
    });
  });

  test('unknown platform falls through to xdg-open (matches createOsProbe convention)', () => {
    expect(resolveUrlOpenInvocation(CLAUDE_URL, 'freebsd' as NodeJS.Platform)).toEqual({
      exec: 'xdg-open',
      args: [CLAUDE_URL],
    });
  });

  test('a literal & in the URL stays a single inert argv element on Windows', () => {
    const urlWithAmp = 'claude://code/new?folder=%2Fx&q=hi';
    expect(resolveUrlOpenInvocation(urlWithAmp, 'win32')).toEqual({
      exec: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', urlWithAmp],
    });
  });
});

describe('runHandoffDispatch — app-bundle cross-platform (Windows / Linux)', () => {
  test('Windows claude-code, scheme registered → single rundll32 URL fire; no osascript/open -a', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const isSchemeRegistered = vi.fn(async () => true);
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await dispatch(
      { target: 'claude-code', url: CLAUDE_URL },
      { platform: 'win32', spawnDetached, isSchemeRegistered, sleep },
    );
    expect(result).toEqual({ ok: true });
    expect(isSchemeRegistered).toHaveBeenCalledWith('claude');
    expect(calls).toEqual([
      { exec: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', CLAUDE_URL] },
    ]);
    expect(sleep).not.toHaveBeenCalled();
  });

  test('Windows codex, scheme registered → rundll32 URL fire; quitFirst does NOT spawn osascript off-darwin', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const isSchemeRegistered = vi.fn(async () => true);
    const result = await dispatch(
      { target: 'codex', url: CODEX_URL },
      { platform: 'win32', spawnDetached, isSchemeRegistered },
    );
    expect(result).toEqual({ ok: true });
    expect(isSchemeRegistered).toHaveBeenCalledWith('codex');
    expect(calls).toEqual([
      { exec: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', CODEX_URL] },
    ]);
  });

  test('Linux claude-code, scheme registered → single xdg-open URL fire', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const result = await dispatch(
      { target: 'claude-code', url: CLAUDE_URL },
      { platform: 'linux', spawnDetached, isSchemeRegistered: async () => true },
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([{ exec: 'xdg-open', args: [CLAUDE_URL] }]);
  });

  test('Windows claude-code, scheme NOT registered → not-installed; no spawn', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const result = await dispatch(
      { target: 'claude-code', url: CLAUDE_URL },
      { platform: 'win32', spawnDetached, isSchemeRegistered: async () => false },
    );
    expect(result).toMatchObject({ ok: false, reason: 'not-installed', target: 'claude-code' });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('Linux codex, scheme NOT registered → not-installed; no spawn', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const result = await dispatch(
      { target: 'codex', url: CODEX_URL },
      { platform: 'linux', spawnDetached, isSchemeRegistered: async () => false },
    );
    expect(result).toMatchObject({ ok: false, reason: 'not-installed', target: 'codex' });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('Windows app-bundle URL-spawn failure (spawn-error) → spawn-error', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: false, reason: 'spawn-error' }) as SpawnOutcome);
    const result = await dispatch(
      { target: 'claude-code', url: CLAUDE_URL },
      { platform: 'win32', spawnDetached, isSchemeRegistered: async () => true },
    );
    expect(result).toMatchObject({ ok: false, reason: 'spawn-error', target: 'claude-code' });
  });
});

describe('runHandoffDispatch — cursor cross-platform (cli-binary)', () => {
  test("Windows cursor: the .cmd shim runs on the agent launcher's command line, verbatim → sleep → rundll32 URL fire", async () => {
    const winContentDir = 'C:\\Users\\who\\R&D notes (draft)';
    const winWorkspace = 'C:\\Users\\who\\R&D notes (draft)\\specs';
    const cmdPath =
      'C:\\Users\\who\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd';
    const calls: Array<{
      exec: string;
      args: ReadonlyArray<string>;
      options?: SpawnDetachedOptions;
    }> = [];
    const spawnDetached = vi.fn(
      async (
        exec: string,
        args: ReadonlyArray<string>,
        _timeoutMs: number,
        options?: SpawnDetachedOptions,
      ) => {
        calls.push(
          options === undefined ? { exec, args: [...args] } : { exec, args: [...args], options },
        );
        return { ok: true } as SpawnOutcome;
      },
    );
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await dispatch(
      { target: 'cursor', url: CURSOR_URL, workspacePath: winWorkspace },
      {
        platform: 'win32',
        contentDir: winContentDir,
        spawnDetached,
        sleep,
        resolveCursorBinary: async () => cmdPath,
      },
    );
    expect(result).toEqual({ ok: true });
    expect(calls.length).toBe(2);
    const launcherCommandLine = windowsCmdWrap(cmdPath, [winWorkspace]);
    expect(calls[0]).toEqual({
      exec: launcherCommandLine.cmd,
      args: launcherCommandLine.args,
      options: { windowsVerbatimArguments: true },
    });
    expect(calls[1]).toEqual({
      exec: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', CURSOR_URL],
    });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  test('Windows cursor: a workspace path the launcher script cannot receive as written fails the launch and starts nothing', async ({
    onTestFinished,
  }) => {
    const warn = vi.spyOn(getLogger('handoff-dispatch'), 'warn');
    onTestFinished(() => {
      warn.mockRestore();
    });
    const cmdPath =
      'C:\\Users\\who\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd';
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const result = await dispatch(
      { target: 'cursor', url: CURSOR_URL, workspacePath: 'C:\\Users\\who\\dragons\\two\nlines' },
      {
        platform: 'win32',
        contentDir: 'C:\\Users\\who\\dragons',
        spawnDetached,
        resolveCursorBinary: async () => cmdPath,
      },
    );
    expect(result).toEqual({
      ok: false,
      reason: 'spawn-error',
      target: 'cursor',
      message: 'Opening cursor failed.',
    });
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      { err: expect.any(LauncherArgumentError), target: 'cursor' },
      '[handoff] launch refused',
    );
  });

  test('Linux cursor: cursor <path> → sleep → xdg-open URL fire', async () => {
    const linuxContentDir = '/home/who/dragons';
    const linuxWorkspace = '/home/who/dragons/specs';
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const result = await dispatch(
      { target: 'cursor', url: CURSOR_URL, workspacePath: linuxWorkspace },
      {
        platform: 'linux',
        contentDir: linuxContentDir,
        spawnDetached,
        resolveCursorBinary: async () => '/usr/bin/cursor',
      },
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { exec: '/usr/bin/cursor', args: [linuxWorkspace] },
      { exec: 'xdg-open', args: [CURSOR_URL] },
    ]);
  });
});

describe('runHandoffDispatch — link scheme', () => {
  test.each([
    ['claude:// on the codex target', 'codex', CLAUDE_URL, 'codex:'],
    ['https:// on the claude-code target', 'claude-code', 'https://claude.ai/', 'claude:'],
  ] as const)(
    'refuses %s as an invalid request before any spawn',
    async (_label, target, url, scheme) => {
      const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
      expect(await dispatch({ target, url }, { spawnDetached })).toEqual({
        ok: false,
        reason: 'invalid-request',
        message: `URL scheme must be ${scheme} for target ${target}.`,
      });
      expect(spawnDetached).not.toHaveBeenCalled();
    },
  );
});

describe('runHandoffDispatch — claude-code recipe (app-bundle, quitFirst=false)', () => {
  test('happy path: open -a Claude → sleep → open URL; no osascript quit', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await dispatch(
      { target: 'claude-code', url: CLAUDE_URL },
      { spawnDetached, sleep },
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { exec: '/usr/bin/open', args: ['-a', 'Claude'] },
      { exec: '/usr/bin/open', args: [CLAUDE_URL] },
    ]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  test('activate failure (not-installed) → not-installed; URL spawn skipped', async () => {
    let firstCall = true;
    const spawnDetached = vi.fn(async () => {
      if (firstCall) {
        firstCall = false;
        return { ok: false, reason: 'not-installed' } as SpawnOutcome;
      }
      return { ok: true } as SpawnOutcome;
    });
    const result = await dispatch({ target: 'claude-code', url: CLAUDE_URL }, { spawnDetached });
    expect(result).toMatchObject({ ok: false, reason: 'not-installed', target: 'claude-code' });
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  test('URL spawn failure (timeout) → timeout', async () => {
    let callCount = 0;
    const spawnDetached = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return { ok: true } as SpawnOutcome;
      return { ok: false, reason: 'timeout' } as SpawnOutcome;
    });
    const result = await dispatch({ target: 'claude-code', url: CLAUDE_URL }, { spawnDetached });
    expect(result).toMatchObject({ ok: false, reason: 'timeout', target: 'claude-code' });
    expect(spawnDetached).toHaveBeenCalledTimes(2);
  });

  test('URL spawn failure (spawn-error) → spawn-error', async () => {
    let callCount = 0;
    const spawnDetached = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return { ok: true } as SpawnOutcome;
      return { ok: false, reason: 'spawn-error' } as SpawnOutcome;
    });
    const result = await dispatch({ target: 'claude-code', url: CLAUDE_URL }, { spawnDetached });
    expect(result).toMatchObject({ ok: false, reason: 'spawn-error', target: 'claude-code' });
  });
});

describe('runHandoffDispatch — codex recipe (app-bundle, quitFirst=true)', () => {
  test('happy path: osascript quit → sleep → open -a Codex → sleep → open URL', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await dispatch({ target: 'codex', url: CODEX_URL }, { spawnDetached, sleep });
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        exec: '/usr/bin/osascript',
        args: ['-e', 'tell application "Codex" to quit'],
      },
      { exec: '/usr/bin/open', args: ['-a', 'Codex'] },
      { exec: '/usr/bin/open', args: [CODEX_URL] },
    ]);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  test('quit-step failure is swallowed; recipe still proceeds with activate + URL', async () => {
    let callCount = 0;
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      callCount += 1;
      calls.push({ exec, args: [...args] });
      if (callCount === 1) return { ok: false, reason: 'spawn-error' } as SpawnOutcome;
      return { ok: true } as SpawnOutcome;
    });
    const result = await dispatch({ target: 'codex', url: CODEX_URL }, { spawnDetached });
    expect(result).toEqual({ ok: true });
    expect(calls.map((c) => c.exec)).toEqual([
      '/usr/bin/osascript',
      '/usr/bin/open',
      '/usr/bin/open',
    ]);
  });

  test('activate failure on codex → not-installed with target=codex', async () => {
    let callCount = 0;
    const spawnDetached = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return { ok: true } as SpawnOutcome;
      return { ok: false, reason: 'not-installed' } as SpawnOutcome;
    });
    const result = await dispatch({ target: 'codex', url: CODEX_URL }, { spawnDetached });
    expect(result).toMatchObject({ ok: false, reason: 'not-installed', target: 'codex' });
  });
});

describe('runHandoffDispatch — cursor recipe (cli-binary)', () => {
  test('happy path: cursor <path> → sleep → open URL', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const sleep = vi.fn(async (_ms: number) => undefined);
    const result = await dispatch(
      {
        target: 'cursor',
        url: CURSOR_URL,
        workspacePath: VALID_PATH,
      },
      {
        spawnDetached,
        sleep,
        resolveCursorBinary: async () => '/usr/local/bin/cursor',
      },
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { exec: '/usr/local/bin/cursor', args: [VALID_PATH] },
      { exec: '/usr/bin/open', args: [CURSOR_URL] },
    ]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  test('missing workspacePath → invalid request; no spawn', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const result = await dispatch({ target: 'cursor', url: CURSOR_URL }, { spawnDetached });
    expect(result).toEqual({
      ok: false,
      reason: 'invalid-request',
      message: 'workspacePath is required for cursor handoff.',
    });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('workspacePath outside contentDir → path-escape; no spawn', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const result = await dispatch(
      { target: 'cursor', url: CURSOR_URL, workspacePath: '/etc/passwd' },
      { spawnDetached },
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('cursor binary not found → not-installed; no spawn', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: true }) as SpawnOutcome);
    const result = await dispatch(
      {
        target: 'cursor',
        url: CURSOR_URL,
        workspacePath: VALID_PATH,
      },
      { resolveCursorBinary: async () => null, spawnDetached },
    );
    expect(result).toMatchObject({ ok: false, reason: 'not-installed', target: 'cursor' });
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  test('cursor spawn failure (timeout) → timeout; URL spawn skipped', async () => {
    const spawnDetached = vi.fn(async () => ({ ok: false, reason: 'timeout' }) as SpawnOutcome);
    const result = await dispatch(
      {
        target: 'cursor',
        url: CURSOR_URL,
        workspacePath: VALID_PATH,
      },
      { spawnDetached },
    );
    expect(result).toMatchObject({ ok: false, reason: 'timeout', target: 'cursor' });
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  test('URL spawn failure after cursor → spawn-error', async () => {
    let callCount = 0;
    const spawnDetached = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return { ok: true } as SpawnOutcome;
      return { ok: false, reason: 'spawn-error' } as SpawnOutcome;
    });
    const result = await dispatch(
      {
        target: 'cursor',
        url: CURSOR_URL,
        workspacePath: VALID_PATH,
      },
      { spawnDetached },
    );
    expect(result).toMatchObject({ ok: false, reason: 'spawn-error', target: 'cursor' });
  });
});

describe('runHandoffDispatch — readiness observation', () => {
  test('consults the host snapshot without changing the dispatched steps', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const hostSnapshot = vi.fn(async () => ({
      probes: EMPTY_PROBE_SNAPSHOT,
      detection: EMPTY_DETECTION_SNAPSHOT,
    }));
    const result = await dispatch(
      { target: 'codex', url: CODEX_URL },
      { spawnDetached, hostSnapshot },
    );

    expect(hostSnapshot).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { exec: '/usr/bin/osascript', args: ['-e', 'tell application "Codex" to quit'] },
      { exec: '/usr/bin/open', args: ['-a', 'Codex'] },
      { exec: '/usr/bin/open', args: [CODEX_URL] },
    ]);
  });

  test('dispatches unchanged when the host snapshot throws', async () => {
    const calls: Array<{ exec: string; args: ReadonlyArray<string> }> = [];
    const spawnDetached = vi.fn(async (exec: string, args: ReadonlyArray<string>) => {
      calls.push({ exec, args: [...args] });
      return { ok: true } as SpawnOutcome;
    });
    const result = await dispatch(
      { target: 'cursor', url: CURSOR_URL, workspacePath: VALID_PATH },
      {
        spawnDetached,
        hostSnapshot: async () => {
          throw new Error('probe blew up');
        },
      },
    );

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { exec: '/usr/local/bin/cursor', args: [VALID_PATH] },
      { exec: '/usr/bin/open', args: [CURSOR_URL] },
    ]);
  });

  test('leaves the not-installed outcome intact', async () => {
    const hostSnapshot = vi.fn(async () => ({
      probes: EMPTY_PROBE_SNAPSHOT,
      detection: EMPTY_DETECTION_SNAPSHOT,
    }));
    const result = await dispatch(
      { target: 'claude-code', url: CLAUDE_URL },
      {
        platform: 'win32',
        isSchemeRegistered: async () => false,
        spawnDetached: vi.fn(async () => ({ ok: true }) as SpawnOutcome),
        hostSnapshot,
      },
    );

    expect(result).toMatchObject({ ok: false, reason: 'not-installed' });
  });

  test('never reaches the observation for a link it rejects', async () => {
    const hostSnapshot = vi.fn(async () => ({
      probes: EMPTY_PROBE_SNAPSHOT,
      detection: EMPTY_DETECTION_SNAPSHOT,
    }));
    const result = await dispatch({ target: 'codex', url: CLAUDE_URL }, { hostSnapshot });

    expect(result).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(hostSnapshot).not.toHaveBeenCalled();
  });
});
