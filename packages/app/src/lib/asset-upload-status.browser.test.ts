import type {
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { withPendingUploadRows } from '@/components/file-tree-pending-uploads';
import {
  useAssetUploadStatus,
  useAssetUploadStatuses,
  waitForCreated,
  waitForLinkTarget,
} from '@/lib/asset-upload-status';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { useLocalRenderFile } from '@/lib/local-render';
import fileDeletedWhileStopped from './asset-status-file-deleted-while-stopped.fixture.json';

let host: DesktopCloudHost;

afterEach(() => {
  cleanup();
  host.uninstall();
  vi.useRealTimers();
});

function created(relPath: string, reservedPath: string, deduped = false) {
  return {
    kind: 'created',
    relPath,
    root: 'folder',
    reservedPath,
    uploadId: 'u1',
    deduped,
  } as const;
}

const WAITING = { kind: 'waiting-for-connection' } as const;

function waitingForConnection(relPath: string) {
  return { kind: 'status', relPath, root: 'folder', status: WAITING } as const;
}

describe('the window’s file upload states', () => {
  test('start from the seed main answers and follow the pushed events', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([waitingForConnection('docs/a.png')]);
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));

    await vi.waitFor(() => expect(result.current).toEqual(waitingForConnection('docs/a.png')));
    act(() => host.emit(created('docs/a.png', 'docs/a-1.png')));
    expect(result.current).toEqual(created('docs/a.png', 'docs/a-1.png'));
    act(() => host.emit({ kind: 'settled', relPath: 'docs/a.png', finalPath: 'docs/a-1.png' }));
    expect(result.current).toBeUndefined();
  });

  test('keep an event that arrived before the seed answered over the older seed', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([waitingForConnection('docs/a.png')]);
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));

    act(() => host.emit({ kind: 'removed', relPath: 'docs/a.png' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.statusListenerCount()).toBe(1);
    expect(result.current).toBeUndefined();
  });

  test('a cloud dedupe is announced to a waiter but not kept as pending', async () => {
    host = installDesktopCloudHost({ bound: true });
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));
    const waiting = waitForCreated('docs/a.png', 10_000);

    act(() => host.emit(created('docs/a.png', 'docs/a.png', true)));

    expect(await waiting).toEqual({ path: 'docs/a.png', deduped: true });
    expect(result.current).toBeUndefined();
  });

  test('reset forgets every state and ends every waiter', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([waitingForConnection('docs/a.png')]);
    const { result } = renderHook(() => useAssetUploadStatus('docs/a.png'));
    await vi.waitFor(() => expect(result.current).toBeDefined());
    const waiting = waitForCreated('docs/b.png', Number.POSITIVE_INFINITY);

    act(() => host.uninstall());

    expect(await waiting).toBeNull();
    expect(result.current).toBeUndefined();
  });
});

describe('a pending file deleted while the daemon was stopped', () => {
  const relayed = fileDeletedWhileStopped as {
    readonly seedBeforeRestart: readonly CloudAssetStatusEntry[];
    readonly pushedAfterRestart: readonly CloudAssetStatusEvent[];
  };
  const SIDEBAR = {
    showHiddenFiles: false,
  };

  test('leaves no pending row once main relays what the restarted daemon reports', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed(relayed.seedBeforeRestart);
    const { result } = renderHook(() => useAssetUploadStatuses());
    await vi.waitFor(() =>
      expect([
        ...withPendingUploadRows([], result.current, new Set(), SIDEBAR).pendingPaths,
      ]).toEqual(['gone.png']),
    );

    act(() => {
      for (const event of relayed.pushedAfterRestart) host.emit(event);
    });

    expect([...result.current.keys()]).toEqual([]);
    expect([...withPendingUploadRows([], result.current, new Set(), SIDEBAR).pendingPaths]).toEqual(
      [],
    );
  });
});

describe('waiting for a file’s reserved path', () => {
  test('answers at once when the created event is already known', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.seed([created('docs/a.png', 'docs/pasted.png')]);
    renderHook(() => useAssetUploadStatus('docs/a.png'));
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(await waitForCreated('docs/a.png', 0)).toEqual({
      path: 'docs/pasted.png',
      deduped: false,
    });
  });

  test('answers the reserved path when created arrives within the budget', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForCreated('docs/a.png', 1_500);

    await vi.advanceTimersByTimeAsync(1_499);
    host.emit(created('docs/a.png', 'docs/a-1.png'));

    expect(await waiting).toEqual({ path: 'docs/a-1.png', deduped: false });
  });

  test('answers nothing once the budget runs out', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForCreated('docs/a.png', 1_500);

    await vi.advanceTimersByTimeAsync(1_500);
    host.emit(created('docs/a.png', 'docs/a-1.png'));

    expect(await waiting).toBeNull();
  });

  test('answers the final path when the file settles without a created event seen', async () => {
    host = installDesktopCloudHost({ bound: true });
    const waiting = waitForCreated('docs/a.png', Number.POSITIVE_INFINITY);

    host.emit({ kind: 'settled', relPath: 'docs/a.png', finalPath: 'docs/a-2.png' });

    expect(await waiting).toEqual({ path: 'docs/a-2.png', deduped: false });
  });

  test('answers nothing when the file is removed or the waiter gives up', async () => {
    host = installDesktopCloudHost({ bound: true });
    const removed = waitForCreated('docs/a.png', Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const abandoned = waitForCreated('docs/b.png', Number.POSITIVE_INFINITY, controller.signal);

    host.emit({ kind: 'removed', relPath: 'docs/a.png' });
    controller.abort();
    host.emit(created('docs/b.png', 'docs/b-1.png'));

    expect(await removed).toBeNull();
    expect(await abandoned).toBeNull();
  });

  test('ignores events for other files', async () => {
    host = installDesktopCloudHost({ bound: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForCreated('docs/a.png', 1_500);

    host.emit(created('docs/other.png', 'docs/other-1.png'));
    await vi.advanceTimersByTimeAsync(1_500);

    expect(await waiting).toBeNull();
  });
});

describe('waiting for the path a new link should name', () => {
  test('answers the final path when the file settles during the wait', async () => {
    host = installDesktopCloudHost({ bound: false });
    const waiting = waitForLinkTarget('docs/a.png', Number.POSITIVE_INFINITY);

    host.emit({ kind: 'settled', relPath: 'docs/a.png', finalPath: 'docs/a-2.png' });

    expect(await waiting).toEqual({ path: 'docs/a-2.png', deduped: false });
  });

  test('answers nothing when the file is removed or the window resets', async () => {
    host = installDesktopCloudHost({ bound: false });
    const removed = waitForLinkTarget('docs/a.png', Number.POSITIVE_INFINITY);
    const reset = waitForLinkTarget('docs/b.png', Number.POSITIVE_INFINITY);

    host.emit({ kind: 'removed', relPath: 'docs/a.png' });
    expect(await removed).toBeNull();
    act(() => host.uninstall());

    expect(await reset).toBeNull();
  });

  test('keeps waiting when another file waits for the connection', async () => {
    host = installDesktopCloudHost({ bound: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = waitForLinkTarget('docs/a.png', 1_500);

    host.emit({ kind: 'status', relPath: 'docs/other.png', root: 'staging', status: WAITING });
    await vi.advanceTimersByTimeAsync(1_499);
    host.emit({ ...created('docs/a.png', 'docs/a-1.png'), root: 'staging' });

    expect(await waiting).toEqual({ path: 'docs/a-1.png', deduped: false });
  });
});

describe('the files this window renders from disk', () => {
  test('are never asked for in a window with no local render support', async () => {
    host = installDesktopCloudHost({ bound: false });
    const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
      .cloud;
    delete cloud.localRender;
    const { result } = renderHook(() => useLocalRenderFile('docs/a.png'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toBeUndefined();
    expect(host.statusListenerCount()).toBe(0);
  });
});
