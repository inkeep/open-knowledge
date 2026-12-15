import { describe, expect, test } from 'vitest';
import { createConversionJournal } from './journal.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

const readable = {
  attemptId: 'attempt-1',
  state: 'converted',
  projectPath: '/work/notes',
  project: {
    kind: 'folder',
    projectDir: '/work/notes',
    contentDir: '/work/notes',
    name: 'Notes',
  },
  projectUrl: `https://cloud.example.com/brains/${BRAIN_ID}`,
  cloudProjectId: BRAIN_ID,
  projectName: 'Notes',
  at: 1,
} as const;

describe('conversion journal', () => {
  test('a conversion an earlier build recorded under the /projects/ address can still be undone from the /brains/ address', () => {
    let text: string | null = JSON.stringify({
      version: 1,
      entries: [
        {
          attemptId: 'attempt-1',
          state: 'converted',
          projectPath: '/work/notes',
          project: {
            kind: 'folder',
            projectDir: '/work/notes',
            contentDir: '/work/notes',
            name: 'Notes',
          },
          projectUrl: `https://cloud.example.com/projects/${BRAIN_ID}`,
          cloudProjectId: BRAIN_ID,
          projectName: 'Notes',
          at: 1,
        },
      ],
    });
    const journal = createConversionJournal({
      read: () => text,
      write: (next) => {
        text = next;
      },
    });

    expect(journal.findConverted(`https://cloud.example.com/brains/${BRAIN_ID}`)).toMatchObject({
      attemptId: 'attempt-1',
      projectUrl: `https://cloud.example.com/brains/${BRAIN_ID}`,
    });
  });

  test('an entry this build cannot read does not hide the others, before or after a write', () => {
    const unreadable = { ...readable, attemptId: 'attempt-2', state: 'paused' };
    let text: string | null = JSON.stringify({ version: 1, entries: [readable, unreadable] });
    const journal = createConversionJournal({
      read: () => text,
      write: (next) => {
        text = next;
      },
    });

    expect(journal.list()).toEqual([readable]);

    const other = {
      ...readable,
      attemptId: 'attempt-3',
      state: 'converting',
      projectUrl: 'https://cloud.example.com/brains/other',
    } as const;
    journal.upsert(other);

    expect(journal.list()).toEqual([readable, other]);
  });

  test('malformed create keys never reach a retry or hide other entries', () => {
    const pending = {
      state: 'creating',
      attemptId: 'attempt-2',
      idempotencyKey: '32612f74-9955-4b21-a50d-9b3505810ae8',
      request: {
        userId: 'owner',
        localBrainId: 'local',
        projectPath: '/work/notes',
        origin: 'https://cloud.example.com',
        workspaceId: 'ws-1',
        name: 'Notes',
        description: '',
        alias: 'notes',
        audience: 'team',
      },
    };
    const journal = createConversionJournal({
      read: () =>
        JSON.stringify({
          version: 1,
          entries: [
            readable,
            pending,
            { ...pending, idempotencyKey: 'a'.repeat(201) },
            { ...pending, idempotencyKey: 'malformed' },
          ],
        }),
      write: () => {},
    });

    expect(journal.pendingCreates()).toEqual([pending]);
    expect(journal.list()).toEqual([readable]);
  });

  test('a journal of another version cannot be mistaken for an empty one', () => {
    const journal = createConversionJournal({
      read: () => JSON.stringify({ version: 2, entries: [readable] }),
      write: () => {},
    });

    expect(() => journal.list()).toThrow();
    expect(() => journal.findConverted(readable.projectUrl)).toThrow();
  });
});
