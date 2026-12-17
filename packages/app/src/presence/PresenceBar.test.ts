import { describe, expect, test } from 'vitest';
import { ANIMAL_ICON_NAMES, pickHumanAvatarKind } from './HumanAvatarFace';
import {
  humanParticipantKey,
  MAX_PRESENCE_SLOTS,
  splitVisibleParticipants,
  WRITING_PULSE_MIN_MS,
} from './PresenceBar';
import type { HumanParticipant } from './participant-model.ts';

function human(clientId: number, principalId?: string): HumanParticipant {
  return {
    kind: 'human',
    clientId,
    user: {
      type: 'human',
      name: 'Sam',
      color: '#2563eb',
      tabId: `tab-${clientId}`,
      principalId,
    },
    mode: 'wysiwyg',
    tabCount: 1,
    currentDoc: 'one.md',
    lastActiveAt: 100,
  };
}

describe('humanParticipantKey', () => {
  test('keeps one person avatar mounted when the representative connection changes', () => {
    expect(humanParticipantKey(human(10, 'principal-sam'))).toBe(
      humanParticipantKey(human(20, 'principal-sam')),
    );
  });

  test('keeps anonymous connections distinct', () => {
    expect(humanParticipantKey(human(10))).not.toBe(humanParticipantKey(human(20)));
  });
});

describe('splitVisibleParticipants', () => {
  const people = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

  test.each([1, MAX_PRESENCE_SLOTS])('shows all %i participants when they fit', (n) => {
    expect(splitVisibleParticipants(people(n))).toEqual({ visible: people(n), remainder: [] });
  });

  test('never spends a slot on an overflow chip that stands for one person', () => {
    for (let n = MAX_PRESENCE_SLOTS + 1; n <= MAX_PRESENCE_SLOTS + 4; n++) {
      const { visible, remainder } = splitVisibleParticipants(people(n));
      expect(visible.length + 1).toBe(MAX_PRESENCE_SLOTS);
      expect(remainder.length).toBeGreaterThanOrEqual(2);
      expect([...visible, ...remainder]).toEqual(people(n));
    }
  });
});

describe('WRITING_PULSE_MIN_MS', () => {
  test('is at least 500ms — below this, animate-pulse barely starts', () => {
    expect(WRITING_PULSE_MIN_MS).toBeGreaterThanOrEqual(500);
  });

  test('is at most 2000ms — beyond this, pulse lingers into the next write and feels laggy', () => {
    expect(WRITING_PULSE_MIN_MS).toBeLessThanOrEqual(2000);
  });

  test('is not set to a value that exactly matches AGENT_PRESENCE_STALE_MS', () => {
    expect(WRITING_PULSE_MIN_MS).not.toBe(5_000);
  });
});

describe('pickHumanAvatarKind', () => {
  test('git-config user (principalId set) always renders initials, even when name matches an animal', () => {
    const result = pickHumanAvatarKind({ name: 'John Bird', principalId: 'principal-jb' });
    expect(result).toEqual({ kind: 'initials' });
  });

  test('git-config user with empty-string principalId is treated as ineligible (renders animal if name matches)', () => {
    const result = pickHumanAvatarKind({ name: 'Curious Bird', principalId: '' });
    expect(result).toEqual({ kind: 'animal', animal: 'Bird' });
  });

  test('synthesized fallback name with second word matching an animal key renders that animal', () => {
    const result = pickHumanAvatarKind({ name: 'Curious Squirrel' });
    expect(result).toEqual({ kind: 'animal', animal: 'Squirrel' });
  });

  test('synthesized fallback name whose second word does not match falls back to initials', () => {
    const result = pickHumanAvatarKind({ name: 'Curious Phoenix' });
    expect(result).toEqual({ kind: 'initials' });
  });

  test('single-word name without principalId falls back to initials', () => {
    const result = pickHumanAvatarKind({ name: 'Solo' });
    expect(result).toEqual({ kind: 'initials' });
  });

  test('empty name returns initials (computeInitials handles the rendering)', () => {
    const result = pickHumanAvatarKind({ name: '' });
    expect(result).toEqual({ kind: 'initials' });
  });

  test('ANIMAL_ICON_NAMES is non-empty and contains the canonical animal-fallback set', () => {
    expect(ANIMAL_ICON_NAMES.length).toBeGreaterThan(0);
    expect(ANIMAL_ICON_NAMES).toContain('Bird');
    expect(ANIMAL_ICON_NAMES).toContain('Squirrel');
  });
});
