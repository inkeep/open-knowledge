import { mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE16_SLOTS } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { savedThemesInFolder } from './saved-themes-answers.ts';
import { savedThemesDir } from './saved-themes-store.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-saved-themes-answers-home-'));
  mkdirSync(savedThemesDir(home), { recursive: true });
  const palette = BASE16_SLOTS.map((slot) => `  ${slot}: "#112233"`).join('\n');
  writeFileSync(
    join(savedThemesDir(home), 'ocean.yaml'),
    `name: "Ocean"\nvariant: "dark"\npalette:\n${palette}\n`,
  );
  writeFileSync(join(savedThemesDir(home), 'broken.yaml'), 'name: [unclosed\n');
});

afterEach(() => {
  vi.mocked(openSync).mockReset();
  rmSync(home, { recursive: true, force: true });
});

function failNextOpen(code: string): void {
  vi.mocked(openSync).mockImplementationOnce(() => {
    throw Object.assign(new Error(code), { code });
  });
}

describe('listing the themes in this computer’s themes folder', () => {
  test('answers createdAt as null for each theme and each unusable file, since the folder records no time', () => {
    const listed = savedThemesInFolder({ home }).list({ limit: 50 });
    if (!listed.ok) throw new Error('the folder did not list');

    expect(listed.value.items.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: 'saved-ocean', createdAt: null },
    ]);
    expect(listed.value.unusable).toEqual([
      { id: 'saved-broken', reason: 'invalid', createdAt: null },
    ]);
  });
});

test('deleting a local theme returns the matching record without inventing timestamps', async () => {
  const themes = savedThemesInFolder({ home });
  const before = themes.lookup('saved-ocean');
  if (!before.ok) throw new Error('the theme did not load');

  const deleted = await themes.delete({ themeId: before.value.id, ifMatch: before.value.etag });

  expect(deleted).toEqual({
    ok: true,
    value: { ...before.value, kind: 'theme', updatedAt: null },
  });
  expect(themes.lookup(before.value.id)).toMatchObject({
    ok: false,
    refusal: { code: 'NOT_FOUND' },
  });
});

describe('reading one saved theme by its ID', () => {
  test('answers the row the list gives it, with an unusable theme retryable only when its file failed to read with a transient code', () => {
    const themes = savedThemesInFolder({ home });
    const listed = themes.list({ limit: 50 });
    if (!listed.ok) throw new Error('the folder did not list');

    const usable = themes.read('saved-ocean');
    const invalid = themes.read('saved-broken');
    failNextOpen('EBUSY');
    const busy = themes.read('saved-ocean');
    failNextOpen('EIO');
    const failed = themes.read('saved-ocean');

    expect(usable).toEqual({ ok: true, value: { kind: 'item', theme: listed.value.items[0] } });
    expect(invalid).toEqual({
      ok: true,
      value: { kind: 'unusable', unusable: listed.value.unusable[0], retryable: false },
    });
    expect(busy).toEqual({
      ok: true,
      value: {
        kind: 'unusable',
        unusable: { id: 'saved-ocean', reason: 'unreadable', createdAt: null },
        retryable: true,
      },
    });
    expect(failed).toEqual({
      ok: true,
      value: {
        kind: 'unusable',
        unusable: { id: 'saved-ocean', reason: 'unreadable', createdAt: null },
        retryable: false,
      },
    });
  });
});

describe('listing the saved themes a page at a time', () => {
  test('pages by ID descending, since no theme in the folder has a creation time, with this page’s unusable themes beside its items, and resumes after a listed theme that was deleted', () => {
    const themes = savedThemesInFolder({ home });
    const palette = BASE16_SLOTS.map((slot) => `  ${slot}: "#445566"`).join('\n');
    writeFileSync(
      join(savedThemesDir(home), 'reef.yaml'),
      `name: "Reef"\nvariant: "light"\npalette:\n${palette}\n`,
    );

    const first = themes.list({ limit: 2 });
    if (!first.ok) throw new Error('the folder did not list');
    expect(first.value.unusable).toEqual([]);
    expect(first.value.items.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: 'saved-reef', createdAt: null },
      { id: 'saved-ocean', createdAt: null },
    ]);
    expect(first.value.nextCursor).toEqual(expect.any(String));
    rmSync(join(savedThemesDir(home), 'ocean.yaml'));

    const second = themes.list({ cursor: first.value.nextCursor ?? undefined, limit: 2 });

    expect(second).toEqual({
      ok: true,
      value: {
        items: [],
        unusable: [{ id: 'saved-broken', reason: 'invalid', createdAt: null }],
        nextCursor: null,
      },
    });
  });

  test('refuses a cursor not in the form the list hands out', () => {
    const themes = savedThemesInFolder({ home });

    for (const cursor of [
      'saved-ocean',
      Buffer.from('["Ocean"]').toString('base64url'),
      Buffer.from('["saved-ocean"]').toString('base64url'),
      '!!',
    ])
      expect(themes.list({ cursor, limit: 50 })).toEqual({
        ok: false,
        refusal: { code: 'BAD_REQUEST', message: expect.any(String) },
      });
  });
});
