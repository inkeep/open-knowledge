import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { pendingFolderBrains, pendingFolderBrainsPath } from './pending-folder-brains.ts';

const record = {
  folder: '/notes/a',
  origin: 'https://cloud.example.com',
  workspaceId: 'workspace-1',
  workspaceAlias: 'team',
  name: 'Notes',
  alias: 'notes',
  idempotencyKey: 'key-1',
  brainId: null,
};

test('saving one pending brain keeps the other records in the file, including ones this version cannot read', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pending-folder-brains-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const unreadable = { folder: '/notes/b', addedLater: true };
  const known = { ...record, folder: '/notes/c', addedLater: 'kept' };
  writeFileSync(
    pendingFolderBrainsPath(dataDir),
    JSON.stringify({ version: 1, records: { '/notes/b': unreadable, '/notes/c': known } }),
  );
  const pending = pendingFolderBrains(dataDir);

  pending.put(record);

  expect(pending.get('/notes/b')).toBeNull();
  expect(pending.get('/notes/c')).toEqual(known);
  expect(pending.get('/notes/a')).toEqual(record);
  expect(JSON.parse(readFileSync(pendingFolderBrainsPath(dataDir), 'utf8')).records).toEqual({
    '/notes/b': unreadable,
    '/notes/c': known,
    '/notes/a': record,
  });
});

test('the workspace a folder upload was put to the user for is kept beside the pending brains, through a record drop and a file an older version wrote', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pending-folder-brains-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const unreadable = { folder: '/notes/b', addedLater: true };
  writeFileSync(
    pendingFolderBrainsPath(dataDir),
    JSON.stringify({ version: 1, records: { '/notes/b': unreadable, '/notes/a': record } }),
  );
  const pending = pendingFolderBrains(dataDir);
  expect(pending.destination('/notes/a')).toBeNull();
  const destination = {
    folder: '/notes/a',
    origin: 'https://cloud.example.com',
    workspaceId: 'workspace-2',
    nameRequired: true,
    asked: 'ask-1',
  };

  pending.setDestination(destination);
  pending.drop('/notes/a');

  const reopened = pendingFolderBrains(dataDir);
  expect(reopened.destination('/notes/a')).toEqual(destination);
  expect(reopened.get('/notes/a')).toBeNull();
  expect(JSON.parse(readFileSync(pendingFolderBrainsPath(dataDir), 'utf8')).records).toEqual({
    '/notes/b': unreadable,
  });

  reopened.put(record);
  reopened.forgetDestination('/notes/a');
  expect(reopened.destination('/notes/a')).toBeNull();
  expect(reopened.get('/notes/a')).toEqual(record);
});
