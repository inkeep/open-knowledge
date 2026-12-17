import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalFileSyncPass } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test } from 'vitest';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const INSIDE = '# Inside\n';
const EDITED = `${INSIDE}\nAgent text.\n`;

async function writeDocument(
  host: LocalFolderHost,
  documentPath: string,
  content: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${documentPath}.md`, {
    content,
    mode: 'append',
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function documentText(host: LocalFolderHost, documentPath: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

function heldFolders(pass: LocalFileSyncPass): string[] {
  return (pass.projection.heldFolders ?? []).map(({ relPath }) => relPath);
}

async function pageInAFolderMovedAsideAndReplaced() {
  const sandbox = await makeFolderHostSandbox({ 'sub/inside.md': INSIDE }, 'ok-moved-folder-hold-');
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const sub = join(sandbox.folder, 'sub');
  const moved = join(sandbox.folder, 'sub-old');
  const copy = join(sandbox.folder, 'sub-copy');
  await mkdir(copy);
  await writeFile(join(copy, 'inside.md'), INSIDE);
  await rename(sub, moved);
  await rename(copy, sub);
  expect(heldFolders(await host.localBrain.files.reconcile())).toEqual(['sub']);

  const write = await writeDocument(host, 'sub/inside', 'Agent text.\n');

  return { sandbox, host, sub, moved, write };
}

test('a write to a page whose folder was moved elsewhere in the brain and replaced by another folder says its save waits for a person, and names both folders', async () => {
  const { host, sub, moved, write } = await pageInAFolderMovedAsideAndReplaced();

  expect(write).toMatchObject({
    status: 200,
    body: { outcome: 'refused', saved: false, nextStep: 'none' },
  });
  expect(write.body.detail).toBe(
    'the folder OpenKnowledge saved at sub is now at sub-old, and a different folder is at sub; removing sub-old or moving it out of the brain, or removing sub, releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which folders they are. Do not repeat this write.',
  );
  expect(await documentText(host, 'sub/inside')).toBe(EDITED);

  expect(heldFolders(await host.localBrain.files.reconcile())).toEqual(['sub']);
  expect({
    copy: await readFile(join(sub, 'inside.md'), 'utf8'),
    original: await readFile(join(moved, 'inside.md'), 'utf8'),
  }).toEqual({ copy: INSIDE, original: INSIDE });
});

test.each([
  {
    release: 'removing sub-old',
    act: ({ moved }: { moved: string }) => rm(moved, { recursive: true }),
  },
  {
    release: 'moving sub-old out of the project',
    act: ({ moved, sandbox }: { moved: string; sandbox: FolderHostSandbox }) =>
      rename(moved, join(sandbox.root, 'sub-old')),
  },
  {
    release: 'removing sub',
    act: ({ sub }: { sub: string }) => rm(sub, { recursive: true }),
  },
])(
  '$release releases a page held by a folder moved aside and replaced, and its edit reaches sub/inside.md',
  async ({ act }) => {
    const held = await pageInAFolderMovedAsideAndReplaced();
    expect(held.write.body).toMatchObject({ outcome: 'refused', nextStep: 'none' });

    await act(held);

    expect(heldFolders(await held.host.localBrain.files.reconcile())).toEqual([]);
    expect(await readFile(join(held.sub, 'inside.md'), 'utf8')).toBe(EDITED);
    expect((await writeDocument(held.host, 'sub/inside', 'More.\n')).body).toMatchObject({
      outcome: 'applied',
      saved: true,
    });
  },
);

test('a write to a page whose folder was deleted and recreated is saved by the next pass with no one acting', async () => {
  const sandbox = await makeFolderHostSandbox({ 'sub/inside.md': INSIDE }, 'ok-moved-folder-hold-');
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const sub = join(sandbox.folder, 'sub');
  const recreated = join(sandbox.folder, 'sub-new');
  await mkdir(recreated);
  await writeFile(join(recreated, 'inside.md'), INSIDE);
  await rm(sub, { recursive: true });
  await rename(recreated, sub);

  const { status, body } = await writeDocument(host, 'sub/inside', 'Agent text.\n');

  expect(status).toBe(200);
  expect([
    { outcome: 'projection_held', saved: false, nextStep: 're_read' },
    { outcome: 'applied', saved: true, nextStep: 'none' },
  ]).toContainEqual({ outcome: body.outcome, saved: body.saved, nextStep: body.nextStep });
  expect(heldFolders(await host.localBrain.files.reconcile())).toEqual([]);
  expect(await readFile(join(sub, 'inside.md'), 'utf8')).toBe(EDITED);
});
