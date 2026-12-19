import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { outOfStorageCopy } from '@/editor/image-upload/upload-refusal-copy';
import { resetArrivingAssetLinks, useDroppedUploadRows } from '@/lib/arriving-asset-links';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalOverStorageLimit } from '@/lib/brain-role-principal.test-helper';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { startCloudSidebarUpload } from './file-tree-cloud-upload';

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';

function breadcrumbs(info: ReturnType<typeof vi.spyOn>, event: string): Record<string, unknown>[] {
  return info.mock.calls
    .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
    .filter((line): line is Record<string, unknown> => line?.event === event);
}

beforeEach(() => {
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note`);
  installTestCloudUploadQueue();
});

afterEach(() => {
  __resetCloudUploadQueueForTests();
  resetArrivingAssetLinks();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

test('a file dropped on a Cloud folder logs the attempt and where the upload queue stored it', async () => {
  const info = vi.spyOn(console, 'info');
  vi.stubGlobal('fetch', lifecycleCloud().fetch);

  const handedOver = await startCloudSidebarUpload(
    new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
    'docs',
    getBrainScopeSignal(),
  );

  expect(await handedOver.settled).toEqual({ kind: 'uploaded' });
  const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
  expect(attempt).toEqual(
    expect.objectContaining({ entry: 'file-tree', targetFolder: 'docs', assetName: 'gate.png' }),
  );
  expect(breadcrumbs(info, 'ok-upload-stored')).toEqual([
    expect.objectContaining({
      uploadId: attempt?.uploadId,
      route: 'cloud',
      assetPath: 'docs/gate.png',
      deduped: false,
    }),
  ]);
});

test('a file the Cloud refuses logs a failure that joins its attempt', async () => {
  const info = vi.spyOn(console, 'info');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    lifecycleCloud({
      refuseCreate: () =>
        Response.json(
          {
            defined: true,
            message: 'Too large',
            data: { type: 'urn:openknowledge:error:file-too-large', limitBytes: 1024 },
          },
          { status: 400 },
        ),
    }).fetch,
  );

  const handedOver = await startCloudSidebarUpload(
    new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
    'docs',
    getBrainScopeSignal(),
  );

  expect(await handedOver.settled).toMatchObject({ kind: 'failed' });
  const [attempt] = breadcrumbs(info, 'ok-upload-attempt');
  expect(breadcrumbs(info, 'ok-upload-failed')).toEqual([
    expect.objectContaining({ uploadId: attempt?.uploadId, route: 'cloud', reason: 'refused' }),
  ]);
  expect(breadcrumbs(info, 'ok-upload-stored')).toEqual([]);
});

test('a file dropped while the workspace is out of storage for assets is refused without asking the Cloud', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const cloud = vi.fn(lifecycleCloud().fetch);
  vi.stubGlobal('fetch', cloud);
  setBrowserBrainId('12345678-1234-4234-8234-123456789012');
  bindBrowserBrainPrincipal(brainPrincipalOverStorageLimit('editor', 'assetStorage'));

  const handedOver = await startCloudSidebarUpload(
    new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
    'docs',
    getBrainScopeSignal(),
  );

  expect(await handedOver.settled).toEqual({
    kind: 'failed',
    copy: outOfStorageCopy('assetStorage'),
  });
  const asked = cloud.mock.calls.map(([input]) =>
    input instanceof Request ? input.url : String(input),
  );
  expect(asked.filter((url) => url.includes('/uploads'))).toEqual([]);
});

test('a file dropped on a Cloud folder keeps its sidebar row from the drop until a listing after its upload retires it', async () => {
  vi.stubGlobal('fetch', lifecycleCloud().fetch);
  const rows = renderHook(() => useDroppedUploadRows());

  let handedOver!: ReturnType<typeof startCloudSidebarUpload>;
  act(() => {
    handedOver = startCloudSidebarUpload(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      'docs',
      getBrainScopeSignal(),
    );
  });

  expect(rows.result.current).toEqual(new Set(['docs/gate.png']));
  expect(await (await handedOver).settled).toEqual({ kind: 'uploaded' });
  await act(async () => {});
  expect(rows.result.current).toEqual(new Set(['docs/gate.png']));

  act(() => cloudUploadQueue().listingApplied(Number.MAX_SAFE_INTEGER));

  expect(rows.result.current).toEqual(new Set());
});

test('a dropped file whose bytes the folder already holds leaves no arriving row behind', async () => {
  vi.stubGlobal('fetch', lifecycleCloud({ holdsSameBytesAtName: true }).fetch);
  const rows = renderHook(() => useDroppedUploadRows());

  let handedOver!: ReturnType<typeof startCloudSidebarUpload>;
  act(() => {
    handedOver = startCloudSidebarUpload(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      'docs',
      getBrainScopeSignal(),
    );
  });
  expect(rows.result.current).toEqual(new Set(['docs/gate.png']));

  expect(await (await handedOver).settled).toEqual({ kind: 'exists', path: 'docs/gate.png' });
  await act(async () => {});
  expect(rows.result.current).toEqual(new Set());
});

test('a dropped file the Cloud refuses leaves no row behind', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    lifecycleCloud({
      refuseCreate: () =>
        Response.json(
          {
            defined: true,
            message: 'Too large',
            data: { type: 'urn:openknowledge:error:file-too-large', limitBytes: 1024 },
          },
          { status: 400 },
        ),
    }).fetch,
  );
  const rows = renderHook(() => useDroppedUploadRows());

  const handedOver = await startCloudSidebarUpload(
    new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
    'docs',
    getBrainScopeSignal(),
  );
  expect(await handedOver.settled).toMatchObject({ kind: 'failed' });
  await act(async () => {});

  expect(rows.result.current).toEqual(new Set());
});
