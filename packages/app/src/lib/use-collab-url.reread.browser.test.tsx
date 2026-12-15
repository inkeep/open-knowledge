import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { resetAppUpdateRequiredForTests } from './app-update-required';
import { setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope, useShownBrain } from './brain-scope';
import {
  BRAIN_ID,
  type CloudReadFault,
  cloudBrain,
  collabUrlOf,
  OTHER_BRAIN_ID,
  openCloudBrainWindow,
} from './cloud-brain-window.test-helper';
import { setBrainRuntime } from './runtime-profile';
import { type CollabUrlError, useCollabUrl } from './use-collab-url';

const RETRY_WITHIN_MS = 10_000;

type ErrorCode = Extract<CollabUrlError, { kind: 'error' }>['code'];

interface CommittedPoll {
  readonly brainId: string | null;
  readonly collabUrl: string | null;
  readonly lastError: CollabUrlError | null;
  readonly terminal: boolean;
}

function renderCommittedPolls() {
  const committed: CommittedPoll[] = [];
  const hook = renderHook(() => {
    const shown = useShownBrain();
    const state = useCollabUrl();
    useLayoutEffect(() => {
      committed.push({
        brainId: shown?.kind === 'cloud' ? shown.brain.brainId : null,
        collabUrl: state.collabUrl,
        lastError: state.lastError,
        terminal: state.terminal,
      });
    });
    return state;
  });
  return { ...hook, committed };
}

function answeredWith(
  polls: readonly CommittedPoll[],
  brainId: string,
  code: ErrorCode,
): CommittedPoll[] {
  return polls.filter(
    (poll) =>
      poll.brainId === brainId && poll.lastError?.kind === 'error' && poll.lastError.code === code,
  );
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/public-api');
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setBrainRuntime(false);
  resetAppUpdateRequiredForTests();
  localStorage.clear();
});

describe('desktop Cloud brain window that comes back online while connected', () => {
  test.for([
    { fault: 'server-503', code: 503, cause: 'the server read is answered 503' },
    {
      fault: 'principal-unreachable',
      code: 'network',
      cause: 'the principal read fails on the network',
    },
  ] satisfies Array<{ fault: CloudReadFault; code: ErrorCode; cause: string }>)(
    'keeps its live collab URL through a reread where $cause, until the next read',
    async ({ fault, code }) => {
      const cloud = openCloudBrainWindow();
      enterBrain({ brain: cloudBrain(BRAIN_ID), name: 'Cloud brain' });
      const { result, committed } = renderCommittedPolls();
      await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(BRAIN_ID)));
      const readsBefore = cloud.serverReadsOf(BRAIN_ID).length;
      const committedBefore = committed.length;

      cloud.fail(fault);
      act(() => window.dispatchEvent(new Event('online')));
      await expect
        .poll(() => answeredWith(committed.slice(committedBefore), BRAIN_ID, code).length, {
          timeout: RETRY_WITHIN_MS,
        })
        .toBeGreaterThanOrEqual(2);

      expect(cloud.serverReadsOf(BRAIN_ID).slice(readsBefore, readsBefore + 2)).toEqual([
        { brainId: BRAIN_ID, fault },
        { brainId: BRAIN_ID, fault },
      ]);
      expect(committed.slice(committedBefore).map((poll) => poll.collabUrl)).not.toContain(null);
      expect(result.current.collabUrl).toBe(collabUrlOf(BRAIN_ID));
    },
  );

  test('gives up its live collab URL with a 401 error, not terminal, when a reread is answered 401', async () => {
    const cloud = openCloudBrainWindow();
    enterBrain({ brain: cloudBrain(BRAIN_ID), name: 'Cloud brain' });
    const { result, committed } = renderCommittedPolls();
    await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(BRAIN_ID)));
    const readsBefore = cloud.serverReadsOf(BRAIN_ID).length;
    const committedBefore = committed.length;

    cloud.fail('server-401');
    act(() => window.dispatchEvent(new Event('online')));
    await expect
      .poll(() => answeredWith(committed.slice(committedBefore), BRAIN_ID, 401)[0], {
        timeout: RETRY_WITHIN_MS,
      })
      .toEqual({
        brainId: BRAIN_ID,
        collabUrl: null,
        lastError: { kind: 'error', code: 401 },
        terminal: false,
      });

    expect(cloud.serverReadsOf(BRAIN_ID)[readsBefore]).toEqual({
      brainId: BRAIN_ID,
      fault: 'server-401',
    });
  });

  test('a reconnect after a 401 reread starts its next poll without the given-up collab URL', async () => {
    const cloud = openCloudBrainWindow();
    enterBrain({ brain: cloudBrain(BRAIN_ID), name: 'Cloud brain' });
    const { result, committed } = renderCommittedPolls();
    await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(BRAIN_ID)));
    const committedBefore = committed.length;

    cloud.fail('server-401');
    act(() => window.dispatchEvent(new Event('online')));
    await expect
      .poll(() => answeredWith(committed.slice(committedBefore), BRAIN_ID, 401)[0]?.collabUrl, {
        timeout: RETRY_WITHIN_MS,
      })
      .toBeNull();
    const readsAtReconnect = cloud.serverReadsOf(BRAIN_ID).length;
    const committedAtReconnect = committed.length;

    cloud.fail('server-503');
    act(() => window.dispatchEvent(new Event('online')));
    await expect
      .poll(() => answeredWith(committed.slice(committedAtReconnect), BRAIN_ID, 503).length, {
        timeout: RETRY_WITHIN_MS,
      })
      .toBeGreaterThanOrEqual(1);

    expect(cloud.serverReadsOf(BRAIN_ID)[readsAtReconnect]).toEqual({
      brainId: BRAIN_ID,
      fault: 'server-503',
    });
    expect(answeredWith(committed.slice(committedAtReconnect), BRAIN_ID, 503)[0]).toEqual({
      brainId: BRAIN_ID,
      collabUrl: null,
      lastError: { kind: 'error', code: 503 },
      terminal: false,
    });
    expect(committed.slice(committedAtReconnect).map((poll) => poll.collabUrl)).not.toContain(
      collabUrlOf(BRAIN_ID),
    );
  });

  test('switching to another Cloud brain whose read is answered 503 does not keep the first brain’s collab URL', async () => {
    const cloud = openCloudBrainWindow();
    enterBrain({ brain: cloudBrain(BRAIN_ID), name: 'Cloud brain' });
    const { result, committed } = renderCommittedPolls();
    await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(BRAIN_ID)));
    const committedBefore = committed.length;

    cloud.fail('server-503');
    act(() => {
      switchBrainScope({ brainPath: null });
      enterBrain({ brain: cloudBrain(OTHER_BRAIN_ID), name: 'Other cloud brain' });
    });
    await expect
      .poll(() => answeredWith(committed.slice(committedBefore), OTHER_BRAIN_ID, 503).length, {
        timeout: RETRY_WITHIN_MS,
      })
      .toBeGreaterThanOrEqual(2);

    expect(cloud.serverReadsOf(OTHER_BRAIN_ID).slice(0, 2)).toEqual([
      { brainId: OTHER_BRAIN_ID, fault: 'server-503' },
      { brainId: OTHER_BRAIN_ID, fault: 'server-503' },
    ]);
    expect(
      answeredWith(committed.slice(committedBefore), OTHER_BRAIN_ID, 503)
        .slice(0, 2)
        .map((poll) => poll.collabUrl),
    ).toEqual([null, null]);
    expect(result.current.collabUrl).toBeNull();
    expect(result.current.lastError).toEqual({ kind: 'error', code: 503 });
  });
});
