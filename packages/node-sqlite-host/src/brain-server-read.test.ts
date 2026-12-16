import { randomUUID } from 'node:crypto';
import {
  CLOUD_INTAKE_MAX_ASSET_BYTES,
  DOCUMENT_OPEN_BYTE_LIMIT,
  PROTOCOL_VERSION,
} from '@inkeep/openknowledge-core';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let folder: FolderHostRig;
let loneFile: FolderHostRig;

beforeAll(async () => {
  folder = await bootFolderHostRig({ 'alpha.md': '# Alpha\n' });
  loneFile = await bootFolderHostRig(
    { 'note.md': '# note\n' },
    { ephemeral: true, singleDocRelPath: 'note.md' },
  );
}, 60_000);

afterAll(async () => {
  await Promise.allSettled([folder?.close(), loneFile?.close()]);
});

async function readFacts(rig: FolderHostRig) {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: rig.url,
  });
  return {
    facts: await api.brains.server.get({ brainId: 'local' }),
    trashRetentionDays: (await api.brains.trash.list({ brainId: 'local' })).retentionDays,
  };
}

describe('the server facts read on local servers', () => {
  test('opening a brain advertises the same agent support as its server facts', async () => {
    for (const rig of [folder, loneFile]) {
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: rig.url,
      });
      const bootstrap = await api.brains.bootstrap.get({ brainId: 'local' });
      const { facts } = await readFacts(rig);
      expect(bootstrap.agentThreads).toBe(facts.serves.agentThreads);
    }
  });

  test('a folder brain’s server answers what it serves, with its upload limits and no keep-alive', async () => {
    const { facts, trashRetentionDays } = await readFacts(folder);
    expect(facts).toEqual({
      serverInstanceId: folder.host.serverInstanceId,
      runtimeVersion: expect.any(String),
      protocolVersion: PROTOCOL_VERSION,
      serves: {
        history: true,
        comments: true,
        search: true,
        uploads: true,
        trash: true,
        deleteUndo: true,
        linkGraph: true,
        agentThreads: true,
        skillMoves: true,
      },
      uploadLimits: {
        maxSize: CLOUD_INTAKE_MAX_ASSET_BYTES,
        singlePartMaxSize: CLOUD_UPLOAD_LIMITS.singlePartMaxSize,
        basePartSize: CLOUD_UPLOAD_LIMITS.partSize,
        maxConcurrentParts: CLOUD_UPLOAD_LIMITS.maxConcurrentParts,
      },
      trashRetentionDays,
      collaborationKeepAlive: null,
      editorOpenByteLimit: DOCUMENT_OPEN_BYTE_LIMIT,
    });
  });

  test('a lone file’s server answers in the same shape, serving only what a single-file preview accepts', async () => {
    const { facts } = await readFacts(loneFile);
    expect(facts).toEqual({
      serverInstanceId: loneFile.host.serverInstanceId,
      runtimeVersion: expect.any(String),
      protocolVersion: PROTOCOL_VERSION,
      serves: {
        history: true,
        comments: false,
        search: true,
        uploads: false,
        trash: false,
        deleteUndo: false,
        linkGraph: true,
        agentThreads: false,
        skillMoves: false,
      },
      uploadLimits: null,
      trashRetentionDays: null,
      collaborationKeepAlive: null,
      editorOpenByteLimit: DOCUMENT_OPEN_BYTE_LIMIT,
    });
  });

  test('a server answers that it serves trash only where it accepts a trash restore', async () => {
    const restore = (rig: FolderHostRig) =>
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: rig.url,
      }).brains.trash.restore({
        brainId: 'local',
        entryId: randomUUID(),
      });
    await expect(restore(folder)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Nothing in the trash has this id. It may have been restored, emptied or expired.',
    });
    expect((await readFacts(folder)).facts.serves.trash).toBe(true);
    await expect(restore(loneFile)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Single-file previews cannot manage brain files.',
    });
    expect((await readFacts(loneFile)).facts.serves.trash).toBe(false);
  });

  test('a server answers that it serves uploads only where a page can upload a file through it', async () => {
    const upload = async (rig: FolderHostRig, parentDocumentPath: string) => {
      const answer = v1UploadAnswer(
        await uploadOverV1(rig.url, new TextEncoder().encode('png-ish bytes'), {
          name: `upload-${randomUUID()}.png`,
          parentDocumentPath,
          headers: { Origin: rig.url },
        }),
      );
      return { status: answer.status, body: answer.problem ?? answer };
    };
    expect((await upload(folder, 'alpha.md')).status).toBe(200);
    expect((await readFacts(folder)).facts.serves.uploads).toBe(true);
    expect(await upload(loneFile, 'note.md')).toMatchObject({
      status: 403,
      body: { type: 'urn:openknowledge:error:forbidden' },
    });
    expect((await readFacts(loneFile)).facts.serves.uploads).toBe(false);
  });

  test('a server answers that it serves skill moves only where it accepts a skill move', async () => {
    const moveScope = async (rig: FolderHostRig) => {
      const response = await fetch(`${rig.url}/v1/local/skills/move-scope`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ name: 'absent-skill', fromScope: 'global', toScope: 'brain' }),
      });
      return { status: response.status, body: await response.json() };
    };
    expect(await moveScope(folder)).toMatchObject({
      status: 404,
      body: {
        message: 'Skill not found. Skill "absent-skill" not found in global scope.',
        data: { moveState: 'nothing_written' },
      },
    });
    expect((await readFacts(folder)).facts.serves.skillMoves).toBe(true);
    expect(await moveScope(loneFile)).toMatchObject({
      status: 403,
      body: { code: 'FORBIDDEN', message: 'Single-file previews cannot manage brain files.' },
    });
    expect((await readFacts(loneFile)).facts.serves.skillMoves).toBe(false);
  });
});
