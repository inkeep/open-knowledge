import { expect, test } from 'vitest';
import {
  folderSyncIdentityHeaders,
  isOfficialDaemonUserAgent,
  readFolderSyncIdentity,
} from './folder-sync-identity.ts';
import { FOLDER_SYNC_IDENTITY_HEADER, folderSyncSocketRefusal } from './folder-sync-refusals.ts';

const BINDING = '0f6c2b8e-4b1d-4c8a-9e2f-1a2b3c4d5e6f';
const INCARNATION = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const PREFIXED_BINDING = 'bnd_01jcx3r7m8e9fq2v5w6yz0abcd';

test('the official daemon is recognized by its user agent prefix, including dev builds', () => {
  expect(isOfficialDaemonUserAgent('ok-daemon/1.42.0')).toBe(true);
  expect(isOfficialDaemonUserAgent('ok-daemon/dev')).toBe(true);
  for (const other of [
    undefined,
    null,
    '',
    'ok-daemon/',
    'ok-daemon',
    'OK-Daemon/1.0.0',
    'Mozilla/5.0 ok-daemon/1.0.0',
    'node',
  ])
    expect(isOfficialDaemonUserAgent(other), String(other)).toBe(false);
});

test('identity headers the daemon sends read back as the same binding incarnation', () => {
  const headers = new Headers(
    folderSyncIdentityHeaders({ bindingId: BINDING, incarnationId: INCARNATION }),
  );
  expect(headers.get(FOLDER_SYNC_IDENTITY_HEADER.protocol)).toBe('1');
  expect(headers.get(FOLDER_SYNC_IDENTITY_HEADER.binding)).toBe(`${BINDING}.${INCARNATION}`);
  expect(readFolderSyncIdentity(headers)).toEqual({
    kind: 'identified',
    identity: { protocol: 1, bindingId: BINDING, incarnationId: INCARNATION },
  });
});

test('a prefixed binding ID reads back with its incarnation', () => {
  const headers = new Headers(
    folderSyncIdentityHeaders({ bindingId: PREFIXED_BINDING, incarnationId: INCARNATION }),
  );
  expect(readFolderSyncIdentity(headers)).toEqual({
    kind: 'identified',
    identity: { protocol: 1, bindingId: PREFIXED_BINDING, incarnationId: INCARNATION },
  });
});

test('an absent, unknown or malformed identity is refused with its reason, never stripped', () => {
  const read = (values: Record<string, string>) => readFolderSyncIdentity(new Headers(values));
  const binding = { [FOLDER_SYNC_IDENTITY_HEADER.binding]: `${BINDING}.${INCARNATION}` };
  expect(read(binding)).toEqual({ kind: 'refused', reason: 'protocol-missing' });
  for (const protocol of ['2', '0', '01', '1.0', 'one', '1, 1'])
    expect(
      read({ ...binding, [FOLDER_SYNC_IDENTITY_HEADER.protocol]: protocol }),
      protocol,
    ).toEqual({ kind: 'refused', reason: 'protocol-unsupported' });
  expect(read({ [FOLDER_SYNC_IDENTITY_HEADER.protocol]: '1' })).toEqual({
    kind: 'refused',
    reason: 'binding-missing',
  });
  for (const value of [
    '',
    BINDING,
    `${BINDING}.`,
    `.${INCARNATION}`,
    `${BINDING}:${INCARNATION}`,
    `${BINDING}.${INCARNATION}.${INCARNATION}`,
  ])
    expect(
      read({
        [FOLDER_SYNC_IDENTITY_HEADER.protocol]: '1',
        [FOLDER_SYNC_IDENTITY_HEADER.binding]: value,
      }),
      value,
    ).toEqual({ kind: 'refused', reason: 'binding-malformed' });
});

test('a socket refusal tells a client to update apart from a binding it must register again', () => {
  expect(folderSyncSocketRefusal('protocol-missing')).toEqual({
    close: 'upgrade-required',
    code: 4426,
    reason: 'upgrade-required:protocol-missing',
  });
  expect(folderSyncSocketRefusal('binding-malformed')).toEqual({
    close: 'upgrade-required',
    code: 4426,
    reason: 'upgrade-required:binding-malformed',
  });
  for (const refusal of ['binding-not-found', 'binding-revoked', 'stale-incarnation'] as const)
    expect(folderSyncSocketRefusal(refusal)).toEqual({
      close: 'binding-not-current',
      code: 4409,
      reason: `binding-not-current:${refusal}`,
    });
});
