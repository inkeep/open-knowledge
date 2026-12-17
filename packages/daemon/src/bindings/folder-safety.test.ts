import type { CloudFolderSafety } from '@inkeep/openknowledge-core/desktop-bridge';
import { buildMenuModel, menuView } from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import {
  folderSafetyOf,
  legacyPauseReason,
  normalizeSafetyCommandResult,
  parseSafetyExpectation,
  relayedFolderArgsValid,
  SAFETY_RELAY_METHODS,
} from './folder-safety.ts';
import { RELAYED_FOLDER_METHODS } from './remote.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';

function safety(holds: CloudFolderSafety['holds']): CloudFolderSafety {
  return { bindingId: 'binding-1', generation: 3, phase: 'paused', holds, rescanRequired: false };
}

describe('the legacy pause reason a set of holds projects to', () => {
  test('a root hold shows as the missing folder even beside holds the old surfaces cannot name', () => {
    expect(
      legacyPauseReason(
        safety([
          { kind: 'bulk-review-required', since: 1, detail: {} },
          { kind: 'root-replaced', since: 2, detail: { cause: 'identity-changed' } },
        ]),
      ),
    ).toBe('folder-missing');
  });

  test.each(['unsupported-version', 'unknown-hold'])(
    'version cause %s projects the update reason even beside another repair',
    (cause) => {
      expect(
        legacyPauseReason(safety([{ kind: 'state-repair-needed', since: 1, detail: { cause } }])),
      ).toBe('host-too-old');
      expect(
        legacyPauseReason(
          safety([
            {
              kind: 'state-repair-needed',
              since: 1,
              detail: { cause: 'unreadable' },
              causes: [
                { since: 1, detail: { cause: 'unreadable' } },
                { since: 2, detail: { cause } },
              ],
            },
          ]),
        ),
      ).toBe('host-too-old');
    },
  );

  test('state written by a newer build shows as needing an update, other repairs and other holds show no reason', () => {
    expect(
      legacyPauseReason(
        safety([
          { kind: 'state-repair-needed', since: 1, detail: { cause: 'unsupported-version' } },
        ]),
      ),
    ).toBe('host-too-old');
    expect(
      legacyPauseReason(
        safety([{ kind: 'state-repair-needed', since: 1, detail: { cause: 'unreadable' } }]),
      ),
    ).toBeNull();
    expect(
      legacyPauseReason(
        safety([
          { kind: 'binding-disabled', since: 1, detail: { cause: 'turned-off' } },
          { kind: 'branch-mismatch', since: 2, detail: {} },
        ]),
      ),
    ).toBeNull();
    expect(legacyPauseReason(null)).toBeNull();
  });
});

describe('safety answers from the folder host', () => {
  test('a bare status, a success and a typed refusal are each read with their status', () => {
    const status = { ...safety([{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }]) };
    expect(normalizeSafetyCommandResult(status)).toEqual({ ok: true, status });
    expect(normalizeSafetyCommandResult({ ok: true, status })).toEqual({ ok: true, status });
    expect(
      normalizeSafetyCommandResult({ ok: false, reason: 'stale', message: 'changed', status }),
    ).toEqual({ ok: false, reason: 'stale', message: 'changed', status });
  });

  test('an answer that does not read as a safety status is refused as unreadable, never trusted as success', () => {
    expect(normalizeSafetyCommandResult({ ok: true })).toMatchObject({
      ok: false,
      reason: 'unreadable-answer',
    });
    expect(normalizeSafetyCommandResult('ok')).toMatchObject({
      ok: false,
      reason: 'unreadable-answer',
      status: null,
    });
    expect(
      normalizeSafetyCommandResult({ ok: false, reason: 'teleported', message: '' }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer' });
    expect(
      folderSafetyOf({ ...safety([]), phase: 'resting' }) ??
        folderSafetyOf({ ...safety([]), generation: -1 }) ??
        folderSafetyOf({ ...safety([{ kind: '', since: 1, detail: {} }]) }),
    ).toBeNull();
  });
});

describe('arguments to the relayed safety methods', () => {
  test('a recheck names one brain and one relative path', () => {
    expect(relayedFolderArgsValid('recheckUpload', [URL_A, 'notes/Field notes.md'])).toBe(true);
    expect(relayedFolderArgsValid('recheckUpload', ['', 'a.md'])).toBe(false);
    expect(relayedFolderArgsValid('recheckUpload', [URL_A, '../a.md'])).toBe(false);
    expect(relayedFolderArgsValid('recheckUpload', [URL_A, 'a.md', 'b.md'])).toBe(false);
    expect(relayedFolderArgsValid('recheckUpload', [URL_A])).toBe(false);
  });

  test('every safety method is relayed', () => {
    expect(
      SAFETY_RELAY_METHODS.every((method) =>
        (RELAYED_FOLDER_METHODS as readonly string[]).includes(method),
      ),
    ).toBe(true);
  });

  test('an expectation needs a bounded binding id and a whole, non-negative generation', () => {
    expect(parseSafetyExpectation({ bindingId: 'binding-1', generation: 0 })).toEqual({
      bindingId: 'binding-1',
      generation: 0,
    });
    for (const malformed of [
      null,
      'binding-1',
      { bindingId: '', generation: 1 },
      { bindingId: 'b'.repeat(129), generation: 1 },
      { bindingId: 'binding-1', generation: 1.5 },
      { bindingId: 'binding-1', generation: -1 },
      { bindingId: 'binding-1', generation: '1' },
    ])
      expect(parseSafetyExpectation(malformed)).toBeNull();
  });

  test('the host relay refuses malformed safety calls and leaves the methods it does not validate alone', () => {
    const expect1 = { bindingId: 'binding-1', generation: 2 };
    expect(relayedFolderArgsValid('safetyStatus', [URL_A])).toBe(true);
    expect(relayedFolderArgsValid('retiredFolders', [URL_A])).toBe(true);
    expect(relayedFolderArgsValid('reconnectRoot', [URL_A, expect1])).toBe(true);
    expect(relayedFolderArgsValid('reenableFolder', [URL_A, expect1])).toBe(true);
    expect(relayedFolderArgsValid('safetyStatus', [])).toBe(false);
    expect(relayedFolderArgsValid('safetyStatus', [URL_A, 'extra'])).toBe(false);
    expect(relayedFolderArgsValid('confirmRootReplacement', [URL_A])).toBe(false);
    expect(relayedFolderArgsValid('reconnectRoot', [URL_A, { ...expect1, generation: 1.5 }])).toBe(
      false,
    );
    expect(relayedFolderArgsValid('reenableFolder', 'not-an-array')).toBe(false);
    expect(relayedFolderArgsValid('bind', ['anything', 42])).toBe(true);
  });
});

test('normalization preserves independently timed hold causes and the bounded staged-choice revision', () => {
  const causes = [
    { since: 1000, detail: { cause: 'first' } },
    { since: 2000, detail: { cause: 'second' } },
  ];
  const current = {
    ...safety([{ kind: 'state-repair-needed', since: 1000, detail: causes[0].detail, causes }]),
    stagedChoicesRevision: 'revision',
  };
  expect(folderSafetyOf(current)).toMatchObject({
    holds: [{ causes }],
    stagedChoicesRevision: 'revision',
  });
  expect(
    folderSafetyOf({
      ...current,
      holds: [{ ...current.holds[0], causes: [{ since: NaN, detail: {} }] }],
    }),
  ).toBeNull();
  expect(folderSafetyOf({ ...current, stagedChoicesRevision: '' })).not.toHaveProperty(
    'stagedChoicesRevision',
  );
});

test('mixed repair causes lead the actual tray and host status view with the update instruction', () => {
  const current = safety([
    {
      kind: 'state-repair-needed',
      since: 1,
      detail: { cause: 'unreadable' },
      causes: [
        { since: 1, detail: { cause: 'unreadable' } },
        { since: 2, detail: { cause: 'unsupported-version' } },
      ],
    },
  ]);
  const model = buildMenuModel({
    product: 'OpenKnowledge Cloud',
    activity: { agents: () => [], lastTouched: () => null },
    local: [],
    cloud: {
      reach: 'online',
      origin: 'https://cloud.example',
      projects: [{ id: 'p', backendId: 'p', name: 'Project', selector: 'p' }],
    },
    folders: new Map([
      [
        'p',
        {
          folder: '/notes',
          sync: {
            phase: 'paused',
            pending: 0,
            lastSyncedAt: null,
            pauseReason: legacyPauseReason(current),
            holds: current.holds.map((hold) => hold.kind),
          },
        },
      ],
    ]),
  });
  const view = menuView(model, {
    home: '/home',
    now: 3000,
    platform: 'darwin',
    scheme: 'openknowledge-cloud',
  });
  expect(view.cloud[0]?.status).toBe('Update OpenKnowledge to keep syncing');
});
