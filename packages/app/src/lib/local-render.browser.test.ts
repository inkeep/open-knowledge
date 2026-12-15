import type { CloudLocalRenderFile } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { writeThroughDaemon } from '@/lib/daemon-upload-path';
import { refreshLocalRender, useLocalRenderFile } from '@/lib/local-render';
import {
  type CloudMediaWindow,
  SHOWN_BRAIN_VIEW,
  SHOWN_CLOUD_BRAIN,
  showCloudBrainInDesktopWindow,
} from './cloud-media-window.test-helper';

const PREFIX = 'ok-local-asset://0123456789abcdef0123456789abcdef/';

const OTHER_BRAIN_VIEW: WindowView = {
  kind: 'brain',
  brain: {
    ...SHOWN_CLOUD_BRAIN,
    brainId:
      parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3302') ??
      expect.unreachable('the brain id parses'),
  },
  name: 'Other notes',
};

async function asksOnceSettled(window: CloudMediaWindow): Promise<number> {
  let before: number;
  do {
    before = window.local.asks();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  } while (window.local.asks() !== before);
  return before;
}

function staged(path: string): CloudLocalRenderFile {
  return { path, root: 'staging', url: `${PREFIX}staging/${path}` };
}

describe("a desktop window's files rendered from disk", () => {
  test('a main window asks main for them only once main has applied a report that shows the brain the window shows', async () => {
    const window = showCloudBrainInDesktopWindow({ reportApplied: false });
    window.local.renderLocally({ prefix: PREFIX, files: [staged('docs/a.png')] });
    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));

    expect(window.local.asks()).toBe(0);
    act(() => window.applyReport(OTHER_BRAIN_VIEW));
    expect(window.local.asks()).toBe(0);
    expect(result.current).toBeUndefined();

    act(() => window.applyReport(SHOWN_BRAIN_VIEW));

    await vi.waitFor(() => expect(result.current).toEqual(staged('docs/a.png')));
    expect(window.local.asks()).toBeGreaterThan(0);
  });

  test('a window that asked before main could answer gets them once main says it can', async () => {
    const window = showCloudBrainInDesktopWindow();
    let mainKnowsTheAccount = false;
    window.local.renderLocally(async () =>
      mainKnowsTheAccount ? { prefix: PREFIX, files: [staged('docs/a.png')] } : null,
    );
    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));
    await vi.waitFor(() => expect(window.local.asks()).toBeGreaterThan(0));
    const settledAsks = await asksOnceSettled(window);
    expect(result.current).toBeUndefined();
    expect(window.local.asks()).toBe(settledAsks);

    mainKnowsTheAccount = true;
    act(() => window.local.mainCanAnswerAgain());

    await vi.waitFor(() => expect(result.current).toEqual(staged('docs/a.png')));
  });

  test('a note window asks main for them at once, with no report of its own', async () => {
    const window = showCloudBrainInDesktopWindow({ windowKind: 'note' });
    window.local.renderLocally({ prefix: PREFIX, files: [staged('docs/a.png')] });

    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));

    await vi.waitFor(() => expect(result.current).toEqual(staged('docs/a.png')));
  });

  test.each<[string, WindowView]>([
    ['another brain', OTHER_BRAIN_VIEW],
    ['this computer', { kind: 'home', place: { host: 'device' } }],
  ])('are dropped once main applies a report that shows %s', async (_place, view) => {
    const window = showCloudBrainInDesktopWindow();
    window.local.renderLocally({ prefix: PREFIX, files: [staged('docs/a.png')] });
    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));
    await vi.waitFor(() => expect(result.current).toEqual(staged('docs/a.png')));

    act(() => window.applyReport(view));

    expect(result.current).toBeUndefined();
  });

  test('are the ones main answers, asked again whenever a file’s upload state moves', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.local.renderLocally({ prefix: PREFIX, files: [staged('docs/a.png')] });
    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));

    await vi.waitFor(() => expect(result.current).toEqual(staged('docs/a.png')));
    window.local.renderLocally({ prefix: PREFIX, files: [] });
    act(() =>
      window.local.emit({ kind: 'settled', relPath: 'docs/a.png', finalPath: 'docs/a.png' }),
    );

    await vi.waitFor(() => expect(result.current).toBeUndefined());
  });

  test('render nothing from disk once main cannot answer', async () => {
    const window = showCloudBrainInDesktopWindow();
    window.local.renderLocally({ prefix: PREFIX, files: [staged('docs/a.png')] });
    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));
    await vi.waitFor(() => expect(result.current).toBeDefined());
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    window.local.renderLocally(() => Promise.reject(new Error('main went away')));

    act(() => refreshLocalRender());

    await vi.waitFor(() => expect(result.current).toBeUndefined());
    consoleError.mockRestore();
  });

  test('ask main once more after a burst of changes instead of once per change', async () => {
    const window = showCloudBrainInDesktopWindow();
    const answers: Array<(answer: null) => void> = [];
    window.local.renderLocally(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    renderHook(() => useLocalRenderFile('docs/a.png'));
    await vi.waitFor(() => expect(window.local.asks()).toBe(1));

    act(() => {
      refreshLocalRender();
      refreshLocalRender();
      refreshLocalRender();
    });
    expect(window.local.asks()).toBe(1);
    await act(async () => {
      answers[0]?.(null);
    });

    await vi.waitFor(() => expect(window.local.asks()).toBe(2));
  });

  test('pick up a file the Desktop write call just staged without waiting for its upload state', async () => {
    const window = showCloudBrainInDesktopWindow();
    const { result } = renderHook(() => useLocalRenderFile('docs/b.png'));
    await vi.waitFor(() => expect(window.local.asks()).toBe(2));
    await act(async () => {
      await new Promise((settled) => setTimeout(settled, 0));
    });
    expect(window.local.asks()).toBe(2);
    window.local.renderLocally({ prefix: PREFIX, files: [staged('docs/b.png')] });

    await act(async () => {
      await writeThroughDaemon(new File([new Uint8Array([1])], 'b.png', { type: 'image/png' }), {
        parentDocName: 'docs/note',
        linksPage: true,
        folder: 'docs',
      });
    });

    await vi.waitFor(() => expect(result.current).toEqual(staged('docs/b.png')));
    expect(window.local.writes.map((write) => write.file.name)).toEqual(['b.png']);
  });
});
