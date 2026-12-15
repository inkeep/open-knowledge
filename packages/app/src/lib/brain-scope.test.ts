import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { describe, expect, it, onTestFinished } from 'vitest';
import { localBrainHref, localBrainPath } from '@/cloud-web/this-computer-paths';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  brainScopeFromPath,
  getBrainScope,
  getBrainScopeSignal,
  holdShownLocalBrainServer,
  initializeBrainScope,
  shownCollaborationAddress,
  shownLocalBrainServer,
  shownServerOrigin,
  switchBrainScope,
} from './brain-scope';

describe("a window on this computer's brain", () => {
  const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

  it.each([
    ['its earlier id', uuid],
    ['its prefixed id', resourceIdFromUuid('brain', uuid)],
  ])('names the scope its route opens in its own address, under %s', (_, brainId) => {
    expect(brainScopeFromPath(localBrainHref(brainId))).toEqual({
      brainPath: localBrainPath(brainId),
    });
  });
});

describe('project scope switch', () => {
  it('ends the left brain request sequences and gives the next brain a live signal', () => {
    initializeBrainScope({ brainPath: '/ws/a' });
    const leftBrainSignal = getBrainScopeSignal();
    expect(leftBrainSignal.aborted).toBe(false);

    switchBrainScope({ brainPath: '/ws/b' });

    expect(getBrainScope().brainPath).toBe('/ws/b');
    expect(leftBrainSignal.aborted).toBe(true);
    const nextBrainSignal = getBrainScopeSignal();
    expect(nextBrainSignal).not.toBe(leftBrainSignal);
    expect(nextBrainSignal.aborted).toBe(false);
  });

  it('runs the brain sign-in reset without touching the toaster when no save failure is shown', async () => {
    await import('./brain-admission');
    initializeBrainScope({ brainPath: '/ws/a' });

    expect(() => switchBrainScope({ brainPath: '/ws/b' })).not.toThrow();
    expect(getBrainScope().brainPath).toBe('/ws/b');
  });

  it('completes an in-place reset without a shell document', async () => {
    expect(typeof document).toBe('undefined');
    await import('@/cloud-web/brain-switch');
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    switchBrainScope({ brainPath: null });
    const scope = { brainPath: '/ws/a' };
    switchBrainScope(scope);

    expect(() => switchBrainScope(scope)).not.toThrow();
  });
});

describe("a held local brain's server", () => {
  const brainId = parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
  if (brainId === undefined) throw new Error('not a brain id');
  const brain = { host: 'device', brainId } as const;
  const enter = (server: string) =>
    enterListedBrain({ brain, server, name: 'Atlas', folder: null });

  it('names no server for requests while held, keeps the collaboration address, and names it again once released', () => {
    enter('http://127.0.0.1:47001');
    const release = holdShownLocalBrainServer();

    expect(shownLocalBrainServer(brain)).toBeNull();
    expect(shownServerOrigin()).toBeNull();
    expect(shownCollaborationAddress()).toBe('ws://127.0.0.1:47001/collab');

    release();
    expect(shownLocalBrainServer(brain)).toBe('http://127.0.0.1:47001');
    expect(shownServerOrigin()).toBe('http://127.0.0.1:47001');
    switchBrainScope({ brainPath: null });
  });

  it('ends the hold when the brain is entered again, and a release from before then changes nothing', () => {
    enter('http://127.0.0.1:47001');
    const release = holdShownLocalBrainServer();

    enter('http://127.0.0.1:47002');
    expect(shownLocalBrainServer(brain)).toBe('http://127.0.0.1:47002');
    const heldAgain = holdShownLocalBrainServer();
    release();
    expect(shownServerOrigin()).toBeNull();

    heldAgain();
    switchBrainScope({ brainPath: null });
    expect(shownServerOrigin()).toBeNull();
  });
});
