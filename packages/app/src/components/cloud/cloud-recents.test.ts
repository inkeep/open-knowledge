import { describe, expect, test } from 'vitest';
import type { DesktopRecentBrainEntry } from '@/lib/desktop-bridge-types';
import { cloudRecentOf, recentEntryKey } from './cloud-recents';

const BRAIN_URL = 'https://ok.example.com/projects/11111111-2222-4333-8444-555555555555';

function entry(fields: Record<string, unknown>): DesktopRecentBrainEntry {
  return {
    path: '',
    name: '',
    lastOpenedAt: '2026-09-15T00:00:00.000Z',
    ...fields,
  } as DesktopRecentBrainEntry;
}

describe('cloudRecentOf', () => {
  test('reads a cloud recent entry', () => {
    expect(
      cloudRecentOf(entry({ kind: 'cloud', projectUrl: BRAIN_URL, name: 'Team notes' })),
    ).toEqual({ projectUrl: BRAIN_URL, name: 'Team notes' });
  });

  test('falls back to the brain URL when the entry carries no name', () => {
    expect(cloudRecentOf(entry({ kind: 'cloud', projectUrl: BRAIN_URL, name: '' }))).toEqual({
      projectUrl: BRAIN_URL,
      name: BRAIN_URL,
    });
  });

  test('ignores a local entry', () => {
    expect(cloudRecentOf(entry({ path: '/projects/notes', name: 'Notes' }))).toBeNull();
    expect(
      cloudRecentOf(entry({ kind: 'local', path: '/projects/notes', name: 'Notes' })),
    ).toBeNull();
  });

  test('ignores a cloud entry with no usable brain URL', () => {
    expect(cloudRecentOf(entry({ kind: 'cloud', name: 'Broken' }))).toBeNull();
    expect(cloudRecentOf(entry({ kind: 'cloud', projectUrl: '', name: 'Broken' }))).toBeNull();
  });
});

describe('recentEntryKey', () => {
  test('keys cloud entries by brain URL and local entries by path', () => {
    expect(recentEntryKey(entry({ kind: 'cloud', projectUrl: BRAIN_URL, name: 'Team' }))).toBe(
      BRAIN_URL,
    );
    expect(recentEntryKey(entry({ path: '/projects/notes', name: 'Notes' }))).toBe(
      '/projects/notes',
    );
  });
});
