import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  settleSingleFileSession,
  singleFileSessionKeepReason,
  singleFileSessionSettled,
} from './single-file-session.ts';

let session: string;
beforeEach(() => {
  session = mkdtempSync(join(tmpdir(), 'ok-single-file-settle-'));
});
afterEach(() => {
  rmSync(session, { recursive: true, force: true });
});

let log: { warn: ReturnType<typeof vi.fn> };
beforeEach(() => {
  log = { warn: vi.fn() };
});

test('a session whose edits reached the file records that and leaves nothing keeping its folder', async () => {
  await expect(settleSingleFileSession(async () => true, session, log)).resolves.toBe(true);
  expect(singleFileSessionSettled(session)).toBe(true);
  expect(singleFileSessionKeepReason(session)).toBeUndefined();
  expect(log.warn).not.toHaveBeenCalled();
});

test('a session that ran out of settle budget keeps its folder and says why', async () => {
  await expect(settleSingleFileSession(async () => false, session, log)).resolves.toBe(false);
  expect(singleFileSessionSettled(session)).toBe(false);
  expect(singleFileSessionKeepReason(session)).toContain('never recorded');
});

test('a settle that throws is logged with its error and keeps the folder', async () => {
  const failure = new Error('projection refused');
  await expect(
    settleSingleFileSession(
      async () => {
        throw failure;
      },
      session,
      log,
    ),
  ).resolves.toBe(false);
  expect(singleFileSessionSettled(session)).toBe(false);
  expect(singleFileSessionKeepReason(session)).toBeDefined();
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({ err: failure, sessionDir: session }),
    expect.stringContaining('threw'),
  );
});

test('a settle that cannot be recorded keeps the folder rather than failing open', async () => {
  rmSync(session, { recursive: true, force: true });
  await expect(settleSingleFileSession(async () => true, session, log)).resolves.toBe(false);
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({ sessionDir: session }),
    expect.stringContaining('receipt could not be written'),
  );
});

test('a session folder that is already gone needs no keep reason', () => {
  rmSync(session, { recursive: true, force: true });
  expect(singleFileSessionKeepReason(session, { file: 'notes.md' })).toBeUndefined();
});

test('an unreadable session folder counts as kept rather than as absent', () => {
  const notADirectory = `${session}-file`;
  writeFileSync(notADirectory, '');
  try {
    expect(
      singleFileSessionKeepReason(join(notADirectory, 'session'), { file: 'notes.md' }),
    ).toContain('never recorded');
  } finally {
    rmSync(notADirectory, { force: true });
  }
});

test('the keep reason names the session folder and the file it was holding', () => {
  expect(singleFileSessionKeepReason(session, { file: 'notes.md' })).toContain('notes.md');
  expect(singleFileSessionKeepReason(session, { file: 'notes.md' })).toContain(session);
});

test('an unconfirmed folder does not promise that a database or unsaved edits exist', () => {
  expect(readdirSync(session)).toEqual([]);
  const reason = singleFileSessionKeepReason(session, { file: 'notes.md' });
  expect(reason).toContain('may contain session state');
  expect(reason).not.toContain('holds the session database with those edits');
});
