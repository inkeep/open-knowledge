import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderVolumeUuid } from '@inkeep/openknowledge-native-config';
import { expect, onTestFinished, test } from 'vitest';
import { openLocalBrain } from './open.ts';

test.runIf(process.platform === 'darwin')(
  'reads the volume UUID for a directory, records it at a first open and reports a missing directory',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ok-volume-uuid-'));
    const stateRoot = mkdtempSync(join(tmpdir(), 'ok-volume-uuid-state-'));
    onTestFinished(() => {
      rmSync(directory, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    });
    const device = execFileSync('/bin/df', ['-P', directory], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .at(-1)
      ?.split(/\s+/)[0];
    if (!device) throw new Error('df did not report the directory’s device');
    const info = execFileSync('/usr/sbin/diskutil', ['info', '-plist', device]);
    const uuid = execFileSync('/usr/bin/plutil', ['-extract', 'VolumeUUID', 'raw', '-'], {
      input: info,
      encoding: 'utf8',
    }).trim();
    expect(folderVolumeUuid(directory)).toBe(uuid.toLowerCase());
    const brain = await openLocalBrain({ projectDir: directory, folder: directory, stateRoot });
    onTestFinished(() => brain.close());
    expect(
      (await brain.db.query('SELECT root_volume_uuid FROM local_import_manifests')).rows,
    ).toEqual([{ root_volume_uuid: uuid.toLowerCase() }]);
    expect(() => folderVolumeUuid(join(directory, 'missing'))).toThrow();
  },
);
