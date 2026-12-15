import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import { CustodyStore } from '../custody-store.ts';
import { decodeFsIdentity, type FsIdentityProbe } from '../fs-identity.ts';
import { createDaemonLogger } from '../logger.ts';
import { relocateFolderCustody } from './folder-relocation.ts';
import { locateFolder, recordedRoot, sameOriginalFolder } from './recorded-folder.ts';

const replug = vi.hoisted(() => ({ deviceShift: 0n, volume: null as string | null }));

vi.mock('../fs-identity.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-identity.ts')>();
  const replugged = (probe: FsIdentityProbe): FsIdentityProbe =>
    probe.kind !== 'present'
      ? probe
      : {
          ...probe,
          identity: {
            ...probe.identity,
            dev: String(BigInt(probe.identity.dev) + replug.deviceShift),
            ...(replug.volume === null || probe.identity.volume === undefined
              ? {}
              : { volume: replug.volume }),
          },
        };
  return {
    ...actual,
    probeFsIdentity: (absPath: string) => replugged(actual.probeFsIdentity(absPath)),
    probeRootIdentity: (absPath: string) => {
      const probe = actual.probeRootIdentity(absPath);
      if (replug.volume !== null) {
        expect(probe).toMatchObject({
          kind: 'present',
          identity: { birth: expect.any(String), volume: expect.any(String) },
        });
      }
      return replugged(probe);
    },
  };
});

const silent = createDaemonLogger('replugged-folder-test', { level: 'silent' });
const identity = {
  serverUrl: 'https://cloud.test/brains/b1',
  workspaceId: 'b1',
  principalId: 'u1',
};

let base: string;
let folder: string;
let stateDir: string;

beforeEach(() => {
  replug.deviceShift = 0n;
  replug.volume = null;
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-replugged-folder-')));
  folder = join(base, 'notes');
  stateDir = join(base, 'state');
  mkdirSync(folder);
  mkdirSync(stateDir);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function recordedDevice(): string | undefined {
  return recordedRoot(stateDir, identity.workspaceId)?.identity.dev;
}

test.skipIf(process.platform !== 'darwin')(
  'a drive that comes back at the same mount point under another device number is the same folder: Check again reconnects it and Locate links it there',
  () => {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    const first = decodeFsIdentity(
      custody.safetyFor(identity.workspaceId).read()?.rootIdentity ?? '',
    );
    expect(first?.volume).toMatch(/^[0-9a-f-]{36}$/);

    renameSync(folder, join(base, 'ejected'));
    expect(gate.checkRoot()).toBe('held');
    expect(gate.holds()).toEqual(['root-missing']);
    renameSync(join(base, 'ejected'), folder);
    replug.deviceShift = 4n;
    expect(gate.checkRoot()).toBe('held');

    expect(
      gate.reconnectRoot({ bindingId: gate.bindingId ?? '', generation: gate.generation }),
    ).toMatchObject({ ok: true, status: { holds: [] } });
    expect(recordedDevice()).toBe(String(BigInt(first?.dev ?? '0') + 4n));
    expect(gate.checkRoot()).toBe('intact');
    replug.deviceShift = 6n;
    expect(gate.checkRoot()).toBe('intact');
    expect(gate.holds()).toEqual([]);
    expect(recordedDevice()).toBe(String(BigInt(first?.dev ?? '0') + 6n));
    gate.dispose();
    custody.close();

    replug.deviceShift = 8n;
    const found = locateFolder(folder);
    const recorded = recordedRoot(stateDir, identity.workspaceId);
    expect(found !== null && recorded !== null && sameOriginalFolder(recorded, found)).toBe(true);
    expect(
      relocateFolderCustody({
        fromStateDir: stateDir,
        toStateDir: stateDir,
        workspaceId: identity.workspaceId,
        folder,
      }),
    ).toMatchObject({ kind: 'relocated' });
    expect(recordedDevice()).toBe(String(BigInt(first?.dev ?? '0') + 8n));
  },
);

test.skipIf(process.platform !== 'darwin')(
  'another volume under another device number at the same mount point is still a different folder',
  () => {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor(identity.workspaceId),
      folder,
      identity,
      logger: silent,
    });
    expect(recordedRoot(stateDir, identity.workspaceId)).toMatchObject({
      identity: { birth: expect.any(String), volume: expect.any(String) },
    });

    renameSync(folder, join(base, 'ejected'));
    expect(gate.checkRoot()).toBe('held');
    renameSync(join(base, 'ejected'), folder);
    replug.deviceShift = 4n;
    replug.volume = 'c0d6148d-8a1e-43e1-a242-9a2c9fc6cfd4';

    expect(
      gate.reconnectRoot({ bindingId: gate.bindingId ?? '', generation: gate.generation }),
    ).toMatchObject({ ok: false, reason: 'identity-changed' });
    expect(gate.holds()).toEqual(['root-missing']);
    gate.dispose();
    custody.close();
    expect(
      relocateFolderCustody({
        fromStateDir: stateDir,
        toStateDir: stateDir,
        workspaceId: identity.workspaceId,
        folder,
      }),
    ).toEqual({ kind: 'not-original' });
  },
);
