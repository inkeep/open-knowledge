import { describe, expect, test } from 'vitest';
import { INSTALLED_SKILLS_REL } from '../installed-skills/schema.ts';
import { SKILLS_LOCK_REL } from '../skills-catalog/acquire/lockfile.ts';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from './openknowledge-dir.ts';
import {
  FOLDER_STATE_DIRNAME,
  MACHINE_ID_FILENAME,
  SERVER_AUTHORITY_LEASES_DIRNAME,
  SERVER_AUTHORITY_REGISTRY_FILENAME,
  SHARED_HOME_ENTRIES,
  SKILL_MOVE_RETAINED_FILENAME,
  SKILL_PLACEMENTS_FILENAME,
  SKILLS_STORE_DIRNAME,
} from './shared-home-entries.ts';

function homeRelative(rel: readonly string[]): string {
  expect(rel[0]).toBe(OPENKNOWLEDGE_DIR);
  return rel.slice(1).join('/');
}

describe('SHARED_HOME_ENTRIES', () => {
  test('each entry is the path its writer uses under the Stable home', () => {
    expect([...SHARED_HOME_ENTRIES]).toEqual([
      'machine-id',
      'skills',
      'skills-lock.json',
      'local/installed-skills.json',
      'local/skill-placements.json',
      'local/skill-move-retained.json',
      'local/server-authority.sqlite',
      'local/server-authority.sqlite-journal',
      'local/server-authority-leases',
      'folders',
    ]);
    expect(SHARED_HOME_ENTRIES).toEqual([
      MACHINE_ID_FILENAME,
      SKILLS_STORE_DIRNAME,
      homeRelative(SKILLS_LOCK_REL),
      homeRelative(INSTALLED_SKILLS_REL),
      `${LOCAL_DIR}/${SKILL_PLACEMENTS_FILENAME}`,
      `${LOCAL_DIR}/${SKILL_MOVE_RETAINED_FILENAME}`,
      `${LOCAL_DIR}/${SERVER_AUTHORITY_REGISTRY_FILENAME}`,
      `${LOCAL_DIR}/${SERVER_AUTHORITY_REGISTRY_FILENAME}-journal`,
      `${LOCAL_DIR}/${SERVER_AUTHORITY_LEASES_DIRNAME}`,
      FOLDER_STATE_DIRNAME,
    ]);
  });
});
