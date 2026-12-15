import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { openTextInNewTab, resolveViewerOpenFile, type TextTabDeps } from './viewer-open-file';

vi.mock('@/lib/asset-text-client', () => ({ loadAssetText: vi.fn() }));

const g = globalThis as { window?: unknown };

afterEach(() => {
  delete g.window;
  switchBrainScope({ brainPath: null });
});

function resolve(assetPath: string, extension: string, httpStatus: number | undefined = 413) {
  return resolveViewerOpenFile({
    assetPath,
    fileName: assetPath.slice(assetPath.lastIndexOf('/') + 1),
    extension,
    httpStatus,
  });
}

function fakeTab() {
  return { opener: {} as unknown, location: { href: 'about:blank' }, close: vi.fn() };
}

function textTabDeps(
  tab: ReturnType<typeof fakeTab> | null,
  loadText: TextTabDeps['loadText'],
): TextTabDeps & {
  blobs: Blob[];
  revoked: string[];
  pendingRevokes: (() => void)[];
  failures: string[];
} {
  const blobs: Blob[] = [];
  const revoked: string[] = [];
  const pendingRevokes: (() => void)[] = [];
  const failures: string[] = [];
  return {
    blobs,
    revoked,
    pendingRevokes,
    failures,
    notifyFailure: (message) => failures.push(renderedMessageText(message)),
    openTab: () => tab as unknown as Window | null,
    loadText,
    createObjectUrl: (blob) => {
      blobs.push(blob);
      return 'blob:https://app.example/1';
    },
    revokeObjectUrl: (url) => revoked.push(url),
    scheduleRevoke: (revoke) => pendingRevokes.push(revoke),
  };
}

describe('resolveViewerOpenFile', () => {
  test('an asset opens through the asset route with no text-tab override', () => {
    g.window = { location: { pathname: '/projects/p1' } };
    const target = resolve('api/rate-limits.png', 'PNG');
    expect(target).toMatchObject({
      brainRelPath: 'api/rate-limits.png',
      ext: 'png',
      url: '/v1/brains/p1/assets/download?path=api%2Frate-limits.png',
    });
    expect(target?.openUrl).toBeUndefined();
  });

  test('a non-asset text file carries a text-tab override, so a browser never opens the asset route', () => {
    const target = resolve('logs/huge.log', 'log');
    expect(target?.brainRelPath).toBe('logs/huge.log');
    expect(target?.openUrl).toBeTypeOf('function');
  });

  test('a too-large text file offers no open where nothing can open it in another app', () => {
    g.window = { location: { pathname: '/' } };
    expect(
      resolveViewerOpenFile({
        assetPath: 'logs/huge.log',
        fileName: 'huge.log',
        extension: 'log',
        httpStatus: 400,
        refusal: 'too_large',
      }),
    ).toBeUndefined();
  });

  test('a too-large text file keeps the open where the desktop app opens files in other apps', () => {
    g.window = { location: { pathname: '/' }, okDesktop: {} };
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4310',
      name: 'Field notes',
      folder: '/Users/a/notes',
    });
    const target = resolveViewerOpenFile({
      assetPath: 'logs/huge.log',
      fileName: 'huge.log',
      extension: 'log',
      httpStatus: 400,
      refusal: 'too_large',
    });
    expect(target?.brainRelPath).toBe('logs/huge.log');
  });

  test('a missing file offers no open', () => {
    expect(resolve('logs/gone.log', 'log', 404)).toBeUndefined();
    expect(
      resolveViewerOpenFile({
        assetPath: undefined,
        fileName: 'x.log',
        extension: 'log',
        httpStatus: 413,
      }),
    ).toBeUndefined();
  });
});

describe('openTextInNewTab', () => {
  test('opens the text as a plain-text object URL and revokes it afterwards', async () => {
    const tab = fakeTab();
    const loadText = vi.fn<TextTabDeps['loadText']>(async () => ({ ok: true, text: 'line 1' }));
    const deps = textTabDeps(tab, loadText);

    await openTextInNewTab('logs/a.log', deps);

    expect(loadText).toHaveBeenCalledWith('logs/a.log', expect.any(AbortSignal));
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe('blob:https://app.example/1');
    expect(deps.blobs).toHaveLength(1);
    expect(deps.blobs[0]?.type).toBe('text/plain;charset=utf-8');
    expect(await deps.blobs[0]?.text()).toBe('line 1');
    expect(tab.close).not.toHaveBeenCalled();
    expect(deps.failures).toEqual([]);
    expect(deps.revoked).toEqual([]);
    for (const revoke of deps.pendingRevokes) revoke();
    expect(deps.revoked).toEqual(['blob:https://app.example/1']);
  });

  test.each([
    {
      label: 'too large',
      result: { ok: false as const, status: 400, refusal: 'too_large' as const },
      reason: 'huge.log is too large to open as text in a new tab.',
    },
    {
      label: 'not text',
      result: { ok: false as const, refusal: 'not_text' as const },
      reason:
        "huge.log holds binary data or text in an encoding other than UTF-8, so it can't open as text in a new tab.",
    },
    {
      label: 'outside what the server has open',
      result: { ok: false as const, status: 403, refusal: 'out_of_scope' as const },
      reason:
        "This file is outside what's open here. To view it, open the brain or folder that holds it.",
    },
    {
      label: 'refused for another reason',
      result: { ok: false as const, status: 503 },
      reason: "Couldn't open huge.log. Try again in a moment.",
    },
  ])('closes the tab and says why when the text read is $label', async ({ result, reason }) => {
    const tab = fakeTab();
    const deps = textTabDeps(tab, async () => result);
    await openTextInNewTab('logs/huge.log', deps);
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(tab.location.href).toBe('about:blank');
    expect(deps.pendingRevokes).toEqual([]);
    expect(deps.failures).toEqual([reason]);
  });

  test('closes the tab and says why when the text read fails', async () => {
    const tab = fakeTab();
    const deps = textTabDeps(tab, async () => {
      throw new TypeError('network down');
    });
    await openTextInNewTab('logs/a.log', deps);
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(deps.failures).toEqual([
      "Couldn't open a.log. Check your connection to OpenKnowledge and try again.",
    ]);
  });

  test('reads nothing and says why when the browser blocks the tab', async () => {
    const loadText = vi.fn<TextTabDeps['loadText']>();
    const deps = textTabDeps(null, loadText);
    await openTextInNewTab('logs/a.log', deps);
    expect(loadText).not.toHaveBeenCalled();
    expect(deps.failures).toEqual([
      'Your browser blocked the new tab for a.log. Allow pop-ups for this site, then try again.',
    ]);
  });
});
