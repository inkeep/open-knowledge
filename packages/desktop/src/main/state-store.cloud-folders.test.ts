import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  emptyState,
  parseAppState,
  removeCloudFolder,
  saveAppStateToDir,
  setCloudFolder,
} from './state-store';

const BRAIN = 'https://cloud.example/brains/p1';
const FOLDER = '/Users/me/Notes';
const BINDING = { projectUrl: BRAIN, folder: FOLDER, principalId: 'user-1' };

describe('cloud folder bindings in saved state', () => {
  test('a binding marked undrained retains its brain policy root after saving and loading', () => {
    const binding = { ...BINDING, projectDir: '/Users/me', undrained: true as const };
    const state = setCloudFolder(emptyState(), binding);
    expect(parseAppState(JSON.parse(JSON.stringify(state)))?.cloudFolders).toEqual([binding]);
  });
  test('a subfolder binding retains its brain policy root after saving and loading', () => {
    const binding = { ...BINDING, projectDir: '/Users/me' };
    const bound = setCloudFolder(emptyState(), binding);
    expect(parseAppState(JSON.parse(JSON.stringify(bound)))?.cloudFolders).toEqual([binding]);
  });

  test('loading refuses a malformed policy root instead of discarding its constraint', () => {
    const raw = { ...emptyState(), cloudFolders: [{ ...BINDING, projectDir: 'relative-root' }] };
    expect(parseAppState(raw)?.cloudFolders).toEqual([]);
  });

  test('a binding is saved under both the brain and the earlier keys and loads from either spelling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-state-brain-keys-'));
    try {
      const binding = { ...BINDING, projectDir: '/Users/me' };
      expect(saveAppStateToDir(dir, setCloudFolder(emptyState(), binding))).toBe(true);
      const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
      expect(saved.cloudFolders).toEqual([
        {
          projectUrl: BRAIN,
          brainUrl: BRAIN,
          folder: FOLDER,
          projectDir: '/Users/me',
          brainDir: '/Users/me',
          principalId: 'user-1',
        },
      ]);
      expect(parseAppState(saved)?.cloudFolders).toEqual([binding]);
      const earlier = { ...saved, cloudFolders: [binding] };
      expect(parseAppState(earlier)?.cloudFolders).toEqual([binding]);
      const brainOnly = {
        ...saved,
        cloudFolders: [
          { brainUrl: BRAIN, folder: FOLDER, brainDir: '/Users/me', principalId: 'user-1' },
        ],
      };
      expect(parseAppState(brainOnly)?.cloudFolders).toEqual([binding]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a binding survives saving and loading', () => {
    const bound = setCloudFolder(emptyState(), BINDING);

    const reloaded = parseAppState(JSON.parse(JSON.stringify(bound)));
    expect(reloaded?.cloudFolders).toEqual([BINDING]);
  });

  test('loading drops the pausedAt an older app saved', () => {
    const bound = setCloudFolder(emptyState(), BINDING);
    const raw = JSON.parse(JSON.stringify(bound));
    raw.cloudFolders[0].pausedAt = 1_700_000_000_000;
    expect(parseAppState(raw)?.cloudFolders).toEqual([BINDING]);
  });

  test('a brain keeps one folder per account, and turning folder sync off drops it', () => {
    const bound = setCloudFolder(emptyState(), BINDING);
    const other = { ...BINDING, folder: '/Users/me/Other' };
    expect(setCloudFolder(bound, other).cloudFolders).toEqual([other]);
    expect(removeCloudFolder(bound, BRAIN, FOLDER).cloudFolders).toEqual([]);
  });
});
