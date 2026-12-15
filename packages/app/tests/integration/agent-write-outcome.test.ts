import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_WRITE_NEXT_STEPS, AGENT_WRITE_OUTCOMES } from '@inkeep/openknowledge-core';
import {
  PUBLIC_WRITE_NEXT_STEPS,
  PUBLIC_WRITE_OUTCOMES,
} from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test } from 'vitest';
import { TEMPLATE_NAME_DETAIL } from '../../../server/src/brain-document-name';
import {
  agentPatchRequest,
  agentUndoRequest,
  agentWriteMd,
  agentWriteMdRequest,
  agentWriteSession,
  type CreateTestServerOptions,
  createPageRequest,
  createPublicationHold,
  createTestClient,
  createTestServer,
  fetchDocumentContent,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

const SEED = '# Doc\n\nfirst paragraph\n\nsecond paragraph\n';

const cleanups: Array<() => Promise<void> | void> = [];
const publication = createPublicationHold();

afterEach(async () => {
  delete process.env.OK_TEST_COMPARE_READ_FAULT;
  publication.release();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
  response: Response;
}

async function boot(options: CreateTestServerOptions = {}): Promise<TestServer> {
  const server = await createTestServer({
    debounce: 300_000,
    maxDebounce: 600_000,
    ...publication.options,

    ...options,
  });
  cleanups.push(() => server.cleanup());
  return server;
}

async function open(server: TestServer, docName: string): Promise<TestClient> {
  const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  cleanups.push(() => client.cleanup());
  return client;
}

async function seedAndOpen(
  server: TestServer,
  docName: string,
): Promise<{ client: TestClient; file: string }> {
  const file = join(server.contentDir, `${docName}.md`);
  await agentWriteMd(server.port, SEED, { docName, position: 'replace' });
  await pollUntil(() => disk(file) === SEED, 10_000, 25);
  const client = await open(server, docName);
  await pollUntil(() => client.ytext.toString() === SEED, 10_000, 25, 'the client to load');
  return { client, file };
}

async function answerOf(response: Response): Promise<Answer> {
  const body = (await response.clone().json()) as Record<string, unknown>;
  return { status: response.status, body, response };
}

async function undoLast(server: TestServer, docName: string, written: Answer): Promise<Answer> {
  const session = await agentWriteSession(written.response);
  return answerOf(await agentUndoRequest(server, { docName, sessionId: session }));
}

async function seedMermaid(
  server: TestServer,
): Promise<{ docName: string; file: string; write: (markdown: string) => Promise<Answer> }> {
  const docName = `diagrams/outcome-${randomUUID()}.mmd`;
  const file = join(server.contentDir, docName);
  mkdirSync(join(server.contentDir, 'diagrams'), { recursive: true });
  writeFileSync(file, 'graph TD\n  A-->B\n');
  await recheckLocalFiles(server);
  publication.holdIntake(docName);
  return { docName, file, write: (markdown) => write(server, docName, markdown, 'replace') };
}

async function write(
  server: TestServer,
  docName: string,
  markdown: string,
  position: 'append' | 'replace',
): Promise<Answer> {
  return answerOf(
    await agentWriteMdRequest(server, { docName, markdown, position, agentId: 'outcome-agent' }),
  );
}

function append(server: TestServer, docName: string, markdown: string): Promise<Answer> {
  return write(server, docName, markdown, 'append');
}

async function patch(
  server: TestServer,
  docName: string,
  find: string,
  replace: string,
): Promise<Answer> {
  return answerOf(
    await agentPatchRequest(server, { docName, find, replace, agentId: 'outcome-agent' }),
  );
}

function holdSave(docName: string): void {
  publication.hold(`${docName}.md`);
}

function disk(file: string): string | null {
  try {
    return readFileSync(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function expectInClosedSets(answer: Answer): void {
  expect(PUBLIC_WRITE_OUTCOMES).toContain(answer.body.outcome);
  expect(PUBLIC_WRITE_NEXT_STEPS).toContain(answer.body.nextStep);
  expect(typeof answer.body.saved).toBe('boolean');
}

function expectUndoInClosedSets(answer: Answer): void {
  expect(AGENT_WRITE_OUTCOMES).toContain(answer.body.outcome);
  expect(AGENT_WRITE_NEXT_STEPS).toContain(answer.body.nextStep);
  expect(typeof answer.body.saved).toBe('boolean');
}

function liveText(server: TestServer, docName: string): string {
  return server.hocuspocus.documents.get(docName)?.getText('source').toString() ?? '';
}

describe('every agent write answers its outcome, whether it is saved, and the next step', () => {
  test('a plain write is applied and saved, with nothing further to do', async () => {
    const server = await boot();
    const docName = `outcome-applied-${randomUUID()}`;
    const answer = await write(server, docName, '# Applied\n\nAlpha.\n', 'replace');
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ outcome: 'applied', saved: true, nextStep: 'none' });
    expectInClosedSets(answer);
    expect(disk(join(server.contentDir, `${docName}.md`))).toBe('# Applied\n\nAlpha.\n');
  }, 60_000);

  test('a write over an outside edit to another block is merged first, saved, and asks for a re-read', async () => {
    const server = await boot();
    const docName = `outcome-merged-${randomUUID()}`;
    publication.holdIntake(`${docName}.md`);
    const { file } = await seedAndOpen(server, docName);
    writeFileSync(file, '# Doc\n\nfirst paragraph\n\nsecond paragraph, edited outside\n');

    const answer = await append(server, docName, '\nagent line\n');
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      outcome: 'merged_first',
      saved: true,
      nextStep: 're_read',
    });
    expectInClosedSets(answer);
    expect(disk(file)).toContain('edited outside');
    expect(disk(file)).toContain('agent line');
  }, 60_000);

  test('a write over a block changed here and outside keeps both, is saved, and a re-read returns both versions', async () => {
    const server = await boot();
    const docName = `outcome-both-${randomUUID()}`;
    publication.holdIntake(`${docName}.md`);
    const { client, file } = await seedAndOpen(server, docName);
    publication.hold(`${docName}.md`);
    client.doc.transact(() => {
      const at = client.ytext.toString().indexOf('first paragraph');
      client.ytext.insert(at + 'first paragraph'.length, ', edited here');
    });
    await pollUntil(() => liveText(server, docName).includes('edited here'));
    writeFileSync(file, '# Doc\n\nfirst paragraph, edited outside\n\nsecond paragraph\n');
    publication.releasePublication();

    const answer = await append(server, docName, '\nagent line\n');
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ outcome: 'both_kept', saved: true, nextStep: 're_read' });
    expectInClosedSets(answer);
    expect(disk(file)).toContain('agent line');

    const reread = await fetchDocumentContent(server.port, `${docName}.md`);
    const { content } = (await reread.json()) as { content: string };
    expect(content).toContain('first paragraph, edited here');
    expect(content).toContain('first paragraph, edited outside');
  }, 60_000);

  test('a replace refused by a recent edit is not saved and says to retry', async () => {
    const server = await boot();
    const docName = `outcome-refused-${randomUUID()}`;
    const { client, file } = await seedAndOpen(server, docName);
    client.doc.transact(() => {
      client.ytext.insert(client.ytext.length, '\ntyped by a person\n');
    });
    await pollUntil(() => liveText(server, docName).includes('typed by a person'));

    const answer = await write(server, docName, '# Replacement\n', 'replace');
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({
      code: 'CONCURRENT_OVERWRITE_REFUSED',
      data: { file: `${docName}.md` },
    });
    await pollUntil(() => disk(file) !== null, 10_000, 25, 'the file to be in place');
    expect(disk(file)).not.toContain('Replacement');
  }, 60_000);

  test('a write whose save is held is in the document, not saved, and asks for a re-read', async () => {
    const server = await boot();
    const docName = `outcome-held-${randomUUID()}`;
    const { file } = await seedAndOpen(server, docName);
    holdSave(docName);

    const answer = await append(server, docName, '\nagent line\n');
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      outcome: 'projection_held',
      saved: false,
      nextStep: 're_read',
    });
    expectInClosedSets(answer);
    expect(disk(file)).toBe(SEED);
    expect(liveText(server, docName)).toContain('agent line');
  }, 60_000);
});

describe('what each refusal and each kind of document reports', () => {
  test('a patch to a path with no document is refused with retry, to send again at the right path', async () => {
    const server = await boot();
    const answer = await patch(server, `outcome-missing-${randomUUID()}`, 'a', 'b');
    expect(answer.status).toBe(404);
    expect(answer.body).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'document', type: 'urn:openknowledge:error:doc-not-found' },
    });
  }, 60_000);

  test('a Mermaid write is applied, then merged first when its file changed outside', async () => {
    const server = await boot();
    const { file, write } = await seedMermaid(server);

    const first = await write('graph TD\n  A-->C\n');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ outcome: 'applied', saved: true, nextStep: 'none' });
    writeFileSync(file, 'graph TD\n  A-->Outside\n');

    const second = await write('graph TD\n  A-->Agent\n');
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      outcome: 'merged_first',
      saved: true,
      nextStep: 're_read',
    });
    expectInClosedSets(second);
    expect(disk(file)).toBe('graph TD\n  A-->Agent\n');
  }, 60_000);

  test('a Mermaid undo after a write merged first reports its outcome', async () => {
    const server = await boot();
    const { docName, file, write } = await seedMermaid(server);
    expect((await write('graph TD\n  A-->C\n')).body).toMatchObject({ outcome: 'applied' });
    writeFileSync(file, 'graph TD\n  A-->Outside\n');
    const second = await write('graph TD\n  A-->Agent\n');
    expect(second.body).toMatchObject({ outcome: 'merged_first' });

    const undo = await undoLast(server, docName, second);
    expect(undo.status).toBe(200);
    expectUndoInClosedSets(undo);
  }, 60_000);

  test('a Mermaid write over a file that no longer holds text is not saved, and says to tell the user', async () => {
    const server = await boot();
    const { docName, file, write } = await seedMermaid(server);
    expect((await write('graph TD\n  A-->C\n')).status).toBe(200);
    const notText = Buffer.from([0x67, 0x72, 0xff, 0xfe, 0x0a]);
    writeFileSync(file, notText);

    const answer = await write('graph TD\n  A-->Agent\n');
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: 'DOC_IN_CONFLICT' });
    expect(readFileSync(file).equals(notText)).toBe(true);
    expect(liveText(server, docName)).toBe('graph TD\n  A-->C\n');
  }, 60_000);

  test.skipIf(process.getuid?.() === 0)(
    'a Mermaid write whose save runs at once reports that save: merged first, then held',
    async () => {
      const server = await boot({ maxDebounce: 0 });
      const { file, write } = await seedMermaid(server);
      expect((await write('graph TD\n  A-->C\n')).body).toMatchObject({ outcome: 'applied' });

      writeFileSync(file, 'graph TD\n  A-->Outside\n');
      const merged = await write('graph TD\n  A-->Agent\n');
      expect(merged.status).toBe(200);
      expect(merged.body).toMatchObject({ outcome: 'merged_first', saved: true });

      chmodSync(file, 0o000);
      cleanups.push(() => chmodSync(file, 0o644));
      const held = await write('graph TD\n  A-->Held\n');
      expect(held.status).toBe(200);
      expect(held.body).toMatchObject({
        outcome: 'projection_held',
        saved: false,
        nextStep: 're_read',
      });
    },
    60_000,
  );

  test('a Mermaid undo whose save runs at once reports that save, never applied', async () => {
    const server = await boot({ maxDebounce: 0 });
    const { docName, file, write } = await seedMermaid(server);
    const written = await write('graph TD\n  A-->C\n');
    expect(written.body).toMatchObject({ outcome: 'applied' });
    const notText = Buffer.from([0x67, 0x72, 0xff, 0xfe, 0x0a]);
    writeFileSync(file, notText);

    const undo = await undoLast(server, docName, written);
    expect(undo.status).toBe(200);
    expect(undo.body).toEqual({
      document: expect.objectContaining({ kind: 'document', path: docName }),
      undoneSteps: 1,
      undone: true,
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
      detail:
        'The file on disk is not valid UTF-8 text. The undo is kept in the document. OpenKnowledge does not write over it, and no save runs until someone saves the file as text again. Tell the user which file it is. Do not repeat this undo.',
    });
    expect(readFileSync(file).equals(notText)).toBe(true);
    expect(liveText(server, docName)).toBe('graph TD\n  A-->B\n');
  }, 60_000);

  test('a page created under a template name is refused as a reserved name', async () => {
    const server = await boot();
    const name = `daily-${randomUUID()}`;
    const answer = await answerOf(
      await createPageRequest(server, {
        path: `__template__/notes/${name}.md`,
        content: '# Daily\n',
      }),
    );
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ code: 'RESERVED_DOC_NAME' });
    expect(answer.body.message).toContain(TEMPLATE_NAME_DETAIL);
  }, 60_000);
});

describe('an agent write whose own save meets an outside change', () => {
  test('is merged first when the save merges a change the pre-write merge read as unchanged', async () => {
    const server = await boot();
    const docName = `outcome-save-merged-${randomUUID()}`;
    publication.holdIntake(`${docName}.md`);
    const { file } = await seedAndOpen(server, docName);
    writeFileSync(file, '# Doc\n\nfirst paragraph   \n\nsecond paragraph\n');

    const answer = await append(server, docName, '\nagent line\n');
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      outcome: 'merged_first',
      saved: true,
      nextStep: 're_read',
    });
    expect(disk(file)).toBe('# Doc\n\nfirst paragraph   \n\nsecond paragraph\n\nagent line\n');
  }, 60_000);

  test('keeps both when the save finds the edited block also changed outside', async () => {
    const server = await boot();
    const docName = `outcome-save-both-${randomUUID()}`;
    publication.holdIntake(`${docName}.md`);
    const { file } = await seedAndOpen(server, docName);
    writeFileSync(file, '# Doc\n\nfirst paragraph   \n\nsecond paragraph\n');

    const answer = await patch(
      server,
      docName,
      'first paragraph',
      'first paragraph, edited by the agent',
    );
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      outcome: 'merged_first',
      saved: true,
      nextStep: 're_read',
    });
    expect(disk(file)).toBe(
      '# Doc\n\nfirst paragraph, edited by the agent   \n\nsecond paragraph\n',
    );
  }, 60_000);

  test('takes in a file that appeared under a document with no file of its own, and is merged first and saved', async () => {
    const server = await boot();
    const docName = `outcome-replaced-${randomUUID()}`;
    const file = join(server.contentDir, `${docName}.md`);
    publication.holdIntake(`${docName}.md`);
    await open(server, docName);
    expect(liveText(server, docName)).toBe('');
    writeFileSync(file, '# From another tool\n');

    const answer = await append(server, docName, '\nagent line\n');
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      outcome: 'merged_first',
      saved: true,
      nextStep: 're_read',
    });
    expect(disk(file)).toBe('# From another tool\n\nagent line\n');
  }, 60_000);

  test('an undo whose save merges an outside edit to another block is merged first and saved before it answers', async () => {
    const server = await boot();
    const docName = `outcome-undo-merged-${randomUUID()}`;
    publication.holdIntake(`${docName}.md`);
    const { file } = await seedAndOpen(server, docName);
    const written = await append(server, docName, '\nagent line\n');
    expect(written.body).toMatchObject({ outcome: 'applied', saved: true });
    expect(disk(file)).toBe(`${SEED}\nagent line\n`);
    writeFileSync(
      file,
      '# Doc\n\nfirst paragraph, edited outside\n\nsecond paragraph\n\nagent line\n',
    );

    const undo = await undoLast(server, docName, written);
    const onDisk = disk(file);
    expect(undo.status).toBe(200);
    expect(undo.body).toMatchObject({
      undone: true,
      outcome: 'merged_first',
      saved: true,
      nextStep: 're_read',
    });
    expect(onDisk).toBe('# Doc\n\nfirst paragraph, edited outside\n\nsecond paragraph\n');
  }, 60_000);
});

describe('a held save on a document with no file of its own', () => {
  test('lands the write in the document with its save held, whether a file appeared outside or none exists, and leaves the outside file as it is', async () => {
    const server = await boot();
    const withFile = `outcome-nobase-file-${randomUUID()}`;
    publication.holdIntake(`${withFile}.md`);
    await open(server, withFile);
    expect(liveText(server, withFile)).toBe('');
    writeFileSync(join(server.contentDir, `${withFile}.md`), '# From another tool\n');
    holdSave(withFile);
    const refused = await append(server, withFile, '\nagent line\n');
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({
      outcome: 'projection_held',
      saved: false,
      nextStep: 're_read',
    });
    expect(liveText(server, withFile)).toBe('# From another tool\n\nagent line\n');
    expect(disk(join(server.contentDir, `${withFile}.md`))).toBe('# From another tool\n');

    const noFile = `outcome-nobase-new-${randomUUID()}`;
    await open(server, noFile);
    holdSave(noFile);
    const held = await append(server, noFile, '\nagent line\n');
    expect(held.status).toBe(200);
    expect(held.body).toMatchObject({ outcome: 'projection_held', saved: false });
  }, 60_000);
});
