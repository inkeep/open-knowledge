import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { canMakeLinks } from '../../../test-support/capabilities.test-helper.ts';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const OUTSIDE_MARKER = 'TOTALLY-OUTSIDE-THE-CONTENT-DIR-SECRET';
const OUTSIDE_BODY = `# Secret\n\n\tindented ${OUTSIDE_MARKER} line\n\nhttps://secret.example.com/${OUTSIDE_MARKER}\n`;
const VICTIM_BODY = '# Victim\n\nOrdinary in-tree content.\n';

let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig({ 'victim.md': VICTIM_BODY });
  await rig.host.opening;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

describe('symlink escape over an already-indexed doc', () => {
  test('drops the swapped page as a disk delete and leaks no outside bytes into reads', async (ctx) => {
    ctx.skip(
      !canMakeLinks(),
      'this account cannot create symbolic links (EPERM); on Windows that takes Developer Mode or the Create symbolic links privilege',
    );
    const outsideDir = join(rig.root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsidePath = join(outsideDir, 'secret.md');
    writeFileSync(outsidePath, OUTSIDE_BODY, 'utf-8');
    await rig.host.localBrain.files.reconcile();

    const victimPath = join(rig.folder, 'victim.md');
    const stagedLink = join(rig.folder, 'staged-link.tmp');
    symlinkSync(outsidePath, stagedLink);
    renameSync(stagedLink, victimPath);
    expect(readFileSync(victimPath, 'utf-8')).toBe(OUTSIDE_BODY);

    const swapped = await rig.host.localBrain.files.reconcile();
    expect(swapped.heldNames).toBeUndefined();
    expect(rig.host.localBrain.storage.docRegistry.listSymlinks()).toEqual([]);

    const read = await rawRequest(rig.port, '/v1/brains/local/documents/content?path=victim.md');
    expect(read.status, read.body).toBe(404);
    expect(read.body).not.toContain(OUTSIDE_MARKER);
    expect(readFileSync(outsidePath, 'utf-8')).toBe(OUTSIDE_BODY);
  });
});
