import { afterEach, describe, expect, test } from 'vitest';
import { switchBrainScope } from './brain-scope';
import {
  getEarlierBrainsNoticeSnapshot,
  getRebuiltBrainNoticeSnapshot,
  getSetAsideBrainNoticeSnapshot,
  resetLocalHostUpgradeNoticesForTests,
  setEarlierBrainDatabases,
  setRebuildBackup,
  setSetAsideBrainDatabase,
} from './local-host-upgrade-notices';

afterEach(() => {
  resetLocalHostUpgradeNoticesForTests();
  switchBrainScope({ brainPath: null });
});

describe('local host upgrade notices across a brain switch', () => {
  test('no notice names a path of the previous brain after the switch', () => {
    switchBrainScope({ brainPath: '/ws/a' });
    setRebuildBackup('/state/backups/a/2026-12-14T16-24-00.000Z');
    setSetAsideBrainDatabase('/state/a/older/project.sqlite');
    setEarlierBrainDatabases(['/state/a/one/project.sqlite', '/state/a/two/project.sqlite']);
    expect(getRebuiltBrainNoticeSnapshot()).toBe('/state/backups/a/2026-12-14T16-24-00.000Z');
    expect(getSetAsideBrainNoticeSnapshot()).toBe('/state/a/older/project.sqlite');
    expect(getEarlierBrainsNoticeSnapshot()).toEqual([
      '/state/a/one/project.sqlite',
      '/state/a/two/project.sqlite',
    ]);

    switchBrainScope({ brainPath: '/ws/b' });

    expect(getRebuiltBrainNoticeSnapshot()).toBeUndefined();
    expect(getSetAsideBrainNoticeSnapshot()).toBeUndefined();
    expect(getEarlierBrainsNoticeSnapshot()).toBeUndefined();
  });
});
