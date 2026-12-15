import type { UploadEndMode } from '@inkeep/openknowledge-daemon';
import { stagingAccountOf } from '@inkeep/openknowledge-daemon/bindings';
import { describe, expect, test } from 'vitest';
import {
  createSignOutUploads,
  type PendingFile,
  type SignOutUploadsDeps,
  signOutPendingChoice,
} from './sign-out-uploads.ts';

const ORIGIN = 'https://cloud.example';
const NOTES = `${ORIGIN}/projects/11111111-1111-4111-8111-111111111111`;
const DESIGN = `${ORIGIN}/projects/22222222-2222-4222-8222-222222222222`;
const ELSEWHERE = 'https://other.example/projects/33333333-3333-4333-8333-333333333333';
const ALICE = 'principal-alice';
const BOB = 'principal-bob';

interface Rig {
  readonly deps: SignOutUploadsDeps;
  readonly signedInAccounts: Map<string, string>;
  readonly files: Map<string, PendingFile[]>;
  own(brainUrl: string, principal: string | null, ...relPaths: string[]): void;
  readonly held: Set<string>;
  readonly online: { value: boolean };
  readonly probes: string[];
  readonly ended: string[];
}

function rig(): Rig {
  const signedInAccounts = new Map([
    [ORIGIN, ALICE],
    ['https://other.example', ALICE],
  ]);
  const files = new Map<string, PendingFile[]>();
  const held = new Set<string>();
  const online = { value: true };
  const probes: string[] = [];
  const ended: string[] = [];
  const deps: SignOutUploadsDeps = {
    brains: () => [NOTES, DESIGN, NOTES, ELSEWHERE],
    signedInAccount: (origin) => signedInAccounts.get(origin) ?? null,
    pendingFiles: (brainUrl) => files.get(brainUrl) ?? [],
    held: (brainUrl, relPath) => held.has(`${brainUrl}|${relPath}`),
    online: async (origin) => {
      probes.push(origin);
      return online.value;
    },
    endUploads: async (brainUrl, mode: UploadEndMode) => {
      ended.push(`${brainUrl}|${mode}`);
      if (mode === 'discard')
        files.set(
          brainUrl,
          (files.get(brainUrl) ?? []).filter(
            ({ account }) => account !== stagingAccountOf(brainUrl, ALICE),
          ),
        );
    },
    logger: { warn: () => {} },
  };
  return {
    deps,
    signedInAccounts,
    files,
    own(brainUrl, principal, ...relPaths) {
      const account = principal === null ? null : stagingAccountOf(brainUrl, principal);
      files.set(brainUrl, [
        ...(files.get(brainUrl) ?? []),
        ...relPaths.map((relPath) => ({ relPath, account })),
      ]);
    },
    held,
    online,
    probes,
    ended,
  };
}

describe('pending uploads at sign-out', () => {
  test('the count covers every brain of the origin signed in as its account, and files the cloud refused do not count as still uploading', async () => {
    const r = rig();
    r.own(NOTES, ALICE, 'shot.png', 'refused.exe');
    r.own(DESIGN, ALICE, 'logo.svg');
    r.own(ELSEWHERE, ALICE, 'other-origin.png');
    r.held.add(`${NOTES}|refused.exe`);

    await expect(createSignOutUploads(r.deps).pending(ORIGIN)).resolves.toEqual({
      pending: 3,
      uploading: 2,
      online: true,
    });
    expect(r.probes).toEqual([ORIGIN]);
  });

  test('with no account known on the origin, the files of the only account this device holds work for on the origin count, offered as Keep only, and nothing is ended', async () => {
    const r = rig();
    r.signedInAccounts.clear();
    r.own(NOTES, ALICE, 'shot.png');
    r.own(DESIGN, ALICE, 'logo.svg');
    r.own(DESIGN, null, 'unclaimed.png');
    r.own(ELSEWHERE, BOB, 'other-origin.png');
    r.held.add(`${DESIGN}|logo.svg`);
    const uploads = createSignOutUploads(r.deps);

    await expect(uploads.pending(ORIGIN)).resolves.toEqual({
      pending: 3,
      uploading: 2,
      online: false,
    });
    await uploads.settle(ORIGIN, 'keep');

    expect(r.probes).toEqual([]);
    expect(r.ended).toEqual([]);
  });

  test('with no account known on the origin and files of two accounts there, the departing account cannot be told apart, so only files no account claims count', async () => {
    const r = rig();
    r.signedInAccounts.clear();
    r.own(NOTES, ALICE, 'mine.png');
    r.own(DESIGN, BOB, 'theirs.png');
    r.own(DESIGN, null, 'unclaimed.png');

    await expect(createSignOutUploads(r.deps).pending(ORIGIN)).resolves.toEqual({
      pending: 1,
      uploading: 1,
      online: false,
    });
  });

  test('files another account kept on this device do not count for the signing-out account, and files no account claims do', async () => {
    const r = rig();
    r.own(NOTES, ALICE, 'mine.png');
    r.own(NOTES, BOB, 'theirs.png');
    r.own(DESIGN, null, 'unclaimed.png');

    await expect(createSignOutUploads(r.deps).pending(ORIGIN)).resolves.toEqual({
      pending: 2,
      uploading: 2,
      online: true,
    });
  });

  test('with nothing pending the cloud is not probed', async () => {
    const r = rig();

    await expect(createSignOutUploads(r.deps).pending(ORIGIN)).resolves.toEqual({
      pending: 0,
      uploading: 0,
      online: false,
    });
    expect(r.probes).toEqual([]);
  });

  test('pending files while the cloud cannot be reached are reported offline', async () => {
    const r = rig();
    r.own(DESIGN, ALICE, 'logo.svg');
    r.online.value = false;

    await expect(createSignOutUploads(r.deps).pending(ORIGIN)).resolves.toMatchObject({
      pending: 1,
      online: false,
    });
  });

  test.each([
    ['keep', 'abandon'],
    ['discard', 'discard'],
  ] as const)(
    '%s ends the uploads of every brain on the origin as its own account with %s, once per brain',
    async (choice, mode) => {
      const r = rig();
      await createSignOutUploads(r.deps).settle(ORIGIN, choice);

      expect(r.ended).toEqual([`${NOTES}|${mode}`, `${DESIGN}|${mode}`]);
    },
  );

  test('a Discard that removed every pending file reports the sign-out complete, and Keep never reports files kept', async () => {
    const r = rig();
    r.own(NOTES, ALICE, 'shot.png');
    r.own(DESIGN, ALICE, 'logo.svg');
    await expect(createSignOutUploads(r.deps).settle(ORIGIN, 'discard')).resolves.toEqual({
      uploadsKept: false,
    });

    r.own(NOTES, ALICE, 'shot.png');
    await expect(createSignOutUploads(r.deps).settle(ORIGIN, 'keep')).resolves.toEqual({
      uploadsKept: false,
    });
  });

  test('a Discard that ended every upload of the departing account reports nothing kept, even though another account still has a file pending in the same brain', async () => {
    const r = rig();
    r.own(NOTES, ALICE, 'mine.png');
    r.own(NOTES, BOB, 'theirs.png');

    await expect(createSignOutUploads(r.deps).settle(ORIGIN, 'discard')).resolves.toEqual({
      uploadsKept: false,
    });

    expect(r.files.get(NOTES)).toEqual([
      { relPath: 'theirs.png', account: stagingAccountOf(NOTES, BOB) },
    ]);
  });

  test('a brain whose uploads could not be ended under Discard is logged with its brain, the rest are still ended, and the sign-out reports the files kept', async () => {
    const r = rig();
    r.own(NOTES, ALICE, 'shot.png');
    r.own(DESIGN, ALICE, 'logo.svg');
    const warnings: Record<string, unknown>[] = [];
    const failure = new Error('the binding could not be saved');
    const uploads = createSignOutUploads({
      ...r.deps,
      endUploads: async (brainUrl, mode) => {
        if (brainUrl === NOTES) throw failure;
        await r.deps.endUploads(brainUrl, mode);
      },
      logger: { warn: (obj) => warnings.push(obj) },
    });
    await expect(uploads.settle(ORIGIN, 'discard')).resolves.toEqual({ uploadsKept: true });

    expect(r.ended).toEqual([`${DESIGN}|discard`]);
    expect(warnings).toEqual([{ projectUrl: NOTES, err: failure }]);
  });

  test('discard is not sent when the cloud cannot be reached at dispatch: the uploads are kept as Keep keeps them and the account is still signed out', async () => {
    const r = rig();
    r.own(NOTES, ALICE, 'shot.png');
    const uploads = createSignOutUploads(r.deps);
    await expect(uploads.pending(ORIGIN)).resolves.toMatchObject({ online: true });

    r.online.value = false;
    await expect(uploads.settle(ORIGIN, 'discard')).resolves.toEqual({ uploadsKept: true });

    expect(r.ended).toEqual([`${NOTES}|abandon`, `${DESIGN}|abandon`]);
    expect(r.probes).toEqual([ORIGIN, ORIGIN]);
  });
});

describe('signOutPendingChoice', () => {
  test('only discard and keep are understood, and anything else keeps the uploads', () => {
    expect(signOutPendingChoice('discard')).toBe('discard');
    expect(signOutPendingChoice('keep')).toBe('keep');
    for (const raw of [undefined, null, 'wait', 'DISCARD', 1, {}]) {
      expect(signOutPendingChoice(raw)).toBe('keep');
    }
  });
});
