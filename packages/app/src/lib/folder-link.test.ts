import {
  type CloudFolderSafety,
  type CloudFolderSafetyHold,
  type CloudFolderState,
  type CloudFolderStuckDoc,
  RESIDENT_LIMIT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  FOLDER_ATTENTION_DELAY_MS,
  type FolderHeader,
  folderHeaderShows,
  folderHeaderWakeAt,
  folderIndicatorFace,
  folderIndicatorTone,
  folderIssueHolds,
  folderLinkOfCloud,
  folderStatusLabel,
  liveFolderHeader,
  nextFolderHeader,
} from './folder-link';
import { i18n } from './i18n';

beforeAll(() => {
  i18n.activate('en');
});

const FOLDER = '/Users/sam/OpenKnowledge/Acme/Field notes';

function safetyWith(
  holds: readonly CloudFolderSafetyHold[],
  phase: CloudFolderSafety['phase'] = holds.length === 0 ? 'ready' : 'paused',
): CloudFolderSafety {
  return { bindingId: 'binding-1', generation: 1, phase, holds, rescanRequired: false };
}

function linked(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/acme/field-notes',
    folder: FOLDER,
    phase: 'up-to-date',
    pauseReason: null,
    safety: safetyWith([]),
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function hold(kind: string, detail: CloudFolderSafetyHold['detail'] = {}): CloudFolderSafetyHold {
  return { kind, since: 1, detail };
}

function paused(...holds: CloudFolderSafetyHold[]): CloudFolderState {
  return linked({ phase: 'paused', safety: safetyWith(holds) });
}

const NOT_REGISTERED = { since: 1, detail: { cause: 'folder-sync-unregistered' } };
const REFUSED_BY_CLOUD = { since: 2, detail: { cause: 'folder-sync-forbidden' } };
const REFUSED_WHILE_REGISTERING = [
  ['registration first, as the sync process reports it', [NOT_REGISTERED, REFUSED_BY_CLOUD]],
  ['refusal first', [REFUSED_BY_CLOUD, NOT_REGISTERED]],
] as const;

function accessHold(causes: readonly { since: number; detail: { cause: string } }[]) {
  const [lead] = causes;
  if (lead === undefined) throw new Error('an access hold needs a cause');
  return { kind: 'access-unavailable', since: lead.since, detail: lead.detail, causes };
}

describe('a folder link read from a Cloud brain', () => {
  test('a brain with no folder has a null path and no indicator', () => {
    const link = folderLinkOfCloud(null);
    expect(link).toEqual({ folder: null });
    expect(folderIndicatorTone(link)).toBeNull();
  });

  test('a healthy folder keeps its path and stays quiet', () => {
    const link = folderLinkOfCloud(linked());
    expect(link).toEqual({ folder: FOLDER, status: { kind: 'in-sync' } });
    expect(folderIndicatorTone(link)).toBe('quiet');
  });

  test.each([
    ['root-missing', { cause: 'absent' }, 'missing', 'Folder not found'],
    ['root-missing', { cause: 'unreadable' }, 'unreadable', "Folder can't be read"],
    ['root-replaced', {}, 'replaced', 'Folder was replaced'],
  ] as const)(
    'a %s hold (%o) keeps the path and reads as not found: %s',
    (kind, detail, cause, label) => {
      const link = folderLinkOfCloud(paused(hold(kind, detail)));
      expect(link).toEqual({ folder: FOLDER, status: { kind: 'not-found', cause } });
      expect(folderIndicatorTone(link)).toBe('danger');
      expect(link.folder === null ? '' : folderStatusLabel(link.status)).toBe(label);
    },
  );

  test('a missing folder reported only by the pause reason still reads as not found', () => {
    const state = linked({ phase: 'paused', pauseReason: 'folder-missing', safety: null });
    expect(folderLinkOfCloud(state)).toEqual({
      folder: FOLDER,
      status: { kind: 'not-found', cause: 'missing' },
    });
  });

  test('a missing folder outranks every other reason sync is paused', () => {
    const state = paused(hold('branch-mismatch'), hold('root-missing', { cause: 'absent' }));
    expect(folderLinkOfCloud(state)).toMatchObject({ status: { kind: 'not-found' } });
  });

  test.each([
    ['branch-mismatch', 'branch', 'Paused'],
    ['branch-selection-required', 'branch', 'Paused'],
    ['bulk-review-required', 'review', 'Review changes'],
    ['git-unverified', 'git', 'Paused'],
    ['protocol-upgrade-required', 'update', 'Paused'],
    ['binding-disabled', 'other', 'Paused'],
  ] as const)('a %s hold reads as paused (%s)', (kind, cause, label) => {
    const link = folderLinkOfCloud(paused(hold(kind)));
    expect(link).toEqual({ folder: FOLDER, status: { kind: 'paused', cause } });
    expect(folderIndicatorTone(link)).toBe('warning');
    expect(link.folder === null ? '' : folderStatusLabel(link.status)).toBe(label);
  });

  test('a folder still registering with the cloud reads as connecting, not as lost access', () => {
    const registering = hold('access-unavailable', { cause: 'folder-sync-unregistered' });
    const state = paused(registering);
    expect(folderLinkOfCloud(state)).toEqual({
      folder: FOLDER,
      status: { kind: 'working', work: 'connecting' },
    });
    expect(folderIssueHolds(state)).toEqual([]);
  });

  test('a new folder reads Starting throughout a first contact the cloud answers at once, and Connecting only while the cloud keeps it waiting', () => {
    const registering = hold('access-unavailable', { cause: 'folder-sync-unregistered' });
    const labelOf = (state: CloudFolderState) => {
      const link = folderLinkOfCloud(state);
      return link.folder === null ? null : folderStatusLabel(link.status);
    };
    const answeredAtOnce = [
      linked({ phase: 'starting', safety: null }),
      linked({ phase: 'starting', safety: safetyWith([registering]) }),
      linked({ phase: 'starting', safety: safetyWith([]) }),
      linked({ phase: 'up-to-date', safety: safetyWith([]) }),
    ];
    expect(answeredAtOnce.map(labelOf)).toEqual(['Starting', 'Starting', 'Starting', 'In sync']);

    const keptWaiting = [
      linked({ phase: 'starting', safety: safetyWith([registering]) }),
      paused(registering),
      linked({ phase: 'up-to-date', safety: safetyWith([]) }),
    ];
    expect(keptWaiting.map(labelOf)).toEqual(['Starting', 'Connecting', 'In sync']);
  });

  test('access that is really unavailable still pauses', () => {
    const state = paused(hold('access-unavailable', { cause: 'membership-revoked' }));
    expect(folderLinkOfCloud(state)).toMatchObject({
      status: { kind: 'paused', cause: 'account' },
    });
    expect(folderIssueHolds(state)).toHaveLength(1);
  });

  test.each(REFUSED_WHILE_REGISTERING)(
    'a registering folder the cloud refused pauses for the account, not Connecting (%s)',
    (_order, causes) => {
      const state = paused(accessHold(causes));
      const link = folderLinkOfCloud(state);
      expect(link).toEqual({ folder: FOLDER, status: { kind: 'paused', cause: 'account' } });
      expect(link.folder === null ? '' : folderStatusLabel(link.status)).toBe('Paused');
      expect(folderIndicatorTone(link)).toBe('warning');
      expect(folderIssueHolds(state).map((entry) => entry.kind)).toEqual(['access-unavailable']);
    },
  );

  test('a registering folder with a real problem shows the real problem', () => {
    const state = paused(
      hold('access-unavailable', { cause: 'folder-sync-unregistered' }),
      hold('state-repair-needed', { cause: 'replacement-conflict' }),
    );
    expect(folderLinkOfCloud(state)).toMatchObject({ status: { kind: 'paused', cause: 'other' } });
    expect(folderIssueHolds(state).map((entry) => entry.kind)).toEqual(['state-repair-needed']);
  });

  test('a folder sync process that stopped unexpectedly reads as stopped, not as a pause', () => {
    const link = folderLinkOfCloud(linked({ phase: 'paused', pauseReason: 'crashed' }));
    expect(link).toEqual({ folder: FOLDER, status: { kind: 'error' } });
    expect(link.folder === null ? '' : folderStatusLabel(link.status)).toBe('Folder sync stopped');
    expect(folderIndicatorTone(link)).toBe('danger');
  });

  test('signing out pauses for the account', () => {
    const state = linked({ phase: 'paused', pauseReason: 'signed-out' });
    expect(folderLinkOfCloud(state)).toMatchObject({
      status: { kind: 'paused', cause: 'account' },
    });
  });

  test.each([
    ['starting', 'starting'],
    ['downloading', 'downloading'],
    ['syncing', 'syncing'],
    ['repairing', 'repairing'],
  ] as const)('the %s phase reads as working', (phase, work) => {
    const link = folderLinkOfCloud(linked({ phase }));
    expect(link).toEqual({ folder: FOLDER, status: { kind: 'working', work } });
    expect(folderIndicatorTone(link)).toBe('working');
  });

  function retryingDoc(relPath: string, detail: string): CloudFolderStuckDoc {
    return {
      incidentId: relPath,
      documentPath: relPath.replace(/\.md$/, ''),
      relPath,
      reason: 'unreachable',
      owner: 'system',
      shape: null,
      detail,
      attempts: 2,
      since: 1,
      nextRetryAt: 2,
    };
  }

  const WAITING = retryingDoc('notes/itinerary.md', RESIDENT_LIMIT_DETAIL);
  const NETWORK_RETRY = retryingDoc('notes/checklist.md', 'socket hang up');
  const SLOW_RETRY: CloudFolderStuckDoc = {
    ...retryingDoc('notes/roadmap.md', 'documents/lookup failed: 503'),
    attempts: 9,
    recovery: {
      lifecycle: 'scheduled',
      stage: 'ordinary',
      stop: null,
      identityUncertain: false,
      maxAttempts: 6,
      deadlineAt: 3,
      retriesUntilResolved: true,
    },
  };
  const FAST_ROUND: CloudFolderStuckDoc = {
    ...SLOW_RETRY,
    relPath: 'notes/agenda.md',
    attempts: 3,
  };
  const FIRST_SLOW: CloudFolderStuckDoc = {
    ...SLOW_RETRY,
    relPath: 'notes/minutes.md',
    attempts: 6,
  };
  const LAST_FAST: CloudFolderStuckDoc = { ...SLOW_RETRY, relPath: 'notes/budget.md', attempts: 5 };
  const CAPACITY_RETRY: CloudFolderStuckDoc = {
    ...retryingDoc('notes/draft.md', 'the project is at its editing capacity'),
    reason: 'cloud-edit-capacity',
    attempts: 9,
    recovery: {
      lifecycle: 'scheduled',
      stage: 'ordinary',
      stop: null,
      identityUncertain: false,
      maxAttempts: 6,
      deadlineAt: 3,
    },
  };

  test.each([
    ['only files waiting for an open document', 'waiting-for-open-documents', [WAITING]],
    ['a waiting file beside a network retry', 'retrying', [WAITING, NETWORK_RETRY]],
    ['only network retries', 'repairing', [NETWORK_RETRY]],
    [
      'only files the cloud keeps failing after their six fast tries',
      'waiting-for-cloud',
      [SLOW_RETRY],
    ],
    [
      'a file on slow retries beside one still on its fast tries',
      'retrying',
      [SLOW_RETRY, FAST_ROUND],
    ],
    [
      'a file on slow retries beside one waiting for an open document',
      'retrying',
      [SLOW_RETRY, WAITING],
    ],
    ['only a file that has just used its six fast tries', 'waiting-for-cloud', [FIRST_SLOW]],
    ['only a file with one fast try left', 'repairing', [LAST_FAST]],
    [
      'only a file past six tries that is not marked as retrying until resolved',
      'repairing',
      [CAPACITY_RETRY],
    ],
  ] as const)('a repairing folder with %s reads as %s', (_scenario, work, stuck) => {
    const link = folderLinkOfCloud(linked({ phase: 'repairing', stuck: [...stuck] }));
    expect(link).toEqual({ folder: FOLDER, status: { kind: 'working', work } });
  });

  test('waiting for local changes to finish is work in progress, not a pause', () => {
    const state = linked({ safety: safetyWith([], 'settling') });
    expect(folderLinkOfCloud(state)).toEqual({
      folder: FOLDER,
      status: { kind: 'working', work: 'settling' },
    });
  });

  test('being offline stays quiet', () => {
    const link = folderLinkOfCloud(linked({ phase: 'offline' }));
    expect(link).toMatchObject({ status: { kind: 'offline' } });
    expect(folderIndicatorTone(link)).toBe('quiet');
  });

  test('a credentials file kept on this computer is not counted among the files sync is fixing', () => {
    const credentials = { ...stuckFor('env'), relPath: '.env', reason: 'secret-floor' as const };
    const waiting = {
      ...stuckFor('a'),
      reason: 'unreachable' as const,
      owner: 'system' as const,
      detail: RESIDENT_LIMIT_DETAIL,
    };
    const link = folderLinkOfCloud(linked({ phase: 'repairing', stuck: [credentials, waiting] }));
    expect(link).toEqual({
      folder: FOLDER,
      status: { kind: 'working', work: 'waiting-for-open-documents' },
    });
  });

  test('files that need a person count toward needs attention', () => {
    const stuck = [{ owner: 'user' }, { owner: 'system' }] as unknown as CloudFolderState['stuck'];
    const link = folderLinkOfCloud(linked({ phase: 'needs-attention', stuck }));
    expect(link).toEqual({ folder: FOLDER, status: { kind: 'needs-attention', count: 1 } });
    expect(folderIndicatorTone(link)).toBe('warning');
  });

  test('a sync error is the loudest tone', () => {
    const link = folderLinkOfCloud(linked({ phase: 'error' }));
    expect(link).toMatchObject({ status: { kind: 'error' } });
    expect(folderIndicatorTone(link)).toBe('danger');
  });
});

describe('what the header shows for a folder link', () => {
  test('no folder shows nothing, even with a notice waiting', () => {
    expect(folderIndicatorFace(folderLinkOfCloud(null), false)).toBeNull();
    expect(folderIndicatorFace(folderLinkOfCloud(null), true)).toBeNull();
  });

  test.each([
    ['in sync', linked()],
    ['offline', linked({ phase: 'offline' })],
    ['starting', linked({ phase: 'starting' })],
    ['downloading', linked({ phase: 'downloading' })],
    ['syncing', linked({ phase: 'syncing', pending: 2 })],
    ['fixing files', linked({ phase: 'repairing' })],
    ['waiting for changes to finish', linked({ safety: safetyWith([], 'settling') })],
    ['checking the folder', linked({ safety: safetyWith([], 'checking') })],
    ['applying reviewed changes', linked({ safety: safetyWith([], 'applying') })],
    ['connecting', paused(hold('access-unavailable', { cause: 'folder-sync-unregistered' }))],
  ] as const)('%s shows nothing, and the quiet icon only while a notice waits', (_case, state) => {
    const link = folderLinkOfCloud(state);
    expect(folderIndicatorFace(link, false)).toBeNull();
    expect(folderIndicatorFace(link, true)).toEqual({ kind: 'icon' });
  });

  test.each([
    ['paused on a branch', 'warning', paused(hold('branch-mismatch'))],
    ['changes to review', 'warning', paused(hold('bulk-review-required'))],
    ['signed out', 'warning', linked({ phase: 'paused', pauseReason: 'signed-out' })],
    [
      'files that need a person',
      'warning',
      linked({ phase: 'needs-attention', stuck: [stuckFor('a')] }),
    ],
    ['not found', 'danger', paused(hold('root-missing', { cause: 'absent' }))],
    ['replaced', 'danger', paused(hold('root-replaced'))],
    ['stopped', 'danger', linked({ phase: 'error' })],
    ['stopped unexpectedly', 'danger', linked({ phase: 'paused', pauseReason: 'crashed' })],
  ] as const)('%s shows its words in the %s tone, notice or not', (_case, tone, state) => {
    const link = folderLinkOfCloud(state);
    expect(folderIndicatorFace(link, false)).toEqual({ kind: 'labelled', tone });
    expect(folderIndicatorFace(link, true)).toEqual({ kind: 'labelled', tone });
  });
});

type HeaderStep = readonly [at: number, state: CloudFolderState | null, notice?: boolean];

function liveOf(state: CloudFolderState | null, notice: boolean) {
  return liveFolderHeader(folderLinkOfCloud(state), notice);
}

function headerSeen(
  header: FolderHeader | null,
  state: CloudFolderState | null,
  notice: boolean,
): string {
  const shown = folderHeaderShows(header, liveOf(state, notice));
  if (shown === null) return 'nothing';
  const label = folderStatusLabel(shown.link.status);
  return shown.face.kind === 'icon' ? `icon ${label}` : `chip ${label}`;
}

function playHeader(steps: readonly HeaderStep[], until: number): string[] {
  const seen: string[] = [];
  let header: FolderHeader | null = null;
  let current: CloudFolderState | null = null;
  let currentNotice = false;
  const wakeBefore = (time: number) => {
    const wakeAt = header === null ? null : folderHeaderWakeAt(header);
    if (wakeAt === null || wakeAt > time) return;
    header = nextFolderHeader(header, liveOf(current, currentNotice), wakeAt);
    seen.push(`${wakeAt}: ${headerSeen(header, current, currentNotice)}`);
  };
  for (const [at, state, notice = false] of steps) {
    wakeBefore(at);
    seen.push(`${at}: ${headerSeen(header, state, notice)}`);
    header = nextFolderHeader(header, liveOf(state, notice), at);
    current = state;
    currentNotice = notice;
  }
  wakeBefore(until);
  return seen;
}

describe('when the header shows an alarm', () => {
  const bindingOff = paused(hold('binding-disabled'));

  test('stopping syncing passes through a paused folder and no folder with nothing shown', () => {
    expect(
      playHeader(
        [
          [0, linked()],
          [1_000, bindingOff],
          [1_073, null],
        ],
        5_000,
      ),
    ).toEqual(['0: nothing', '1000: nothing', '1073: nothing']);
  });

  test('changing the folder passes through a paused folder and no folder with nothing shown', () => {
    expect(
      playHeader(
        [
          [0, linked()],
          [1_000, bindingOff],
          [1_040, null],
          [1_047, linked({ folder: '/Users/sam/Elsewhere', phase: 'starting' })],
        ],
        5_000,
      ),
    ).toEqual(['0: nothing', '1000: nothing', '1040: nothing', '1047: nothing']);
  });

  test('a pause that stays shows its alarm once it has lasted the delay', () => {
    const branch = paused(hold('branch-mismatch'));
    expect(
      playHeader(
        [
          [0, linked()],
          [1_000, branch],
          [1_000 + FOLDER_ATTENTION_DELAY_MS - 1, branch],
        ],
        5_000,
      ),
    ).toEqual(['0: nothing', '1000: nothing', '1499: nothing', '1500: chip Paused']);
  });

  test('a folder already not found at the first read shows its alarm at once', () => {
    expect(playHeader([[0, paused(hold('root-missing', { cause: 'absent' }))]], 5_000)).toEqual([
      '0: chip Folder not found',
    ]);
  });

  test('going back to in sync hides the alarm at once, a returning alarm waits again, and no folder hides at once', () => {
    const branch = paused(hold('branch-mismatch'));
    expect(
      playHeader(
        [
          [0, branch],
          [100, linked()],
          [200, branch],
          [300, null],
        ],
        5_000,
      ),
    ).toEqual(['0: chip Paused', '100: nothing', '200: nothing', '300: nothing']);
  });

  test('an alarm that only changes its count keeps showing, and a different alarm waits its turn', () => {
    const one = linked({ phase: 'needs-attention', stuck: [stuckFor('a')] });
    const two = linked({ phase: 'needs-attention', stuck: [stuckFor('a'), stuckFor('b')] });
    const review = paused(hold('bulk-review-required'));
    expect(
      playHeader(
        [
          [0, one],
          [100, two],
          [200, review],
        ],
        5_000,
      ),
    ).toEqual([
      '0: chip Needs attention',
      '100: chip Needs attention',
      '200: chip Needs attention',
      '700: chip Review changes',
    ]);
  });

  test('an alarm that first appears with nothing shown before stays hidden until it has lasted', () => {
    const branch = paused(hold('branch-selection-required'));
    expect(
      playHeader(
        [
          [0, null],
          [100, branch],
        ],
        5_000,
      ),
    ).toEqual(['0: nothing', '100: nothing', '600: chip Paused']);
  });

  test('a notice shows the quiet icon at once while the folder works, and it leaves once the notice is seen', () => {
    expect(
      playHeader(
        [
          [0, linked()],
          [100, linked({ phase: 'syncing', pending: 1 }), true],
          [200, linked(), true],
          [300, linked(), false],
        ],
        5_000,
      ),
    ).toEqual(['0: nothing', '100: icon Syncing', '200: icon In sync', '300: nothing']);
  });

  test('an alarm that arrives while the notice icon shows waits its turn behind the icon', () => {
    const branch = paused(hold('branch-mismatch'));
    expect(
      playHeader(
        [
          [0, linked(), true],
          [100, branch, true],
        ],
        5_000,
      ),
    ).toEqual(['0: icon In sync', '100: icon In sync', '600: chip Paused']);
  });
});

function stuckFor(incidentId: string): CloudFolderState['stuck'][number] {
  return {
    incidentId,
    documentPath: `notes/${incidentId}`,
    relPath: `notes/${incidentId}.md`,
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 1,
    since: 1,
    nextRetryAt: null,
  };
}
