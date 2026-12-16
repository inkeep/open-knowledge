import { readBrainSummary } from '@inkeep/openknowledge-local-brain/brain-summary';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

interface OpenedBrain {
  readonly brainId: string;
  readonly lastOpenedAt: string;
}

let folder: FolderHostRig;
let singleFile: FolderHostRig;

beforeAll(async () => {
  folder = await bootFolderHostRig({ 'alpha.md': '# Alpha\n' });
  singleFile = await bootFolderHostRig(
    { 'note.md': '# note\n' },
    { ephemeral: true, singleDocRelPath: 'note.md' },
  );
}, 120_000);

afterAll(async () => {
  await Promise.allSettled([folder?.close(), singleFile?.close()]);
});

const visit = (rig: FolderHostRig) =>
  fetch(`${rig.url}/v1/me/brains/local/mark-opened`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
  });

async function recordedOpens(rig: FolderHostRig) {
  const { rows } = await rig.host.localBrain.project.db.query<{
    brain_id: string;
    principal_id: string;
    opened_at: number;
  }>('SELECT brain_id, principal_id, opened_at FROM brain_opens', []);
  return rows;
}

describe('a visit to a local brain', () => {
  test('is kept in the database of that brain for the person its other operations resolve, one row moved to the later visit', async () => {
    const brainId = folder.host.localBrain.project.projectId;
    const config = (await (
      await fetch(`${folder.url}/v1/brains/local/bootstrap`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).json()) as {
      localIdentity: { id: string };
    };
    const person = config.localIdentity;
    const first = await visit(folder);
    expect(first.status).toBe(200);
    const opened = (await first.json()) as OpenedBrain;
    expect(opened.brainId).toBe(brainId);
    expect(await recordedOpens(folder)).toEqual([
      { brain_id: brainId, principal_id: person.id, opened_at: Date.parse(opened.lastOpenedAt) },
    ]);
    expect(readBrainSummary(folder.host.localBrain.project.stateDirectory)).toMatchObject({
      brainId,
      lastOpenedAtIso: opened.lastOpenedAt,
    });

    await folder.host.localBrain.project.db.query('UPDATE brain_opens SET opened_at = 1', []);
    const later = (await (await visit(folder)).json()) as OpenedBrain;
    expect(Date.parse(later.lastOpenedAt)).toBeGreaterThan(1);
    expect(await recordedOpens(folder)).toEqual([
      { brain_id: brainId, principal_id: person.id, opened_at: Date.parse(later.lastOpenedAt) },
    ]);
    expect(readBrainSummary(folder.host.localBrain.project.stateDirectory)).toMatchObject({
      brainId,
      lastOpenedAtIso: later.lastOpenedAt,
    });
  });

  test('keeps a stored time later than the clock of the visit', async () => {
    expect((await visit(folder)).status).toBe(200);
    const stored = '9999-12-31T23:59:59.999Z';
    await folder.host.localBrain.project.db.query('UPDATE brain_opens SET opened_at = ?', [
      Date.parse(stored),
    ]);
    const visited = await visit(folder);
    expect(visited.status).toBe(200);
    expect(((await visited.json()) as OpenedBrain).lastOpenedAt).toBe(stored);
    expect((await recordedOpens(folder)).map((row) => row.opened_at)).toEqual([Date.parse(stored)]);
  });

  test('is not served by a single-file preview, which records nothing', async () => {
    expect((await visit(singleFile)).status).toBe(404);
    expect(await recordedOpens(singleFile)).toEqual([]);
  });
});
