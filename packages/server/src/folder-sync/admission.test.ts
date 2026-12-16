import { folderSyncIdentityHeaders } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { expect, onTestFinished, test } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { FolderSyncBindingRecord, FolderSyncStore } from '../storage/folder-sync-store.ts';
import {
  boundFolderEvidence,
  createFolderSyncAdmission,
  type FolderSyncAdmission,
  type FolderSyncBindingReader,
  type FolderSyncConnectionEvidence,
  type FolderSyncEnforcement,
  isFolderSyncConnectionRecord,
  observeFolderSyncRevocations,
  parseFolderSyncEnforcement,
} from './admission.ts';

const OWNER = 'owner-user';
const ACTIVE = '0f6c2b8e-4b1d-4c8a-9e2f-1a2b3c4d5e6f';
const REVOKED = '1f6c2b8e-4b1d-4c8a-9e2f-1a2b3c4d5e6f';
const INCARNATION = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const OLD_INCARNATION = 'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const DAEMON = { 'user-agent': 'ok-daemon/1.42.0' };
const SYNC_CLIENT = 'ok-desktop';
const SYNC_CLIENTS = new Set([SYNC_CLIENT]);
const SYNC_CLIENT_BEARER = {
  principalId: OWNER,
  clientId: SYNC_CLIENT,
  effectiveActor: 'principal' as const,
};

function binding(
  bindingId: string,
  status: FolderSyncBindingRecord['status'],
  incarnationId: string,
): FolderSyncBindingRecord {
  return {
    bindingId,
    clientBindingId: `client-${bindingId}`,
    incarnationId,
    protocol: 1,
    status,
  };
}

function bindings(): FolderSyncBindingReader & { reads: number } {
  const records = new Map([
    [ACTIVE, binding(ACTIVE, 'active', INCARNATION)],
    [REVOKED, binding(REVOKED, 'revoked', OLD_INCARNATION)],
  ]);
  const reader = {
    reads: 0,
    async readBinding({ principalId, bindingId }: { principalId: string; bindingId: string }) {
      reader.reads += 1;
      return principalId === OWNER ? records.get(bindingId) : undefined;
    },
  };
  return reader;
}

const identified = (bindingId: string, incarnationId = INCARNATION) =>
  new Headers({ ...DAEMON, ...folderSyncIdentityHeaders({ bindingId, incarnationId }) });

const valid: FolderSyncConnectionEvidence = {
  purpose: 'daemon-folder-sync',
  protocol: 1,
  bindingId: ACTIVE,
  incarnationId: INCARNATION,
};

test('only a daemon carrying the calling account’s current binding speaks for a bound folder, whatever the enforcement', async () => {
  for (const enforcement of ['off', 'enforce'] as const) {
    const admission = createFolderSyncAdmission({
      enforcement,
      bindings: bindings(),
      syncClients: SYNC_CLIENTS,
    });
    const speaks = (headers: Headers, ...principal: [string | undefined] | []) =>
      boundFolderEvidence(admission, headers, {
        principalId: principal.length === 0 ? OWNER : principal[0],
        clientId: SYNC_CLIENT,
        effectiveActor: 'principal',
      });
    expect(await speaks(identified(ACTIVE)), enforcement).toEqual(valid);
    expect(await speaks(identified(ACTIVE), 'foreign-user'), enforcement).not.toMatchObject({
      purpose: 'daemon-folder-sync',
    });
    expect(await speaks(identified(ACTIVE), undefined), enforcement).not.toMatchObject({
      purpose: 'daemon-folder-sync',
    });
    expect(await speaks(identified(ACTIVE, OLD_INCARNATION)), enforcement).not.toMatchObject({
      purpose: 'daemon-folder-sync',
    });
    expect(await speaks(identified(REVOKED, OLD_INCARNATION)), enforcement).not.toMatchObject({
      purpose: 'daemon-folder-sync',
    });
    expect(await speaks(new Headers(DAEMON)), enforcement).not.toMatchObject({
      purpose: 'daemon-folder-sync',
    });
    expect(
      await speaks(
        new Headers({
          'user-agent': 'Mozilla/5.0',
          ...folderSyncIdentityHeaders({ bindingId: ACTIVE, incarnationId: INCARNATION }),
        }),
      ),
      enforcement,
    ).not.toMatchObject({ purpose: 'daemon-folder-sync' });
  }
  expect(
    await boundFolderEvidence(undefined, identified(ACTIVE), SYNC_CLIENT_BEARER),
  ).not.toMatchObject({ purpose: 'daemon-folder-sync' });
});

test('a current folder-sync identity speaks for a bound folder only on a bearer the sync client holds', async () => {
  const admission = createFolderSyncAdmission({ bindings: bindings(), syncClients: SYNC_CLIENTS });
  const speaks = (credential: Parameters<typeof boundFolderEvidence>[2]) =>
    boundFolderEvidence(admission, identified(ACTIVE), credential);

  expect(await speaks(SYNC_CLIENT_BEARER)).toEqual(valid);
  expect(
    await speaks({ principalId: OWNER, clientId: 'ok-cli', effectiveActor: 'principal' }),
  ).not.toMatchObject({ purpose: 'daemon-folder-sync' });
  expect(
    await speaks({
      principalId: OWNER,
      clientId: 'third-party-tool',
      effectiveActor: 'principal',
    }),
  ).not.toMatchObject({ purpose: 'daemon-folder-sync' });
  expect(await speaks({ principalId: OWNER, effectiveActor: 'principal' })).not.toMatchObject({
    purpose: 'daemon-folder-sync',
  });
  expect(await speaks({ ...SYNC_CLIENT_BEARER, sessionId: 'browser-session' })).not.toMatchObject({
    purpose: 'daemon-folder-sync',
  });
  expect(await speaks({ ...SYNC_CLIENT_BEARER, effectiveActor: 'agent' })).not.toMatchObject({
    purpose: 'daemon-folder-sync',
  });
  expect(
    await boundFolderEvidence(
      createFolderSyncAdmission({ bindings: bindings() }),
      identified(ACTIVE),
      SYNC_CLIENT_BEARER,
    ),
  ).not.toMatchObject({ purpose: 'daemon-folder-sync' });

  expect(
    await boundFolderEvidence(admission, identified(ACTIVE), {
      principalId: OWNER,
      clientId: 'ok-cli',
      effectiveActor: 'principal',
    }),
  ).toEqual({ purpose: 'other' });
  expect(await boundFolderEvidence(admission, identified(ACTIVE), SYNC_CLIENT_BEARER)).toEqual(
    valid,
  );
  expect(
    await boundFolderEvidence(admission, identified(ACTIVE, OLD_INCARNATION), SYNC_CLIENT_BEARER),
  ).toEqual({ purpose: 'daemon-legacy', reason: 'stale-incarnation' });
});

test('a structural imitation of folder-sync admission cannot mint bound-folder evidence', async () => {
  const imitation = {
    syncClients: SYNC_CLIENTS,
    classify: async () => valid,
  };

  expect(
    await boundFolderEvidence(
      imitation as unknown as FolderSyncAdmission,
      identified(ACTIVE),
      SYNC_CLIENT_BEARER,
    ),
  ).toEqual({ purpose: 'other' });
});

test('traffic is classified by the daemon user agent and its identity is checked against the binding record', async () => {
  const admission = createFolderSyncAdmission({ enforcement: 'enforce', bindings: bindings() });
  expect(await admission.classify(new Headers({ 'user-agent': 'Mozilla/5.0' }), OWNER)).toEqual({
    purpose: 'other',
  });
  expect(
    await admission.classify(
      new Headers({
        'user-agent': 'Mozilla/5.0',
        ...folderSyncIdentityHeaders({ bindingId: ACTIVE, incarnationId: INCARNATION }),
      }),
      OWNER,
    ),
  ).toEqual({ purpose: 'other' });
  expect(await admission.classify(new Headers(DAEMON), OWNER)).toEqual({
    purpose: 'daemon-legacy',
    reason: 'protocol-missing',
  });
  expect(await admission.classify(identified(ACTIVE), OWNER)).toEqual(valid);
  expect(await admission.classify(identified(ACTIVE), 'foreign-user')).toEqual({
    purpose: 'daemon-legacy',
    reason: 'binding-not-found',
  });
  expect(await admission.classify(identified(ACTIVE), undefined)).toEqual({
    purpose: 'daemon-legacy',
    reason: 'binding-not-found',
  });
  expect(await admission.classify(identified(REVOKED, OLD_INCARNATION), OWNER)).toEqual({
    purpose: 'daemon-legacy',
    reason: 'binding-revoked',
  });
  expect(await admission.classify(identified(ACTIVE, OLD_INCARNATION), OWNER)).toEqual({
    purpose: 'daemon-legacy',
    reason: 'stale-incarnation',
  });
});

test('enforcement refuses legacy daemons everywhere and current daemons on the legacy path and publication routes', () => {
  const enforced = createFolderSyncAdmission({ enforcement: 'enforce' });
  const off = createFolderSyncAdmission({ enforcement: 'off' });
  const surfaces = ['document-socket', 'legacy-path', 'asset-publication', 'asset-links'] as const;
  const legacy: FolderSyncConnectionEvidence = {
    purpose: 'daemon-legacy',
    reason: 'stale-incarnation',
  };
  for (const surface of surfaces) {
    expect(enforced.refusal({ purpose: 'other' }, surface)).toBe(undefined);
    expect(enforced.refusal(legacy, surface)).toBe('stale-incarnation');
    expect(enforced.refusal({ purpose: 'unverified' }, surface)).toBe('evidence-missing');
    expect(enforced.refusal(valid, surface)).toBe(
      surface === 'legacy-path' || surface === 'asset-publication'
        ? 'operation-required'
        : undefined,
    );
    for (const evidence of [{ purpose: 'other' } as const, legacy, valid])
      expect(off.refusal(evidence, surface)).toBe(undefined);
  }
});

test('staging bytes is open to a current daemon only for an upload of its own binding', async () => {
  const reader = bindings();
  const enforced = createFolderSyncAdmission({ enforcement: 'enforce', bindings: reader });
  const off = createFolderSyncAdmission({ enforcement: 'off', bindings: reader });
  const own = { bindingId: ACTIVE };
  expect(await enforced.admitStaging(identified(ACTIVE), OWNER, own)).toBe(undefined);
  expect(await enforced.admitStaging(identified(ACTIVE), OWNER, { bindingId: REVOKED })).toBe(
    'operation-required',
  );
  expect(await enforced.admitStaging(identified(ACTIVE), OWNER, undefined)).toBe(
    'operation-required',
  );
  expect(await enforced.admitStaging(new Headers(DAEMON), OWNER, own)).toBe('protocol-missing');
  expect(await enforced.admitStaging(identified(ACTIVE, OLD_INCARNATION), OWNER, own)).toBe(
    'stale-incarnation',
  );
  expect(
    await enforced.admitStaging(new Headers({ 'user-agent': 'Mozilla/5.0' }), OWNER, undefined),
  ).toBe(undefined);
  expect(await off.admitStaging(new Headers(DAEMON), OWNER, undefined)).toBe(undefined);
});

test('an HTTP request is checked only when enforcement is on and the caller is the daemon', async () => {
  const reader = bindings();
  const off = createFolderSyncAdmission({ enforcement: 'off', bindings: reader });
  expect(await off.admitRequest(identified(REVOKED, OLD_INCARNATION), OWNER, 'asset-links')).toBe(
    undefined,
  );
  const enforced = createFolderSyncAdmission({ enforcement: 'enforce', bindings: reader });
  expect(
    await enforced.admitRequest(new Headers({ 'user-agent': 'Mozilla/5.0' }), OWNER, 'legacy-path'),
  ).toBe(undefined);
  expect(reader.reads).toBe(0);
  expect(await enforced.admitRequest(identified(ACTIVE), OWNER, 'asset-links')).toBe(undefined);
  expect(await enforced.admitRequest(identified(ACTIVE), OWNER, 'legacy-path')).toBe(
    'operation-required',
  );
  expect(await enforced.admitRequest(new Headers(DAEMON), OWNER, 'asset-publication')).toBe(
    'protocol-missing',
  );
  expect(reader.reads).toBe(2);
});

test('a restored connection resumes, reconnects or is refused by what it was admitted as and is now', async () => {
  const at = (enforcement: FolderSyncEnforcement) =>
    createFolderSyncAdmission({ enforcement, bindings: bindings() });
  const legacy = { purpose: 'daemon-legacy', reason: 'protocol-missing' } as const;
  const revoked = { ...valid, bindingId: REVOKED, incarnationId: OLD_INCARNATION };
  expect(await at('enforce').restore(undefined, OWNER)).toEqual({ outcome: 'reconnect' });
  expect(await at('off').restore(undefined, OWNER)).toEqual({
    outcome: 'resume',
    evidence: { purpose: 'unverified' },
  });
  expect(
    await at('enforce').restore({ enforcement: 'off', evidence: { purpose: 'other' } }, OWNER),
  ).toEqual({ outcome: 'resume', evidence: { purpose: 'other' } });
  expect(await at('enforce').restore({ enforcement: 'enforce', evidence: valid }, OWNER)).toEqual({
    outcome: 'resume',
    evidence: valid,
  });
  expect(await at('enforce').restore({ enforcement: 'enforce', evidence: revoked }, OWNER)).toEqual(
    {
      outcome: 'refused',
      refusal: 'binding-revoked',
    },
  );
  expect(await at('enforce').restore({ enforcement: 'off', evidence: legacy }, OWNER)).toEqual({
    outcome: 'refused',
    refusal: 'protocol-missing',
  });
  expect(await at('enforce').restore({ enforcement: 'enforce', evidence: legacy }, OWNER)).toEqual({
    outcome: 'resume',
    evidence: legacy,
  });
  expect(await at('off').restore({ enforcement: 'enforce', evidence: revoked }, OWNER)).toEqual({
    outcome: 'resume',
    evidence: { purpose: 'daemon-legacy', reason: 'binding-revoked' },
  });
});

test('a successful binding replacement advances the revision open connections recheck against', async () => {
  const admission = createFolderSyncAdmission({ enforcement: 'enforce' });
  let answer: Awaited<ReturnType<FolderSyncStore['replaceBinding']>> = {
    ok: false,
    reason: 'replacement-conflict',
  };
  const store = observeFolderSyncRevocations(
    { replaceBinding: async () => answer } as unknown as FolderSyncStore,
    admission,
  );
  const replacement = {
    principalId: OWNER,
    bindingId: ACTIVE,
    expectedIncarnationId: INCARNATION,
    clientBindingId: 'next',
  };
  await store.replaceBinding(replacement);
  expect(admission.revision()).toBe(0);
  const record = binding(ACTIVE, 'active', INCARNATION);
  answer = { ok: true, replaced: record, binding: record };
  await store.replaceBinding(replacement);
  expect(admission.revision()).toBe(1);
});

test('an unrecognized enforcement value leaves enforcement off and is reported, unlike off, enforce or unset', () => {
  const warned: unknown[] = [];
  const previous = setRuntimeLoggerFactory(() => ({
    error: () => {},
    warn: (data) => warned.push(data),
    info: () => {},
    debug: () => {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  expect(parseFolderSyncEnforcement('enforce')).toBe('enforce');
  expect(parseFolderSyncEnforcement(' enforce ')).toBe('enforce');
  expect(parseFolderSyncEnforcement('off')).toBe('off');
  expect(parseFolderSyncEnforcement('')).toBe('off');
  expect(parseFolderSyncEnforcement(undefined)).toBe('off');
  expect(warned).toEqual([]);
  expect(parseFolderSyncEnforcement('Enforce')).toBe('off');
  expect(warned).toEqual([{ event: 'folder-sync.enforcement.unrecognized' }]);
});

test('a kept connection record names its binding by either id form, and its incarnation only as a UUID', () => {
  const kept = (bindingId: string, incarnationId = INCARNATION) =>
    isFolderSyncConnectionRecord({
      enforcement: 'enforce',
      evidence: { ...valid, bindingId, incarnationId },
    });
  expect(kept(ACTIVE)).toBe(true);
  expect(kept(resourceIdFromUuid('folderSyncBinding', ACTIVE))).toBe(true);
  expect(kept(ACTIVE, resourceIdFromUuid('folderSyncBinding', INCARNATION))).toBe(false);
});
