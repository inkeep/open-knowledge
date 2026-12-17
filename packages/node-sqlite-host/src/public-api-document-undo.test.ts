import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createPublicApiClient,
  type PublicApiClient,
  SESSION_ID_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { DocumentSchema } from '@inkeep/openknowledge-core/schemas/api';
import { expect, test, vi } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const SETTLED = { timeout: 15_000, interval: 100 };
const PAST_UNDO_CAPTURE_WINDOW_MS = 700;

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function withRig(
  files: Record<string, string>,
  run: (rig: FolderHostRig, api: PublicApiClient, brainId: string) => Promise<void>,
) {
  const rig = await bootFolderHostRig(files);
  try {
    await run(
      rig,
      createPublicApiClient({
        validation: 'full',
        origin: rig.url,
        connection: { connectionType: 'cli' },
      }),
      rig.host.localBrain.project.projectId,
    );
  } finally {
    await rig.close();
  }
}

async function post(
  rig: FolderHostRig,
  brainId: string,
  route: string,
  body: unknown,
  connection?: string,
): Promise<Answer> {
  const response = await fetch(`${rig.url}/v1/brains/${brainId}/documents/${route}`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      origin: rig.url,
      ...(connection === undefined ? {} : { [SESSION_ID_HEADER]: connection }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function writer(rig: FolderHostRig, brainId: string, documentId: string, connection: string) {
  const id = encodeURIComponent(documentId);
  return {
    async append(content: string): Promise<string> {
      const written = await post(
        rig,
        brainId,
        `${id}/content/write`,
        { content, mode: 'append' },
        connection,
      );
      expect(written.status, JSON.stringify(written.body)).toBe(200);
      await sleep(PAST_UNDO_CAPTURE_WINDOW_MS);
      return String(written.body.sessionId);
    },
    async remove(find: string): Promise<void> {
      const removed = await post(
        rig,
        brainId,
        `${id}/content/find-replace`,
        { find, replace: '' },
        connection,
      );
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    },
    undo: (body: Record<string, unknown>) => post(rig, brainId, `${id}/undo`, body),
  };
}

async function documentIdAt(api: PublicApiClient, brainId: string, path: string) {
  return (await vi.waitFor(() => api.brains.documents.lookup({ brainId, path }), SETTLED)).id;
}

async function contentOf(api: PublicApiClient, brainId: string, documentId: string) {
  return (await api.brains.documents.content.get({ brainId, documentId })).content;
}

test('undoes the requested number of the session’s latest edits, then the rest with all, then nothing', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n' }, async (rig, api, brainId) => {
    const documentId = await documentIdAt(api, brainId, 'notes/plan.md');
    const agent = writer(rig, brainId, documentId, 'undo-steps');
    let sessionId = '';
    for (const line of ['One.\n', 'Two.\n', 'Three.\n']) sessionId = await agent.append(line);

    const two = await agent.undo({ sessionId, steps: 2 });
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(two.body).toMatchObject({ undoneSteps: 2, undone: true });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nOne.\n');

    const rest = await agent.undo({ sessionId, steps: 'all' });
    expect(rest.body).toMatchObject({ undoneSteps: 1, undone: true });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n');

    for (const steps of [1, 5, 'all']) {
      const exhausted = await agent.undo({ sessionId, steps });
      expect(exhausted.status, JSON.stringify(exhausted.body)).toBe(200);
      expect(exhausted.body).toMatchObject({ undoneSteps: 0, undone: false });
    }
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n');
  });
});

test('one step is the default, and the answer carries the whole document as its single read does', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n' }, async (rig, api, brainId) => {
    const documentId = await documentIdAt(api, brainId, 'notes/plan.md');
    const agent = writer(rig, brainId, documentId, 'undo-default');
    await agent.append('One.\n');
    const sessionId = await agent.append('Two.\n');

    const undone = await agent.undo({ sessionId });

    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(undone.body).toMatchObject({ undoneSteps: 1, undone: true, detail: null });
    expect(undone.body).not.toHaveProperty('documentPath');
    expect(undone.body).not.toHaveProperty('scope');
    const content = await contentOf(api, brainId, documentId);
    expect(content).toBe('# Plan\n\nOne.\n');
    const document = DocumentSchema.parse(undone.body.document);
    const single = await api.brains.documents.get({ brainId, documentId });
    expect(Object.keys(document).sort()).toEqual(Object.keys(single).sort());
    expect(document).toMatchObject({
      kind: 'document',
      id: single.id,
      path: single.path,
      title: single.title,
      documentType: single.documentType,
      executable: single.executable,
      createdAt: single.createdAt,
    });
    expect(document.size).toBe(new TextEncoder().encode(content).byteLength);
  });
});

test('an edit whose text another writer removed undoes only its highlight: counted, with undone false', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n' }, async (rig, api, brainId) => {
    const documentId = await documentIdAt(api, brainId, 'notes/plan.md');
    const agent = writer(rig, brainId, documentId, 'undo-stale');
    await agent.append('Alpha.\n');
    const sessionId = await agent.append('Beta.\n');
    await writer(rig, brainId, documentId, 'undo-stale-peer').remove('\nBeta.\n');
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nAlpha.\n');

    const highlightOnly = await agent.undo({ sessionId });
    expect(highlightOnly.status, JSON.stringify(highlightOnly.body)).toBe(200);
    expect(highlightOnly.body).toMatchObject({ undoneSteps: 1, undone: false });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nAlpha.\n');

    const rest = await agent.undo({ sessionId, steps: 'all' });
    expect(rest.body).toMatchObject({ undoneSteps: 1, undone: true });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n');
  });
});

test('a session with no edit history on the document answers 404 no-active-session, and an unknown document 404', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n' }, async (rig, api, brainId) => {
    const documentId = await documentIdAt(api, brainId, 'notes/plan.md');
    await writer(rig, brainId, documentId, 'undo-other').append('Other.\n');

    const missingSession = await writer(rig, brainId, documentId, 'unused').undo({
      sessionId: 'never-edited-this-document',
    });
    expect(missingSession.status).toBe(404);
    expect(missingSession.body).toMatchObject({ code: 'NO_ACTIVE_SESSION' });

    const unknown = await post(rig, brainId, 'doc_01m7p56r9wf3jtg6dpvx1etd73/undo', {
      sessionId: 'never-edited-this-document',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ data: { resource: 'document' } });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nOther.\n');
  });
});

test('a keyed retry answers the first undo again without undoing more, and the key bound to other steps answers 409', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n' }, async (rig, api, brainId) => {
    const documentId = await documentIdAt(api, brainId, 'notes/plan.md');
    const agent = writer(rig, brainId, documentId, 'undo-keyed');
    await agent.append('One.\n');
    const sessionId = await agent.append('Two.\n');
    const idempotencyKey = randomUUID();

    const first = await agent.undo({ sessionId, idempotencyKey });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ undoneSteps: 1, undone: true });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nOne.\n');

    const retried = await agent.undo({ sessionId, idempotencyKey });
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body).toEqual(first.body);
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nOne.\n');

    const changed = await agent.undo({ sessionId, steps: 2, idempotencyKey });
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nOne.\n');

    const unkeyed = await agent.undo({ sessionId });
    expect(unkeyed.body).toMatchObject({ undoneSteps: 1, undone: true });
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n');
  });
});

test('refuses the removed request fields and steps outside 1 to 1000', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n' }, async (rig, api, brainId) => {
    const documentId = await documentIdAt(api, brainId, 'notes/plan.md');
    const sessionId = await writer(rig, brainId, documentId, 'undo-input').append('One.\n');
    const agent = writer(rig, brainId, documentId, 'undo-input');
    for (const body of [
      { session: sessionId },
      { sessionId, scope: 'last' },
      { sessionId, count: 1 },
      { sessionId, summary: 'Undo' },
      { sessionId, steps: 0 },
      { sessionId, steps: 1001 },
      { sessionId, steps: 'last' },
    ]) {
      const refused = await agent.undo(body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect(await contentOf(api, brainId, documentId)).toBe('# Plan\n\nOne.\n');
  });
});
