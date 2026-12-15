import {
  type DeviceBrainId,
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { documentVersionsOptions } from '@/lib/document-versions-client';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { useBrainReadScope } from './brain-read-scope';
import { endAccountRoots } from './query-roots';

function deviceBrainId(value: string): DeviceBrainId {
  return parseDeviceBrainId(value) ?? expect.unreachable(`${value} is a brain id`);
}

const BRAIN_A = deviceBrainId('11111111-2222-4333-8444-555555555555');
const BRAIN_B = deviceBrainId('66666666-7777-4888-9999-000000000000');
const CLOUD_SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('a server');
const CLOUD_BRAIN =
  parseCloudBrainId('0195ca00-0000-7000-8000-000000000001') ?? expect.unreachable('a brain id');
const LONE_FILE_PATH = '/Users/test/notes.md';

function showLocalBrain(brainId: DeviceBrainId) {
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:52012',
    name: 'Notes',
    folder: '/Users/test/notes',
  });
}

function showCloudBrain() {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'usr_1' },
      workspaceId: 'ws_1',
      brainId: CLOUD_BRAIN,
    },
    name: 'Roadmap',
  });
}

async function showLoneFile() {
  enterLoneFile(
    {
      origin: 'http://127.0.0.1:52012',
      documentName: 'notes',
      fileName: 'notes.md',
      path: LONE_FILE_PATH,
    },
    await loneFileDigest(LONE_FILE_PATH),
  );
}

function shownHistoryKey() {
  const { result } = renderHook(() => useBrainReadScope());
  return documentVersionsOptions(result.current, 'notes.md').queryKey;
}

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

describe('a sign-out', () => {
  test.each([
    { shown: 'a local brain in a window', show: async () => showLocalBrain(BRAIN_A) },
    { shown: "the local web UI's brain", show: async () => setBrowserBrainId(BRAIN_A) },
    { shown: 'a lone file', show: showLoneFile },
  ])('keeps the page history read of $shown', async ({ show }) => {
    await show();
    const client = new QueryClient();
    const key = shownHistoryKey();
    client.setQueryData(key, 'history on this computer');

    endAccountRoots(client);

    expect(client.getQueryData(key)).toBe('history on this computer');
  });

  test('removes the page history read of a Cloud brain', () => {
    showCloudBrain();
    const client = new QueryClient();
    const key = shownHistoryKey();
    client.setQueryData(key, 'history of the Cloud brain');

    endAccountRoots(client);

    expect(client.getQueryData(key)).toBeUndefined();
  });
});

test('a window that switches between two local brains keeps their page history apart, though both are local on the wire', () => {
  showLocalBrain(BRAIN_A);
  const { result } = renderHook(() => useBrainReadScope());
  const keyOfA = documentVersionsOptions(result.current, 'notes.md').queryKey;
  const client = new QueryClient();
  client.setQueryData(keyOfA, 'history of A');

  act(() => {
    switchBrainScope({ brainPath: null });
    showLocalBrain(BRAIN_B);
  });
  const keyOfB = documentVersionsOptions(result.current, 'notes.md').queryKey;

  expect(result.current.brainId).toBe('local');
  expect(client.getQueryData(keyOfA)).toBe('history of A');
  expect(client.getQueryData(keyOfB)).toBeUndefined();
});
