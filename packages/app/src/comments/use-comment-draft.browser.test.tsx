import {
  type CloudBrainId,
  type DeviceBrainId,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { hasCommentDraftFlushers } from './comment-draft-lifecycle';
import { listCommentDrafts, openCommentDraftSession } from './comment-draft-repository';
import { useCommentDraft, useCommentDraftScope } from './use-comment-draft';

const fixture = vi.hoisted(() => ({
  principal: null as { id: string } | null,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: fixture.principal }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

const REPLY = {
  id: 'reply:thread-1',
  kind: 'reply',
  docId: 'doc-1',
  threadId: 'thread-1',
} as const;
const TYPED = { body: 'Unfinished reply', mentions: [] };

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CLOUD_SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
let BRAIN_ID: DeviceBrainId;
let OTHER_BRAIN_ID: DeviceBrainId;
let CLOUD_BRAIN_ID: CloudBrainId;

function showLocalBrain(
  server: string,
  brainId: DeviceBrainId = BRAIN_ID,
  folder: string | null = '/project',
): void {
  enterListedBrain({ brain: { host: 'device', brainId }, server, name: 'project', folder });
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'usr_1a2b' },
      workspaceId: 'wsp_9z8y',
      brainId: CLOUD_BRAIN_ID,
    },
    name: 'Handbook',
  });
}

async function draftsUnder(backendId: string, workspaceId: string): Promise<string[]> {
  const session = await openCommentDraftSession({
    backendId,
    brainKey: workspaceId,
    principalId: 'me',
    branch: 'main',
  });
  return (await listCommentDrafts(session)).map((record) => record.value.body);
}

beforeEach(() => {
  BRAIN_ID = issued(parseDeviceBrainId(crypto.randomUUID()));
  OTHER_BRAIN_ID = issued(parseDeviceBrainId(crypto.randomUUID()));
  CLOUD_BRAIN_ID = issued(parseCloudBrainId(crypto.randomUUID()));
  fixture.principal = { id: 'me' };
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
});

describe('a draft on the local web UI', () => {
  beforeEach(() => {
    setBrowserBrainId(OTHER_BRAIN_ID);
  });

  test('typing into a draft that can be saved holds navigation only until it is saved', async () => {
    const { result } = renderHook(() => useCommentDraft(REPLY));
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => result.current.setValue(TYPED));

    expect(hasCommentDraftFlushers()).toBe(true);
    await waitFor(() => expect(hasCommentDraftFlushers()).toBe(false));
    expect(result.current.dirty).toBe(false);
  });

  test('typing into a draft whose recovery is turned off leaves nothing to save and holds no navigation', () => {
    const { result } = renderHook(() => useCommentDraft({ ...REPLY, enabled: false }));

    act(() => result.current.setValue(TYPED));

    expect(result.current.value).toEqual(TYPED);
    expect(result.current.dirty).toBe(false);
    expect(hasCommentDraftFlushers()).toBe(false);
  });

  test('typing before the account is known holds no navigation, and the text moves into the draft once it is', async () => {
    fixture.principal = null;
    const { result, rerender } = renderHook(() => useCommentDraft(REPLY));

    act(() => result.current.setValue(TYPED));

    expect(result.current.dirty).toBe(false);
    expect(hasCommentDraftFlushers()).toBe(false);

    fixture.principal = { id: 'principal-me' };
    rerender();

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.value).toEqual(TYPED);
  });
});

describe('automatic comment recovery', () => {
  test('a desktop draft keeps its identity when the local brain server moves to another port', () => {
    Object.defineProperty(window, 'okDesktop', { value: {}, configurable: true });
    showLocalBrain('http://127.0.0.1:10001');
    const { result, rerender } = renderHook(useCommentDraftScope);
    const first = result.current;
    showLocalBrain('http://127.0.0.1:10002');
    rerender();
    expect(result.current).toEqual(first);
    expect(result.current).toMatchObject({
      backendId: `local/${BRAIN_ID}`,
      brainKey: `local/${BRAIN_ID}`,
    });
  });

  test('a Cloud draft stays with its brain when the brain is renamed and its page address changes', () => {
    switchBrainScope({ brainPath: '/acme/handbook' });
    showCloudBrain();
    const before = renderHook(useCommentDraftScope);
    const first = before.result.current;
    before.unmount();
    switchBrainScope({ brainPath: '/acme/team-handbook' });
    showCloudBrain();
    const { result } = renderHook(useCommentDraftScope);
    expect(result.current).toEqual(first);
    expect(result.current).toMatchObject({
      backendId: 'https://app.openknowledge.com',
      brainKey: `https%3A%2F%2Fapp.openknowledge.com/b/${CLOUD_BRAIN_ID}`,
    });
  });

  test('a draft on the local web UI belongs to the brain its server names', () => {
    setBrowserBrainId(OTHER_BRAIN_ID);
    const { result } = renderHook(useCommentDraftScope);
    expect(result.current).toMatchObject({
      backendId: `local/${OTHER_BRAIN_ID}`,
      brainKey: `local/${OTHER_BRAIN_ID}`,
    });
  });

  test('drafts typed in one window on two local brains and on a Cloud brain are kept apart, and each comes back on its own brain', async () => {
    Object.defineProperty(window, 'okDesktop', { value: {}, configurable: true });
    const options = {
      id: 'reply:thread',
      kind: 'reply' as const,
      docId: 'doc',
      threadId: 'thread',
    };
    showLocalBrain('http://127.0.0.1:10001', BRAIN_ID, null);
    const { result } = renderHook(() => useCommentDraft(options));

    for (const [show, body] of [
      [() => {}, 'on the first local brain'],
      [
        () => showLocalBrain('http://127.0.0.1:10002', OTHER_BRAIN_ID, null),
        'on the other local brain',
      ],
      [showCloudBrain, 'on the Cloud brain'],
    ] as const) {
      act(show);
      await waitFor(() =>
        expect(result.current).toMatchObject({ ready: true, value: { body: '' } }),
      );
      act(() => result.current.setValue({ body, mentions: [] }));
      await act(() => result.current.flush());
    }

    expect(await draftsUnder(`local/${BRAIN_ID}`, `local/${BRAIN_ID}`)).toEqual([
      'on the first local brain',
    ]);
    expect(await draftsUnder(`local/${OTHER_BRAIN_ID}`, `local/${OTHER_BRAIN_ID}`)).toEqual([
      'on the other local brain',
    ]);
    expect(
      await draftsUnder(
        'https://app.openknowledge.com',
        `https%3A%2F%2Fapp.openknowledge.com/b/${CLOUD_BRAIN_ID}`,
      ),
    ).toEqual(['on the Cloud brain']);

    act(() => showLocalBrain('http://127.0.0.1:10001', BRAIN_ID, null));
    await waitFor(() =>
      expect(result.current).toMatchObject({
        restored: true,
        value: { body: 'on the first local brain' },
      }),
    );
  });
});

test('one change before the account is known is already waiting for the account', () => {
  fixture.principal = null;
  const { result } = renderHook(() => useCommentDraft(REPLY));

  act(() => result.current.setValue(TYPED));

  expect(result.current.waitingOn).toBe('account');
  expect(result.current.error).toBeNull();
});
