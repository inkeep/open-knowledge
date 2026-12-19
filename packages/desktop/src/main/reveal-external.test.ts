import { describe, expect, test, vi } from 'vitest';
import { handleRevealExternal, type RevealExternalDeps } from './reveal-external.ts';

function makeDeps(
  platform: NodeJS.Platform = 'darwin',
  cwd = platform === 'win32' ? 'C:\\work' : '/work',
) {
  return {
    platform,
    cwd,
    probe: vi.fn<RevealExternalDeps['probe']>(() => 'exists'),
    confirmReveal: vi.fn<RevealExternalDeps['confirmReveal']>(async () => true),
    showItemInFolder: vi.fn<RevealExternalDeps['showItemInFolder']>(),
  };
}

describe('handleRevealExternal', () => {
  test('rejects a non-absolute or malformed path before touching disk', async () => {
    const deps = makeDeps();
    expect(await handleRevealExternal('relative/x.md', deps)).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(await handleRevealExternal('', deps)).toEqual({ ok: false, reason: 'invalid-path' });
    expect(await handleRevealExternal('/a\0b', deps)).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(await handleRevealExternal('/a\nb', deps)).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(await handleRevealExternal('/a\tb', deps)).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(await handleRevealExternal(42, deps)).toEqual({ ok: false, reason: 'invalid-path' });
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.confirmReveal).not.toHaveBeenCalled();
    expect(deps.showItemInFolder).not.toHaveBeenCalled();
  });

  const localPaths: { platform: NodeJS.Platform; path: string }[] = [
    { platform: 'win32', path: 'C:\\Users\\me\\notes.txt' },
    { platform: 'win32', path: '/Users/sam/Downloads/draft.pdf' },
    { platform: 'win32', path: '\\Users\\sam\\draft.pdf' },
    { platform: 'win32', path: '//?/C:/notes.txt' },
    { platform: 'darwin', path: '/Users/me/notes.txt' },
    { platform: 'linux', path: '//host/share/file.txt' },
  ];

  test.each(localPaths)(
    '$platform reports not-found for a missing $path without asking',
    async ({ platform, path }) => {
      const deps = makeDeps(platform);
      deps.probe.mockReturnValue('missing');

      expect(await handleRevealExternal(path, deps)).toEqual({ ok: false, reason: 'not-found' });
      expect(deps.probe).toHaveBeenCalledExactlyOnceWith(path);
      expect(deps.confirmReveal).not.toHaveBeenCalled();
      expect(deps.showItemInFolder).not.toHaveBeenCalled();
    },
  );

  test('maps an unreadable probe to error', async () => {
    const deps = makeDeps();
    deps.probe.mockReturnValue('unreadable');
    expect(await handleRevealExternal('/root/secret', deps)).toEqual({
      ok: false,
      reason: 'error',
    });
  });

  test.each(localPaths)(
    '$platform checks $path before asking to reveal it',
    async ({ platform, path }) => {
      const deps = makeDeps(platform);

      expect(await handleRevealExternal(path, deps)).toEqual({ ok: true, outcome: 'revealed' });
      expect(deps.probe).toHaveBeenCalledBefore(deps.confirmReveal);
      expect(deps.confirmReveal).toHaveBeenCalledBefore(deps.showItemInFolder);
      expect(deps.showItemInFolder).toHaveBeenCalledExactlyOnceWith(path);
    },
  );

  test('does not reveal when the user dismisses the dialog', async () => {
    const deps = makeDeps();
    deps.confirmReveal.mockResolvedValue(false);
    expect(await handleRevealExternal('/tmp/out/report.pdf', deps)).toEqual({
      ok: true,
      outcome: 'dismissed',
    });
    expect(deps.showItemInFolder).not.toHaveBeenCalled();
  });

  const networkPaths = [
    { path: '//host/share/file.txt', shown: '\\\\host\\share\\file.txt' },
    { path: '/\\host\\share\\file.txt', shown: '\\\\host\\share\\file.txt' },
    { path: '\\\\host\\share\\file.txt', shown: '\\\\host\\share\\file.txt' },
    {
      path: '\\\\?\\UNC\\host\\share\\file.txt',
      shown: '\\\\?\\UNC\\host\\share\\file.txt',
    },
    { path: '//?/UNC/host/share/file.txt', shown: '\\\\?\\UNC\\host\\share\\file.txt' },
  ];

  test.each(networkPaths)(
    'cancelling $path on Windows skips the lookup and reveal',
    async ({ path, shown }) => {
      const deps = makeDeps('win32');
      deps.confirmReveal.mockResolvedValue(false);

      expect(await handleRevealExternal(path, deps)).toEqual({ ok: true, outcome: 'dismissed' });
      expect(deps.confirmReveal).toHaveBeenCalledExactlyOnceWith(shown);
      expect(deps.probe).not.toHaveBeenCalled();
      expect(deps.showItemInFolder).not.toHaveBeenCalled();
    },
  );

  test.each(networkPaths)(
    'Windows waits for approval before looking up $path',
    async ({ path, shown }) => {
      const deps = makeDeps('win32');
      const decision = Promise.withResolvers<boolean>();
      deps.confirmReveal.mockReturnValue(decision.promise);

      const result = handleRevealExternal(path, deps);
      expect(deps.confirmReveal).toHaveBeenCalledWith(shown);
      expect(deps.probe).not.toHaveBeenCalled();
      decision.resolve(true);

      expect(await result).toEqual({ ok: true, outcome: 'revealed' });
      expect(deps.confirmReveal).toHaveBeenCalledExactlyOnceWith(shown);
      expect(deps.probe).toHaveBeenCalledExactlyOnceWith(path);
      expect(deps.showItemInFolder).toHaveBeenCalledExactlyOnceWith(path);
      expect(deps.confirmReveal).toHaveBeenCalledBefore(deps.probe);
      expect(deps.probe).toHaveBeenCalledBefore(deps.showItemInFolder);
    },
  );

  test('Windows asks before looking up a rooted path when the current folder is on a share', async () => {
    const path = '/Users/sam/Downloads/draft.pdf';
    const deps = makeDeps('win32', '\\\\srv\\share\\dir');
    deps.confirmReveal.mockResolvedValue(false);

    expect(await handleRevealExternal(path, deps)).toEqual({ ok: true, outcome: 'dismissed' });
    expect(deps.confirmReveal).toHaveBeenCalledExactlyOnceWith(
      '\\\\srv\\share\\Users\\sam\\Downloads\\draft.pdf',
    );
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.showItemInFolder).not.toHaveBeenCalled();
  });

  test.each(networkPaths)(
    'Windows reports a missing $path after approval',
    async ({ path, shown }) => {
      const deps = makeDeps('win32');
      deps.probe.mockReturnValue('missing');

      expect(await handleRevealExternal(path, deps)).toEqual({ ok: false, reason: 'not-found' });
      expect(deps.confirmReveal).toHaveBeenCalledExactlyOnceWith(shown);
      expect(deps.confirmReveal).toHaveBeenCalledBefore(deps.probe);
      expect(deps.showItemInFolder).not.toHaveBeenCalled();
    },
  );
});
