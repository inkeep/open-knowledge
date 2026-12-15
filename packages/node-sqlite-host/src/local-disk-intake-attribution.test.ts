import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  changeFolderOnDisk,
  documentIdOf,
  type FolderHostRig,
  settledHistoryById,
} from './folder-host-rig.test-helper.ts';

const TEST_TIMEOUT_MS = 120_000;

const rigs: FolderHostRig[] = [];

afterEach(async () => {
  await Promise.allSettled(rigs.splice(0).map((rig) => rig.close()));
});

interface StoredIntake {
  readonly session: string;
  readonly principal_id: string | null;
  readonly actor_client_id: string | null;
  readonly actor_connection_type: string | null;
  readonly actor_session_id: string | null;
  readonly actor_session_name: string | null;
}

async function storedRows(
  rig: FolderHostRig,
  sessionPrefix: 'filesync:' | 'import:',
): Promise<readonly StoredIntake[]> {
  const { rows } = await rig.host.localBrain.project.db.query<StoredIntake>(
    `SELECT session, principal_id, actor_client_id, actor_connection_type, actor_session_id,
       actor_session_name FROM doc_updates WHERE session LIKE ? ORDER BY rowid`,
    [`${sessionPrefix}%`],
  );
  return rows;
}

const intakeRows = (rig: FolderHostRig) => storedRows(rig, 'filesync:');

test(
  "a local folder's first import is stored as folder sync for the local person, and its history names that person",
  async () => {
    const rig = await bootFolderHostRig({
      'page.md': '# Page\n\nImported.\n',
      'notes/plain.txt': 'Plain text.\n',
    });
    rigs.push(rig);
    await rig.host.opening;
    const person = rig.host.localPrincipal.id;
    const bindingId = rig.host.localBrain.project.bindingId;

    const rows = await storedRows(rig, 'import:');
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      rows.map(() => ({
        session: `import:${bindingId}`,
        principal_id: person,
        actor_client_id: null,
        actor_connection_type: 'folder_sync',
        actor_session_id: bindingId,
        actor_session_name: null,
      })),
    );

    const pageId = await documentIdOf(rig.host, 'page.md');
    const history = await settledHistoryById(rig.host, pageId);
    expect(history.status).toBe(200);
    expect(history.versions).toHaveLength(1);
    expect(history.versions[0]?.contributors.map(({ userId }) => userId)).toEqual([person]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a file changed on disk in a local brain is stored as folder sync for the local person, with the binding as session',
  async () => {
    const rig = await bootFolderHostRig({ 'page.md': '# Page\n\nFirst.\n' });
    rigs.push(rig);
    await rig.host.opening;
    const person = rig.host.localPrincipal.id;

    await changeFolderOnDisk(() =>
      writeFileSync(join(rig.folder, 'page.md'), '# Page\n\nChanged on disk.\n'),
    );

    await expect
      .poll(async () => (await intakeRows(rig)).length, { timeout: 60_000 })
      .toBeGreaterThan(0);
    const rows = await intakeRows(rig);
    const bindingId = rows[0]?.session.slice('filesync:'.length);
    expect(bindingId).toBeTruthy();
    expect(rows.map(({ session: _session, ...stored }) => stored)).toEqual(
      rows.map(() => ({
        principal_id: person,
        actor_client_id: null,
        actor_connection_type: 'folder_sync',
        actor_session_id: bindingId,
        actor_session_name: null,
      })),
    );
  },
  TEST_TIMEOUT_MS,
);
