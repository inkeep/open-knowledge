import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  detectProtocol,
  extractTrashDetail,
  isPathWithinBrain,
  moveItemToTrash,
  recordHandoff,
  STATS_FILE_NAME,
  showItemInFolder,
  trashBoundFolder,
  trashBrainFolder,
  validateSpawnPath,
} from '../../src/main/ipc-handlers.ts';
import type { HandoffStatsLine } from '../../src/shared/ipc-channels.ts';

describe('detectProtocol', () => {
  test('returns installed:true with displayName on macOS happy path', async () => {
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: async (url) => {
          expect(url).toBe('claude://');
          return { name: 'Claude', path: '/Applications/Claude.app' };
        },
      },
      'claude',
    );
    expect(result).toEqual({ installed: true, displayName: 'Claude' });
  });

  test('returns installed:true on Windows happy path', async () => {
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => ({
          name: 'Codex',
          path: 'C:\\Program Files\\Codex\\codex.exe',
        }),
      },
      'codex',
    );
    expect(result).toEqual({ installed: true, displayName: 'Codex' });
  });

  test('Windows fallback: Electron rejects (MSIX app), registry probe returns true → installed:true', async () => {
    let probedScheme: string | null = null;
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => {
          throw new Error('Unable to retrieve installation path to app');
        },
        runWindowsProbe: async (s) => {
          probedScheme = s;
          return true;
        },
      },
      'claude',
    );
    expect(probedScheme).toBe('claude');
    expect(result).toEqual({ installed: true });
  });

  test('Windows fallback: Electron returns empty info, registry probe returns true → installed:true', async () => {
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => ({ name: '', path: '' }),
        runWindowsProbe: async () => true,
      },
      'codex',
    );
    expect(result).toEqual({ installed: true });
  });

  test('Windows fallback: Electron rejects AND registry probe false → installed:false', async () => {
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => {
          throw new Error('no handler');
        },
        runWindowsProbe: async () => false,
      },
      'cursor',
    );
    expect(result).toEqual({ installed: false });
  });

  test('Windows fallback: registry probe throwing is the same outcome as false', async () => {
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => {
          throw new Error('no handler');
        },
        runWindowsProbe: async () => {
          throw new Error('reg.exe timeout');
        },
      },
      'claude',
    );
    expect(result).toEqual({ installed: false });
  });

  test('Windows fallback: unknown scheme never consults the registry probe', async () => {
    let called = false;
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => {
          throw new Error('no handler');
        },
        runWindowsProbe: async () => {
          called = true;
          return true;
        },
      },
      'someotherscheme',
    );
    expect(called).toBe(false);
    expect(result).toEqual({ installed: false });
  });

  test('returns installed:false when Electron rejects AND macOS osascript fallback returns false', async () => {
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: async () => {
          throw new Error('no handler');
        },
        runMacOsProbe: async () => false,
      },
      'codex',
    );
    expect(result).toEqual({ installed: false });
  });

  test('macOS fallback: LS returns empty info, osascript returns true → installed:true (cursor case)', async () => {
    let probedScheme: string | null = null;
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: async () => ({ name: '', path: '' }),
        runMacOsProbe: async (s) => {
          probedScheme = s;
          return true;
        },
      },
      'cursor',
    );
    expect(probedScheme).toBe('cursor');
    expect(result).toEqual({ installed: true });
  });

  test('macOS fallback: LS rejects, osascript returns true → installed:true', async () => {
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: async () => {
          throw new Error('no handler');
        },
        runMacOsProbe: async () => true,
      },
      'cursor',
    );
    expect(result).toEqual({ installed: true });
  });

  test('macOS fallback: LS empty, osascript also fails → installed:false', async () => {
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: async () => ({ name: '', path: '' }),
        runMacOsProbe: async () => {
          throw new Error('osascript timeout');
        },
      },
      'cursor',
    );
    expect(result).toEqual({ installed: false });
  });

  test('macOS shares pending detections through fallback and refreshes after settlement', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const registration = Promise.withResolvers<{ name: string; path: string } | null>();
    const fallback = Promise.withResolvers<boolean>();
    const fallbackStarted = Promise.withResolvers<void>();
    let codexInfo = registration.promise;
    const lookupUrls: string[] = [];
    const fallbackSchemes: string[] = [];
    const deps = {
      platform: 'darwin' as const,
      getApplicationInfoForProtocol: (url: string) => {
        lookupUrls.push(url);
        return url === 'codex://'
          ? codexInfo
          : Promise.resolve({ name: 'Cursor', path: '/Applications/Cursor.app' });
      },
      runMacOsProbe: (scheme: string) => {
        fallbackSchemes.push(scheme);
        fallbackStarted.resolve();
        return fallback.promise;
      },
    };
    onTestFinished(() => {
      registration.resolve(null);
      fallback.resolve(false);
    });

    const first = detectProtocol({ ...deps }, 'codex');
    const duringLookup = detectProtocol({ ...deps }, 'codex');
    const otherScheme = detectProtocol({ ...deps }, 'cursor');
    registration.resolve(null);
    const enteredFallback = await Promise.race([
      fallbackStarted.promise.then(() => true),
      first.then(() => false),
    ]);
    const duringFallback = detectProtocol({ ...deps }, 'codex');
    fallback.resolve(true);
    const results = await Promise.all([first, duringLookup, duringFallback, otherScheme]);

    codexInfo = Promise.resolve({ name: 'Codex', path: '/Applications/Codex.app' });
    const refreshed = await detectProtocol({ ...deps }, 'codex');

    expect(enteredFallback).toBe(true);
    expect(results).toEqual([
      { installed: true },
      { installed: true },
      { installed: true },
      { installed: true, displayName: 'Cursor' },
    ]);
    expect(refreshed).toEqual({ installed: true, displayName: 'Codex' });
    expect(lookupUrls.toSorted()).toEqual(['codex://', 'codex://', 'cursor://']);
    expect(fallbackSchemes).toEqual(['codex']);
  });

  test('macOS fallback: skipped for schemes not in INSTALLED_AGENTS_SCHEMES', async () => {
    let probeCalled = false;
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: async () => ({ name: '', path: '' }),
        runMacOsProbe: async () => {
          probeCalled = true;
          return true;
        },
      },
      'foo',
    );
    expect(probeCalled).toBe(false);
    expect(result).toEqual({ installed: false });
  });

  test('returns installed:false on Windows when handler returns empty (no osascript fallback on win32)', async () => {
    let probeCalled = false;
    const result = await detectProtocol(
      {
        platform: 'win32',
        getApplicationInfoForProtocol: async () => ({ name: '', path: '' }),
        runWindowsProbe: async () => false,
        runMacOsProbe: async () => {
          probeCalled = true;
          return true;
        },
      },
      'codex',
    );
    expect(probeCalled).toBe(false);
    expect(result).toEqual({ installed: false });
  });

  test('returns installed:false on timeout (with osascript fallback also returning false)', async () => {
    const result = await detectProtocol(
      {
        platform: 'darwin',
        getApplicationInfoForProtocol: () => new Promise(() => {}),
        runMacOsProbe: async () => false,
        timeoutMs: 20,
      },
      'claude',
    );
    expect(result).toEqual({ installed: false });
  });

  for (const { name, platform, expected, cancelled } of [
    {
      name: 'uses the known-agent fallback and cancels the lookup when macOS lookup setup spends part of the deadline',
      platform: 'darwin',
      expected: { installed: true },
      cancelled: true,
    },
    {
      name: 'keeps the registered Windows handler when lookup setup spends part of the deadline',
      platform: 'win32',
      expected: { installed: true, displayName: 'Example Editor' },
      cancelled: false,
    },
  ] as const) {
    test(name, async ({ onTestFinished }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const timeoutMs = 2000;
      let answeredUrl: string | undefined;
      let lookupSignal: AbortSignal | undefined;
      const result = detectProtocol(
        {
          platform,
          timeoutMs,
          getApplicationInfoForProtocol: (url, signal) => {
            lookupSignal = signal;
            vi.advanceTimersByTime(timeoutMs - 1);
            return new Promise((resolve) => {
              setTimeout(() => {
                answeredUrl = url;
                resolve({ name: 'Example Editor', path: '/Applications/Example Editor.app' });
              }, 2);
            });
          },
          runMacOsProbe: async (scheme) => scheme === 'codex',
          runWindowsProbe: async (scheme) => scheme === 'codex',
        },
        'codex',
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(answeredUrl).toBeUndefined();
      expect(lookupSignal?.aborted).toBe(cancelled);
      await vi.runAllTimersAsync();
      expect(answeredUrl).toBe('codex://');
      expect(await result).toEqual(expected);
    });
  }

  test('Linux path calls xdg-mime runner and returns installed:true on non-empty stdout', async () => {
    let calledScheme: string | null = null;
    const result = await detectProtocol(
      {
        platform: 'linux',
        getApplicationInfoForProtocol: async () => {
          throw new Error('should not be called on linux');
        },
        runXdgMime: async (scheme) => {
          calledScheme = scheme;
          return { stdout: 'anthropic-claude.desktop\n', code: 0 };
        },
      },
      'claude',
    );
    expect(calledScheme).toBe('claude');
    expect(result).toEqual({ installed: true });
  });

  test('Linux path returns installed:false on empty xdg-mime stdout', async () => {
    const result = await detectProtocol(
      {
        platform: 'linux',
        getApplicationInfoForProtocol: async () => {
          throw new Error('unused');
        },
        runXdgMime: async () => ({ stdout: '', code: 0 }),
      },
      'cursor',
    );
    expect(result).toEqual({ installed: false });
  });

  test('Linux path returns installed:false when xdg-mime runner throws', async () => {
    const result = await detectProtocol(
      {
        platform: 'linux',
        getApplicationInfoForProtocol: async () => {
          throw new Error('unused');
        },
        runXdgMime: async () => {
          throw new Error('xdg-mime not installed');
        },
      },
      'cursor',
    );
    expect(result).toEqual({ installed: false });
  });

  test('rejects malformed scheme strings (shell-injection guard)', async () => {
    let called = 0;
    const deps = {
      platform: 'linux' as const,
      getApplicationInfoForProtocol: async () => {
        called++;
        return { name: '', path: '' };
      },
      runXdgMime: async () => {
        called++;
        return { stdout: '', code: 0 };
      },
    };
    for (const bad of ['', '$(touch pwned)', 'claude;rm', 'hello world', '../etc/passwd']) {
      const result = await detectProtocol(deps, bad);
      expect(result).toEqual({ installed: false });
    }
    expect(called).toBe(0);
  });
});

describe('validateSpawnPath', () => {
  test('accepts absolute POSIX paths', () => {
    expect(validateSpawnPath('/Users/x/project', 'darwin')).toBe(true);
    expect(validateSpawnPath('/home/x/project', 'linux')).toBe(true);
  });

  test('accepts absolute Windows paths', () => {
    expect(validateSpawnPath('C:\\Users\\x\\project', 'win32')).toBe(true);
    expect(validateSpawnPath('C:/Users/x/project', 'win32')).toBe(true);
    expect(validateSpawnPath('\\\\server\\share\\project', 'win32')).toBe(true);
  });

  test('rejects empty string', () => {
    expect(validateSpawnPath('', 'darwin')).toBe(false);
  });

  test('rejects null-byte paths', () => {
    expect(validateSpawnPath('/etc/passwd\0.md', 'linux')).toBe(false);
  });

  test('rejects relative paths', () => {
    expect(validateSpawnPath('./project', 'darwin')).toBe(false);
    expect(validateSpawnPath('project', 'linux')).toBe(false);
    expect(validateSpawnPath('project\\sub', 'win32')).toBe(false);
  });

  test('rejects POSIX-absolute on Windows (not drive-letter)', () => {
    expect(validateSpawnPath('/Users/x', 'win32')).toBe(false);
  });
});

describe('isPathWithinBrain — Review M5 confined-path check', () => {
  test('accepts identical paths (projectPath == userPath)', () => {
    expect(isPathWithinBrain('/Users/x/project', '/Users/x/project', 'darwin')).toBe(true);
  });

  test('accepts sub-paths strictly under projectPath', () => {
    expect(isPathWithinBrain('/Users/x/project/specs/foo', '/Users/x/project', 'darwin')).toBe(
      true,
    );
  });

  test('rejects sibling paths (sharing common parent but not under brain)', () => {
    expect(isPathWithinBrain('/Users/x/project-other', '/Users/x/project', 'darwin')).toBe(false);
  });

  test('rejects parent-traversal escape (..)', () => {
    expect(isPathWithinBrain('/Users/x/other', '/Users/x/project', 'darwin')).toBe(false);
    expect(isPathWithinBrain('/etc/passwd', '/Users/x/project', 'linux')).toBe(false);
  });

  test('rejects when userPath is the home dir (a compromised renderer could name .ssh)', () => {
    expect(isPathWithinBrain('/Users/x/.ssh', '/Users/x/project', 'darwin')).toBe(false);
  });

  test('rejects when either path is invalid (relative / empty / null-byte)', () => {
    expect(isPathWithinBrain('relative', '/Users/x/project', 'darwin')).toBe(false);
    expect(isPathWithinBrain('/Users/x/project/sub', '', 'darwin')).toBe(false);
    expect(isPathWithinBrain('/Users/x\0', '/Users/x/project', 'darwin')).toBe(false);
  });

  test('Windows: rejects cross-drive paths', () => {
    expect(isPathWithinBrain('D:\\other', 'C:\\Users\\x\\project', 'win32')).toBe(false);
  });

  test('Windows: accepts same-drive subpaths', () => {
    expect(
      isPathWithinBrain('C:\\Users\\x\\project\\specs', 'C:\\Users\\x\\project', 'win32'),
    ).toBe(true);
  });

  test('Windows: matches drive root case-insensitively', () => {
    expect(isPathWithinBrain('c:\\Users\\x\\project\\sub', 'C:\\Users\\x\\project', 'win32')).toBe(
      true,
    );
  });

  test('Windows: rejects UNC userPath when projectPath is on a local drive', () => {
    expect(isPathWithinBrain('\\\\evil\\share\\secret.txt', 'C:\\projects\\foo', 'win32')).toBe(
      false,
    );
  });

  test('Windows: rejects local-drive userPath when projectPath is a UNC share', () => {
    expect(isPathWithinBrain('C:\\projects\\foo', '\\\\trusted\\share\\proj', 'win32')).toBe(false);
  });

  test('Windows: rejects cross-server UNC paths', () => {
    expect(
      isPathWithinBrain('\\\\evil\\share\\secret.txt', '\\\\trusted\\share\\proj', 'win32'),
    ).toBe(false);
  });

  test('Windows: rejects same-server-different-share UNC paths', () => {
    expect(isPathWithinBrain('\\\\srv\\evil\\foo', '\\\\srv\\proj\\base', 'win32')).toBe(false);
  });

  test('Windows: accepts subpath within the same UNC share', () => {
    expect(
      isPathWithinBrain('\\\\srv\\proj\\base\\specs\\foo.md', '\\\\srv\\proj\\base', 'win32'),
    ).toBe(true);
  });

  test('Windows: rejects device / extended-length namespace prefixes (cross-root)', () => {
    expect(isPathWithinBrain('\\\\?\\C:\\Windows\\System32', 'C:\\projects\\foo', 'win32')).toBe(
      false,
    );
    expect(isPathWithinBrain('\\\\.\\C:\\Windows\\System32', 'C:\\projects\\foo', 'win32')).toBe(
      false,
    );
  });

  describe('lexical-only symlink contract', () => {
    let root: string;

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'ok-pathcheck-symlink-'));
      mkdirSync(join(root, 'proj'), { recursive: true });
      mkdirSync(join(root, 'outside'), { recursive: true });
      writeFileSync(join(root, 'outside', 'secret.md'), 'OUT-OF-PROJECT TARGET');
      symlinkSync(join(root, 'outside', 'secret.md'), join(root, 'proj', 'link.md'));
    });

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    test('allows symlinked path inside brain (lexical-only contract)', () => {
      const lexicalIn = join(root, 'proj', 'link.md');
      expect(isPathWithinBrain(lexicalIn, join(root, 'proj'), process.platform)).toBe(true);
    });
  });
});

describe('recordHandoff', () => {
  const makeStubs = () => {
    const calls: { appendFile: Array<{ path: string; content: string }>; mkdir: string[] } = {
      appendFile: [],
      mkdir: [],
    };
    const warnings: string[] = [];
    return {
      calls,
      warnings,
      deps: {
        homedir: () => '/Users/test',
        appendFile: async (path: string, content: string) => {
          calls.appendFile.push({ path, content });
        },
        mkdir: async (path: string) => {
          calls.mkdir.push(path);
        },
        warn: (m: string) => {
          warnings.push(m);
        },
      },
    };
  };

  const sampleLine: HandoffStatsLine = {
    target: 'claude-code',
    host: 'electron',
    outcome: 'ok',
    ts: '2026-04-22T01:55:00.000Z',
  };

  test('appends one JSONL line per call (3 calls → 3 lines)', async () => {
    const { calls, deps } = makeStubs();
    await recordHandoff(deps, { ...sampleLine, ts: '2026-04-22T00:00:01.000Z' });
    await recordHandoff(deps, { ...sampleLine, ts: '2026-04-22T00:00:02.000Z' });
    await recordHandoff(deps, { ...sampleLine, ts: '2026-04-22T00:00:03.000Z' });
    expect(calls.appendFile).toHaveLength(3);
    for (const call of calls.appendFile) {
      expect(call.content.endsWith('\n')).toBe(true);
      expect(call.content.split('\n').filter(Boolean)).toHaveLength(1);
    }
    const timestamps = calls.appendFile.map((c) => JSON.parse(c.content).ts as string);
    expect(timestamps).toEqual([
      '2026-04-22T00:00:01.000Z',
      '2026-04-22T00:00:02.000Z',
      '2026-04-22T00:00:03.000Z',
    ]);
  });

  test('writes to ~/.openknowledge/stats.jsonl with mkdir(parent) called first', async () => {
    const { calls, deps } = makeStubs();
    await recordHandoff(deps, sampleLine);
    expect(calls.mkdir).toEqual([join('/Users/test', '.openknowledge')]);
    expect(calls.appendFile).toHaveLength(1);
    expect(calls.appendFile[0]?.path).toBe(join('/Users/test', '.openknowledge', 'stats.jsonl'));
    expect(STATS_FILE_NAME).toBe('stats.jsonl');
  });

  test('serializes the full schema verbatim including optional reason on errors', async () => {
    const { calls, deps } = makeStubs();
    const errorLine: HandoffStatsLine = {
      target: 'cursor',
      host: 'electron',
      outcome: 'error',
      ts: '2026-04-22T01:55:00.000Z',
      reason: 'not-installed',
    };
    await recordHandoff(deps, errorLine);
    expect(calls.appendFile).toHaveLength(1);
    expect(JSON.parse(calls.appendFile[0]?.content ?? '')).toEqual(errorLine);
  });

  test('HOME unwritable (appendFile throws EACCES) → warn, no throw', async () => {
    const { warnings, deps } = makeStubs();
    const failingDeps = {
      ...deps,
      appendFile: async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
    };
    await expect(recordHandoff(failingDeps, sampleLine)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('EACCES');
    expect(warnings[0]).toContain('telemetry skipped');
  });

  test('mkdir throws (e.g., ENOSPC) → warn, no throw, no append attempted', async () => {
    const { calls, warnings, deps } = makeStubs();
    let appendCalled = 0;
    const failingDeps = {
      ...deps,
      mkdir: async () => {
        throw new Error('ENOSPC: no space left on device');
      },
      appendFile: async (path: string, content: string) => {
        appendCalled++;
        calls.appendFile.push({ path, content });
      },
    };
    await expect(recordHandoff(failingDeps, sampleLine)).resolves.toBeUndefined();
    expect(appendCalled).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ENOSPC');
  });

  test('mkdir is optional — skipped when dep absent', async () => {
    const calls: Array<{ path: string; content: string }> = [];
    await recordHandoff(
      {
        homedir: () => '/Users/test',
        appendFile: async (path, content) => {
          calls.push({ path, content });
        },
      },
      sampleLine,
    );
    expect(calls).toHaveLength(1);
  });

  test('non-Error thrown values are coerced via String() in the warn message', async () => {
    const { warnings, deps } = makeStubs();
    const failingDeps = {
      ...deps,
      appendFile: async () => {
        throw 'plain-string-failure';
      },
    };
    await expect(recordHandoff(failingDeps, sampleLine)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('plain-string-failure');
  });
});

describe('showItemInFolder', () => {
  test('reveals path within brain (POSIX)', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'darwin',
        projectPath: '/Users/me/proj',
        showItemInFolder: (p) => calls.push(p),
      },
      '/Users/me/proj/specs/foo.md',
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual(['/Users/me/proj/specs/foo.md']);
  });

  test('reveals brain root itself', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'darwin',
        projectPath: '/Users/me/proj',
        showItemInFolder: (p) => calls.push(p),
      },
      '/Users/me/proj',
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual(['/Users/me/proj']);
  });

  test('refuses path outside brain (parent escape) with reason "out-of-project"', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'darwin',
        projectPath: '/Users/me/proj',
        showItemInFolder: (p) => calls.push(p),
      },
      '/Users/me/other/secrets.txt',
    );
    expect(result).toEqual({ ok: false, reason: 'out-of-project' });
    expect(calls).toEqual([]);
  });

  test('refuses non-absolute path with reason "invalid-format"', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'darwin',
        projectPath: '/Users/me/proj',
        showItemInFolder: (p) => calls.push(p),
      },
      'relative/foo.md',
    );
    expect(result).toEqual({ ok: false, reason: 'invalid-format' });
    expect(calls).toEqual([]);
  });

  test('refuses path with null byte (reason "invalid-format")', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'darwin',
        projectPath: '/Users/me/proj',
        showItemInFolder: (p) => calls.push(p),
      },
      '/Users/me/proj/foo\0.md',
    );
    expect(result).toEqual({ ok: false, reason: 'invalid-format' });
    expect(calls).toEqual([]);
  });

  test('refuses every path when no admission rule is bound (Navigator window) with reason "no-project-bound"', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'darwin',
        projectPath: undefined,
        showItemInFolder: (p) => calls.push(p),
      },
      '/Users/me/proj/foo.md',
    );
    expect(result).toEqual({ ok: false, reason: 'no-project-bound' });
    expect(calls).toEqual([]);
  });

  test('Windows: reveals path within brain', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'win32',
        projectPath: 'C:\\Users\\me\\proj',
        showItemInFolder: (p) => calls.push(p),
      },
      'C:\\Users\\me\\proj\\specs\\foo.md',
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toEqual(['C:\\Users\\me\\proj\\specs\\foo.md']);
  });

  test('Windows: refuses cross-drive escape with reason "out-of-project"', () => {
    const calls: string[] = [];
    const result = showItemInFolder(
      {
        platform: 'win32',
        projectPath: 'C:\\Users\\me\\proj',
        showItemInFolder: (p) => calls.push(p),
      },
      'D:\\elsewhere\\foo.md',
    );
    expect(result).toEqual({ ok: false, reason: 'out-of-project' });
    expect(calls).toEqual([]);
  });
});

function makeErrnoError(code: string, message: string): Error {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeNsError(localized: string, message = 'underlying message'): Error {
  const err = new Error(message);
  (err as Error & { localizedDescription?: string }).localizedDescription = localized;
  return err;
}

describe('extractTrashDetail', () => {
  test('prefers Error.localizedDescription when present (macOS NSError bridge)', () => {
    expect(extractTrashDetail(makeNsError('OneDrive denied the operation', 'EPERM: ...'))).toBe(
      'OneDrive denied the operation',
    );
  });

  test('falls back to Error.message when no localizedDescription', () => {
    expect(extractTrashDetail(new Error('plain message'))).toBe('plain message');
  });

  test('returns undefined for Error with empty message and no localizedDescription', () => {
    expect(extractTrashDetail(new Error(''))).toBeUndefined();
  });

  test('returns undefined for null / undefined inputs', () => {
    expect(extractTrashDetail(null)).toBeUndefined();
    expect(extractTrashDetail(undefined)).toBeUndefined();
  });

  test('stringifies non-Error values', () => {
    expect(extractTrashDetail('string thrown')).toBe('string thrown');
    expect(extractTrashDetail({ foo: 'bar' })).toBe('[object Object]');
  });

  test('treats empty-string localizedDescription as absent (falls back to message)', () => {
    const err = new Error('fallback message');
    (err as Error & { localizedDescription?: string }).localizedDescription = '';
    expect(extractTrashDetail(err)).toBe('fallback message');
  });
});

function admitWithin(brain: string | undefined) {
  return brain === undefined
    ? undefined
    : (resolved: string) => isPathWithinBrain(resolved, brain, 'darwin');
}

describe('moveItemToTrash', () => {
  test('success: realpath canonicalizes, containment passes, shell.trashItem resolves', async () => {
    const trashCalls: string[] = [];
    const realpathCalls: string[] = [];
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => {
          realpathCalls.push(p);
          return p;
        },
        trashItem: async (p) => {
          trashCalls.push(p);
        },
      },
      '/Users/me/proj/notes/foo.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({ ok: true });
    expect(realpathCalls).toEqual(['/Users/me/proj/notes/foo.md']);
    expect(trashCalls).toEqual(['/Users/me/proj/notes/foo.md']);
  });

  test('success: realpath dereferences a symlink that resolves back inside brain', async () => {
    const trashCalls: string[] = [];
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => {
          if (p === '/Users/me/proj/link.md') return '/Users/me/proj/real.md';
          return p;
        },
        trashItem: async (p) => {
          trashCalls.push(p);
        },
      },
      '/Users/me/proj/link.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({ ok: true });
    expect(trashCalls).toEqual(['/Users/me/proj/real.md']);
  });

  test('path-escape: realpath dereferences a symlink that escapes brain root', async () => {
    let trashCalled = false;
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (_p) => '/etc/passwd',
        trashItem: async () => {
          trashCalled = true;
        },
      },
      '/Users/me/proj/notes/passwd-link',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(trashCalled).toBe(false);
  });

  test('path-escape: refuses non-absolute input (validateSpawnPath fails)', async () => {
    let trashCalled = false;
    let realpathCalled = false;
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: () => {
          realpathCalled = true;
          return '/should/not/be/called';
        },
        trashItem: async () => {
          trashCalled = true;
        },
      },
      'relative/foo.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'path-escape',
      detail: 'invalid path format',
    });
    expect(realpathCalled).toBe(false);
    expect(trashCalled).toBe(false);
  });

  test('path-escape: refuses null-byte input', async () => {
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          throw new Error('should not be called');
        },
      },
      '/Users/me/proj/foo\0.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'path-escape',
      detail: 'invalid path format',
    });
  });

  test('path-escape: refuses every path when no admission rule is bound (Navigator window)', async () => {
    let trashCalled = false;
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          trashCalled = true;
        },
      },
      '/Users/me/proj/foo.md',
      admitWithin(undefined),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'path-escape',
      detail: 'no project bound',
    });
    expect(trashCalled).toBe(false);
  });

  test('path-escape: lexical-only containment refuses parent-escape input even before realpath', async () => {
    let trashCalled = false;
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          trashCalled = true;
        },
      },
      '/Users/me/other/secrets.txt',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(trashCalled).toBe(false);
  });

  test('not-found: realpath throws ENOENT (file removed between probe and click)', async () => {
    let trashCalled = false;
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: () => {
          throw makeErrnoError(
            'ENOENT',
            "ENOENT: no such file or directory, lstat '/Users/me/proj/gone.md'",
          );
        },
        trashItem: async () => {
          trashCalled = true;
        },
      },
      '/Users/me/proj/gone.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      reason: 'not-found',
    });
    expect((result as { detail?: string }).detail).toContain('ENOENT');
    expect(trashCalled).toBe(false);
  });

  test('not-found: surfaces from shell.trashItem ENOENT (race window after realpath success)', async () => {
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          throw makeErrnoError('ENOENT', 'ENOENT during trash');
        },
      },
      '/Users/me/proj/disappeared.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toMatchObject({
      ok: false,
      reason: 'not-found',
    });
    expect((result as { detail?: string }).detail).toBe('ENOENT during trash');
  });

  test('permission-denied: shell.trashItem throws EPERM (locked file)', async () => {
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          throw makeErrnoError('EPERM', 'EPERM: operation not permitted');
        },
      },
      '/Users/me/proj/locked.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'permission-denied',
      detail: 'EPERM: operation not permitted',
    });
  });

  test('permission-denied: shell.trashItem throws EACCES (read-only filesystem)', async () => {
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          throw makeErrnoError('EACCES', 'EACCES: permission denied');
        },
      },
      '/Users/me/proj/ro.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'permission-denied',
      detail: 'EACCES: permission denied',
    });
  });

  test('system-error: shell.trashItem throws a non-ENOENT/EPERM/EACCES error (catch-all)', async () => {
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: async () => {
          throw makeNsError(
            'The operation couldn’t be completed. (NSFileManager NSFeatureUnsupportedError 256.)',
            'trash backend error',
          );
        },
      },
      '/Users/me/proj/file-on-tmpfs.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'system-error',
      detail: 'The operation couldn’t be completed. (NSFileManager NSFeatureUnsupportedError 256.)',
    });
  });

  test('system-error: surfaces from non-Error thrown values via String() coercion', async () => {
    const result = await moveItemToTrash(
      {
        platform: 'darwin',
        realpath: (p) => p,
        trashItem: () => Promise.reject('unexpected string throw'),
      },
      '/Users/me/proj/foo.md',
      admitWithin('/Users/me/proj'),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'system-error',
      detail: 'unexpected string throw',
    });
  });
});

describe.each([
  ['a linked folder', trashBoundFolder],
  ["a brain's folder", trashBrainFolder],
])('moving %s to the Trash', (subject, trashFolder) => {
  const folderRulesPlatform: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'darwin';
  let root: string;
  let home: string;

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-trash-bound-folder-')));
    home = join(root, 'people', 'someone');
    for (const dir of [
      join(home, 'notes'),
      join(root, 'drive'),
      join(root, 'mounts', 'USB'),
      join(root, 'Applications', 'Notes.app', 'Contents'),
    ])
      mkdirSync(dir, { recursive: true });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const removeLinkedFolder = async (folder: string) => {
    const trashed: string[] = [];
    const result = await trashFolder(
      {
        platform: folderRulesPlatform,
        realpath: (path) => realpathSync(path),
        trashItem: async (path) => {
          trashed.push(path);
        },
        location: {
          homeDir: home,
          isFilesystemRoot: (dir) => dir === join(root, 'drive'),
          isVolumeRoot: (dir) => dir === join(root, 'mounts', 'USB'),
        },
      },
      folder,
      () => true,
    );
    return { result, trashed };
  };

  const neverTrashed = async (_label: string, folderOf: () => string) => {
    const { result, trashed } = await removeLinkedFolder(folderOf());

    expect(result).toEqual({ ok: false, reason: 'permission-denied', detail: expect.any(String) });
    expect(trashed).toEqual([]);
  };

  test.each([
    ['the home folder', () => home],
    ['the top of a drive', () => join(root, 'drive')],
    ['a system folder', () => join(root, 'people')],
    ['the top of a mounted volume', () => join(root, 'mounts', 'USB')],
  ])(`${subject} at %s is never moved to the Trash`, neverTrashed);

  test.skipIf(process.platform === 'win32').each([
    ['an app', () => join(root, 'Applications', 'Notes.app')],
    ['a folder inside an app', () => join(root, 'Applications', 'Notes.app', 'Contents')],
  ])(`${subject} at %s is never moved to the Trash`, neverTrashed);

  test(`${subject} at an ordinary place still goes to the Trash`, async () => {
    const { result, trashed } = await removeLinkedFolder(join(home, 'notes'));

    expect(result).toEqual({ ok: true });
    expect(trashed).toEqual([join(home, 'notes')]);
  });

  test(`${subject} that disappears before its place is checked is not moved to the Trash`, async () => {
    const vanishing = join(root, 'vanishing');
    mkdirSync(vanishing);
    const trashed: string[] = [];

    const result = await trashFolder(
      {
        platform: folderRulesPlatform,
        realpath: (path) => realpathSync(path),
        trashItem: async (path) => {
          trashed.push(path);
        },
        location: { homeDir: home },
      },
      vanishing,
      () => {
        rmSync(vanishing, { recursive: true, force: true });
        return true;
      },
    );

    expect(result).toEqual({ ok: false, reason: 'not-found', detail: expect.any(String) });
    expect(trashed).toEqual([]);
  });
});
