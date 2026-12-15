import type {
  CloudFolderBranchProposal,
  CloudFolderBranchRequest,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import { type BranchRequestWindow, createFolderBranchRequests } from './branch-requests.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';

const PROPOSAL: CloudFolderBranchProposal = {
  confirmable: true,
  repositories: [
    {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: '/Users/me/Notes',
      head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
      suggestedRef: 'refs/heads/work',
      chosenRef: null,
      selectableRefs: ['refs/heads/work'],
      omittedRefs: 0,
    },
  ],
  blockers: [],
};

const QUESTION = {
  projectUrl: URL_A,
  projectName: 'Notes',
  folder: '/Users/me/Notes',
  proposal: PROPOSAL,
};

const WORK = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];

function fakeWindow(id: number) {
  const sent: CloudFolderBranchRequest[] = [];
  const goneListeners = new Set<() => void>();
  const window: BranchRequestWindow = {
    id,
    send: (request) => {
      sent.push(request);
    },
    onGone: (listener) => {
      goneListeners.add(listener);
      return () => {
        goneListeners.delete(listener);
      };
    },
  };
  return {
    window,
    sent,
    watching: () => goneListeners.size,
    close: () => {
      for (const listener of goneListeners) listener();
    },
  };
}

function brokerFor(target: ReturnType<typeof fakeWindow> | null) {
  let next = 0;
  return createFolderBranchRequests({
    windowFor: (brainUrl) => (brainUrl === URL_A ? (target?.window ?? null) : null),
    randomUUID: () => {
      next += 1;
      return `request-${next}`;
    },
  });
}

describe('asking a brain window to choose branches', () => {
  test('the question reaches the window with a request id, and only that window can answer it', async () => {
    const target = fakeWindow(7);
    const broker = brokerFor(target);

    const asked = broker.ask(QUESTION);
    expect(target.sent).toEqual([{ requestId: 'request-1', ...QUESTION }]);

    expect(broker.answer(8, { requestId: 'request-1', selections: WORK })).toBe(false);
    expect(broker.answer(7, { requestId: 'request-1', selections: WORK })).toBe(true);
    await expect(asked).resolves.toEqual(WORK);
    expect(target.watching()).toBe(0);
    expect(broker.answer(7, { requestId: 'request-1', selections: WORK })).toBe(false);
  });

  test('a cancelled question resolves with no selections', async () => {
    const target = fakeWindow(7);
    const broker = brokerFor(target);
    const asked = broker.ask(QUESTION);

    expect(broker.answer(7, { requestId: 'request-1', selections: null })).toBe(true);
    await expect(asked).resolves.toBeNull();
  });

  test('a window that goes away before answering resolves with no selections', async () => {
    const target = fakeWindow(7);
    const broker = brokerFor(target);
    const asked = broker.ask(QUESTION);

    target.close();
    await expect(asked).resolves.toBeNull();
    expect(broker.answer(7, { requestId: 'request-1', selections: WORK })).toBe(false);
  });

  test('malformed selections settle the question with no selections', async () => {
    const target = fakeWindow(7);
    const broker = brokerFor(target);
    const asked = broker.ask(QUESTION);

    expect(
      broker.answer(7, {
        requestId: 'request-1',
        selections: [{ coverageRoot: '', branchRef: '' }],
      }),
    ).toBe(false);
    await expect(asked).resolves.toBeNull();
  });

  test('a brain with no open window is answered with no selections at once', async () => {
    const broker = brokerFor(null);
    await expect(broker.ask(QUESTION)).resolves.toBeNull();
  });
});
