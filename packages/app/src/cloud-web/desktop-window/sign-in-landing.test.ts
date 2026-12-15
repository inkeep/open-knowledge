import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { CloudBrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { signInLanding } from './sign-in-landing';

const NOTES: LocalListedBrain = {
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  name: 'Notes',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Users/ada/Documents/Notes',
  availability: { kind: 'available' },
};

const SYNCED_FOLDER_NEEDS_SIGN_IN: ThisMacArrival = {
  kind: 'folder-needs-sign-in',
  folder: '/Users/ada/Atlas',
  brain: CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: 'https://cloud.example',
    id: '0195ca00-0000-7000-8000-000000000001',
    brainId: '0195ca00-0000-7000-8000-000000000001',
  }),
};

describe('where a window goes after a sign-in that started on This Mac', () => {
  test('with no brains on this computer it goes where a new window opens', () => {
    expect(signInLanding([], undefined, false)).toEqual({ kind: 'where-a-new-window-opens' });
  });

  test('with brains on this computer it stays where it was', () => {
    expect(signInLanding([NOTES], undefined, false)).toEqual({ kind: 'stay' });
  });

  test("before this computer's list has answered it stays where it was", () => {
    expect(signInLanding(undefined, undefined, false)).toEqual({ kind: 'stay' });
  });

  test("a sign-in asked for by the notice for a synced folder goes to that folder's Cloud brain, with or without brains on this computer", () => {
    for (const listed of [[], [NOTES], undefined]) {
      expect(signInLanding(listed, SYNCED_FOLDER_NEEDS_SIGN_IN, false)).toEqual({
        kind: 'cloud-brain',
        brain: SYNCED_FOLDER_NEEDS_SIGN_IN.brain,
      });
    }
  });

  test('a notice that asks for no sign-in does not keep the window', () => {
    expect(
      signInLanding([], { kind: 'folder-not-a-brain', folder: '/Users/ada/Atlas' }, false),
    ).toEqual({ kind: 'where-a-new-window-opens' });
  });

  test('a sign-in from a Cloud brain known only by its identity stays there, so the brain opens', () => {
    expect(signInLanding([], undefined, true)).toEqual({ kind: 'stay' });
  });
});
