import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import type { BrainServerStartResult } from '../background/client/brain-server.ts';
import { startOutcome } from './start-outcomes.ts';

type Failure = Extract<BrainServerStartResult, { readonly kind: 'failed' }>['failure'];

function failed(failure: Failure): BrainServerStartResult {
  return { kind: 'failed', failure };
}

const CONVERSION = {
  state: 'converted',
  projectUrl: 'https://cloud.example.test/brains/x',
} as const;

const SHOWN: readonly (readonly [string, Failure, 'id' | 'folder', BrainOpenFailure])[] = [
  [
    'a stale lock holder',
    {
      kind: 'stale-lock-holder',
      message: 'held',
      holderPid: 9,
      holderPort: 1,
      holderChannel: null,
    },
    'id',
    { kind: 'held-by-another-app', message: 'held', canStopHolder: true },
  ],
  [
    'a holder that changed',
    { kind: 'holder-changed', message: 'changed' },
    'id',
    { kind: 'held-by-another-app', message: 'changed', canStopHolder: false },
  ],
  [
    'a refused stop of the holder',
    {
      kind: 'holder-stop-refused',
      message: 'refused',
      holder: { pid: 9, kind: null, channel: null, otherChannel: false },
      failure: 'rejected',
    },
    'id',
    { kind: 'held-by-another-app', message: 'refused', canStopHolder: false },
  ],
  [
    'a start that timed out',
    {
      kind: 'start-timeout',
      message: 'slow',
      pid: null,
      exited: false,
      exitCode: null,
      exitSignal: null,
      stderrTail: null,
      waitedMs: 1,
    },
    'id',
    { kind: 'could-not-start', message: 'slow' },
  ],
  [
    'a server that keeps crashing',
    { kind: 'crash-loop', message: 'crashing', retryInMs: 0 },
    'id',
    { kind: 'could-not-start', message: 'crashing' },
  ],
  [
    'a server that could not be launched',
    { kind: 'spawn-error', message: 'no launch', code: null },
    'id',
    { kind: 'could-not-start', message: 'no launch' },
  ],
  [
    "a copy of another brain's folder",
    { kind: 'project-folder-copy', message: 'copy' },
    'folder',
    { kind: 'cannot-open', message: 'copy' },
  ],
  [
    'a brain open from another folder',
    { kind: 'project-open-elsewhere', message: 'elsewhere' },
    'folder',
    { kind: 'cannot-open', message: 'elsewhere' },
  ],
  [
    'a refusal with a message to show',
    { kind: 'project-open-refused', message: 'refused' },
    'folder',
    { kind: 'cannot-open', message: 'refused' },
  ],
  [
    'an id this computer does not know',
    { kind: 'project-not-found', message: 'unknown' },
    'id',
    { kind: 'not-on-this-computer', message: 'unknown' },
  ],
  [
    'a picked folder that is not there',
    { kind: 'project-not-found', message: 'gone' },
    'folder',
    { kind: 'cannot-open', message: 'gone' },
  ],
  [
    "a brain's folder that changed",
    { kind: 'project-folder-changed', message: 'changed', folder: '/a' },
    'id',
    { kind: 'folder-not-found', folder: '/a' },
  ],
  [
    'a brain moved to the Cloud',
    { kind: 'project-converted', message: 'moved', conversion: CONVERSION },
    'id',
    { kind: 'moved-to-cloud', conversion: CONVERSION },
  ],
  [
    'a background process too old to open brains',
    { kind: 'background-outdated', message: 'old' },
    'id',
    { kind: 'background-process-needs-you' },
  ],
  [
    'a request the background process refuses',
    { kind: 'background-refused', message: 'no', code: 'failed' },
    'id',
    { kind: 'background-process-needs-you' },
  ],
  [
    'a reply this app cannot read',
    { kind: 'reply-unreadable', message: 'garbled' },
    'id',
    { kind: 'background-process-needs-you' },
  ],
];

describe('what a page is told when a start fails', () => {
  test.each(SHOWN)('%s', (_name, failure, target, shown) => {
    expect(startOutcome(failed(failure), target)).toEqual({
      kind: 'failed',
      failure: shown,
      holder: failure.kind === 'stale-lock-holder' ? { pid: 9, channel: null } : null,
    });
  });

  test('a stop or a lost connection is a wait, and a stopped wait is no failure', () => {
    expect(
      startOutcome(failed({ kind: 'older-server-stopping', message: 'm', holderPid: null }), 'id'),
    ).toEqual({ kind: 'older-server-stopping' });
    expect(
      startOutcome(
        failed({ kind: 'background-unavailable', message: 'm', status: 'could-not-start' }),
        'id',
      ),
    ).toEqual({ kind: 'wait-for-background' });
    expect(startOutcome(failed({ kind: 'background-disconnected', message: 'm' }), 'id')).toEqual({
      kind: 'wait-for-background',
    });
    expect(startOutcome(failed({ kind: 'canceled', message: 'm' }), 'id')).toEqual({
      kind: 'stopped',
    });
  });

  test('a missing database is a question for the person only when a folder was opened', () => {
    const missing = failed({
      kind: 'project-database-missing',
      message: 'gone',
      databasePath: '/db',
    });
    expect(startOutcome(missing, 'folder')).toEqual({
      kind: 'database-missing',
      databasePath: '/db',
    });
    expect(startOutcome(missing, 'id')).toMatchObject({
      kind: 'failed',
      failure: { kind: 'cannot-open', message: 'gone' },
    });
  });
});
