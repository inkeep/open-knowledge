import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { noteAppliedReport } from '@/lib/applied-window-report';
import { useAssetUploadStatus, useAssetUploadStatusesKnown } from '@/lib/asset-upload-status';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
  LOCAL_RENDER_PREFIX,
} from '@/lib/desktop-cloud-host.test-helper';
import { useLocalRenderFile } from '@/lib/local-render';

const OTHER_BRAIN_ID =
  parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d2') ??
  expect.unreachable('the brain id parses');
const SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');

let host: DesktopCloudHost | null = null;

afterEach(() => {
  host?.uninstall();
  host = null;
});

function moveToAnotherCloudBrain(): void {
  const brain = {
    host: 'cloud',
    account: { server: SERVER, accountId: 'usr_ada' },
    workspaceId: 'workspace',
    brainId: OTHER_BRAIN_ID,
  } as const;
  switchBrainScope({ brainPath: null });
  enterBrain({ brain, name: 'Other Cloud brain' });
  noteAppliedReport({ kind: 'brain', brain, name: 'Other Cloud brain' });
}

test('a window that moved to another Cloud brain starts from that brain’s upload states', async () => {
  const desktop = installDesktopCloudHost({ bound: true });
  host = desktop;
  desktop.seed([
    { kind: 'status', relPath: 'docs/a.png', status: { kind: 'waiting-for-connection' } },
  ]);
  const first = renderHook(() => useAssetUploadStatus('docs/a.png'));
  await expect.poll(() => first.result.current).toBeDefined();
  first.unmount();
  moveToAnotherCloudBrain();
  desktop.seed([]);

  const second = renderHook(() => ({
    status: useAssetUploadStatus('docs/a.png'),
    known: useAssetUploadStatusesKnown(),
  }));

  expect(second.result.current.status).toBeUndefined();
  await expect.poll(() => second.result.current.known).toBe(true);
  expect(second.result.current.status).toBeUndefined();
  expect(desktop.statusListenerCount()).toBe(1);
});

describe('the files this window renders from disk', () => {
  test('start empty for a window that moved to another Cloud brain until main answers for it', async () => {
    const desktop = installDesktopCloudHost({ bound: false });
    host = desktop;
    const staged = {
      path: 'docs/a.png',
      root: 'staging',
      url: `${LOCAL_RENDER_PREFIX}staging/docs/a.png`,
    } as const;
    desktop.renderLocally({ prefix: LOCAL_RENDER_PREFIX, files: [staged] });
    const first = renderHook(() => useLocalRenderFile('docs/a.png'));
    await expect.poll(() => first.result.current).toBeDefined();
    first.unmount();
    desktop.renderLocally(() => new Promise(() => undefined));
    const asked = desktop.localRenderAsks();
    moveToAnotherCloudBrain();

    const second = renderHook(() => useLocalRenderFile('docs/a.png'));

    expect(second.result.current).toBeUndefined();
    await expect.poll(() => desktop.localRenderAsks()).toBe(asked + 1);
  });
});
