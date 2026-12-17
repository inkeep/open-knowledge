import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { fileStatus, fileStatusMark } from './file-status';

test('a pending file operation takes precedence over retrying, waiting and the listed upload', () => {
  const uploading = { listing: 'uploading' } as const;
  const waiting = { ...uploading, waiting: true };
  const retrying = { ...waiting, retrying: true };
  const daemon = {
    kind: 'status',
    relPath: 'renamed.pdf',
    root: 'folder',
    status: { kind: 'pending-rename', from: 'original.pdf' },
  } as const satisfies CloudAssetStatusEntry;
  expect(fileStatus({ ...retrying, daemon }).map((state) => state.kind)).toEqual([
    'pending-rename',
  ]);
  expect(fileStatus(retrying)).toEqual([{ kind: 'retrying' }]);
  expect(fileStatus(waiting)).toEqual([{ kind: 'waiting-for-connection' }]);
  expect(fileStatus(uploading)).toEqual([{ kind: 'uploading' }]);
});

test('failures precede active work, which precedes waiting and offline availability', () => {
  const offline = { notSaved: true };
  const busy = { ...offline, busy: true };
  expect(fileStatus({})).toEqual([]);
  expect(fileStatus(offline)).toEqual([{ kind: 'not-saved' }]);
  expect(fileStatus(busy)).toEqual([{ kind: 'busy' }, { kind: 'not-saved' }]);
  expect(fileStatus({ ...busy, listing: 'incomplete' })).toEqual([
    { kind: 'unfinished' },
    { kind: 'busy' },
  ]);
  expect(fileStatus({ ...busy, waiting: true })).toEqual([
    { kind: 'busy' },
    { kind: 'waiting-for-connection' },
  ]);
});

test('an interrupted upload and a held file are red, working files spin and waiting files are neutral', () => {
  const target = { root: 'staging', relPath: 'notes/diagram.png' } as const;
  const held = { kind: 'held', reason: 'name-refused' } as const;
  expect(fileStatus({ daemon: { ...target, kind: 'status', status: held } })).toEqual([
    { kind: 'failed', ...target, reason: 'name-refused' },
  ]);
  expect(fileStatusMark('failed')).toBe('red');
  expect(fileStatusMark('unfinished')).toBe('red');
  for (const [cause, kind, mark] of [
    ['rate-limited', 'retrying', 'spinner'],
    ['storage-full', 'storage-full', 'gray'],
    ['storage-quota', 'storage-quota', 'gray'],
    ['cloud-outdated', 'cloud-outdated', 'gray'],
    ['unverified', 'unverified', 'gray'],
  ] as const) {
    expect(
      fileStatus({ daemon: { ...target, kind: 'status', status: { kind: 'leg-paused', cause } } }),
    ).toEqual([{ kind }]);
    expect(fileStatusMark(kind)).toBe(mark);
  }
  expect(fileStatusMark('uploading')).toBe('spinner');
  expect(fileStatusMark('pending-rename')).toBe('gray');
  expect(fileStatusMark('pending-delete')).toBe('gray');
});
