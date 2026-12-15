import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { describe, expect, test } from 'vitest';
import { contributorIconKind } from './TimelinePanel.tsx';

function person(userId: string, name: string): User {
  return { userId, name, image: null, email: '' };
}

function credit(createdBy: User | null, actorName: string | null): WriterCredit {
  return { createdBy, actor: actorName === null ? null : { name: actorName } };
}

describe('contributorIconKind', () => {
  test('the OpenKnowledge service is not a person', () => {
    expect(contributorIconKind(credit(null, 'OpenKnowledge'))).toBe('upstream');
  });

  test('an outside file edit is known by its File System label', () => {
    expect(contributorIconKind(credit(null, 'File System'))).toBe('file-system');
  });

  test('a member whose display name is File System is a person, not an outside change', () => {
    expect(contributorIconKind(credit(person('usr_abcdefghijkl', 'File System'), null))).toBe(
      'person',
    );
  });

  test('software writing for a person, or an agent no person is credited for, is an agent', () => {
    expect(contributorIconKind(credit(person('usr_ada', 'Ada'), 'claude-code'))).toBe('agent');
    expect(contributorIconKind(credit(null, 'Agent'))).toBe('agent');
  });

  test('a human, an unnamed member or an imported writer label falls back to a person', () => {
    expect(contributorIconKind(credit(person('principal-7f3a', 'Serafin Garcia'), null))).toBe(
      'person',
    );
    expect(contributorIconKind(credit(person('usr_x', ''), null))).toBe('person');
    expect(contributorIconKind(credit(null, 'Git author (imported)'))).toBe('person');
  });
});
