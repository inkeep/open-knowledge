import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getLogger } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  deletePage,
  makeFolderHostSandbox,
  movePage,
  unsettledObligations,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const PAGE = '# Fresh\n\nAgent text.\n';
const OUTSIDE = 'Outside text.\n';

async function writeDocument(
  host: LocalFolderHost,
  docName: string,
  content: string,
  position: 'append' | 'replace',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${docName}.md`, {
    content,
    mode: position,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function documentText(host: LocalFolderHost, docName: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  return rows.map(({ reason }) => reason);
}

function onDisk(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function newPageMeetingAnOutsideFile(page = 'fresh') {
  const sandbox = await makeFolderHostSandbox({ 'doc.md': '# Doc\n' }, 'ok-outside-file-hold-');
  onTestFinished(() => sandbox.close());
  const heldPublication = new Set([`${page}.md`]);
  const host = await sandbox.start({
    holdPublication: (relPath) => heldPublication.has(relPath),
  });
  expect((await writeDocument(host, page, PAGE, 'replace')).body).toMatchObject({
    outcome: 'projection_held',
  });
  const file = await sandbox.write(`${page}.md`, OUTSIDE);
  heldPublication.clear();
  const held = await writeDocument(host, page, 'More.\n', 'append');
  return { sandbox, host, file, held };
}

test('a new page whose first save meets a file at its path is held, and the write names the file and what releases it', async () => {
  const { sandbox, host, file, held } = await newPageMeetingAnOutsideFile();

  expect(held).toMatchObject({
    status: 200,
    body: { outcome: 'refused', saved: false, nextStep: 'none' },
  });
  expect(held.body.detail).toEqual(expect.stringContaining('fresh.md'));
  expect(held.body.detail).toEqual(
    expect.stringContaining(
      'fresh.md is a file OpenKnowledge did not write, at the path of a new page it has not written yet, ',
    ),
  );
  expect(held.body.detail).toEqual(
    expect.stringContaining('it comes in as a page of its own if renamed;'),
  );
  expect(held.body.detail).toEqual(
    expect.stringContaining(
      "renaming or removing that file, or making it hold exactly the page's text, releases the page. The edit is kept in the document.",
    ),
  );
  expect((await writeDocument(host, 'doc', 'Elsewhere.\n', 'append')).body).toMatchObject({
    saved: true,
  });
  await host.localBrain.files.reconcile();
  expect({
    file: await onDisk(file),
    doc: await onDisk(join(sandbox.folder, 'doc.md')),
    page: await documentText(host, 'fresh'),
  }).toEqual({
    file: OUTSIDE,
    doc: '# Doc\n\nElsewhere.\n',
    page: `${PAGE}\nMore.\n`,
  });
});

test('renaming the outside file away lets the next pass write the page, and the file becomes a page of its own', async () => {
  const { sandbox, host, file } = await newPageMeetingAnOutsideFile();

  await rename(file, join(sandbox.folder, 'moved-away.md'));
  await host.localBrain.files.reconcile();

  expect({
    file: await onDisk(file),
    moved: await documentText(host, 'moved-away'),
    conflicts: await openConflicts(host),
  }).toEqual({ file: `${PAGE}\nMore.\n`, moved: OUTSIDE, conflicts: [] });
  expect((await writeDocument(host, 'fresh', 'Third.\n', 'append')).body).toMatchObject({
    saved: true,
  });
  expect(await onDisk(file)).toBe(`${PAGE}\nMore.\n\nThird.\n`);
});

test('removing the outside file lets the next pass write the page', async () => {
  const { host, file } = await newPageMeetingAnOutsideFile();

  await rm(file);
  await host.localBrain.files.reconcile();

  expect({ file: await onDisk(file), conflicts: await openConflicts(host) }).toEqual({
    file: `${PAGE}\nMore.\n`,
    conflicts: [],
  });
  expect((await writeDocument(host, 'fresh', 'Third.\n', 'append')).body).toMatchObject({
    saved: true,
  });
  expect(await onDisk(file)).toBe(`${PAGE}\nMore.\n\nThird.\n`);
});

test('renaming the held page in the app to a free name lets the next pass write it there, and the outside file becomes a page of its own', async () => {
  const { sandbox, host, file } = await newPageMeetingAnOutsideFile();

  expect(await movePage(host, 'fresh.md', 'free.md')).toBe(200);
  await host.localBrain.files.reconcile();

  const free = join(sandbox.folder, 'free.md');
  expect({
    free: await onDisk(free),
    file: await onDisk(file),
    outside: await documentText(host, 'fresh'),
    conflicts: await openConflicts(host),
  }).toEqual({ free: `${PAGE}\nMore.\n`, file: OUTSIDE, outside: OUTSIDE, conflicts: [] });
  expect((await writeDocument(host, 'free', 'Third.\n', 'append')).body).toMatchObject({
    saved: true,
  });
  expect(await onDisk(free)).toBe(`${PAGE}\nMore.\n\nThird.\n`);
});

test('deleting the held page in the app settles the deletion, and the outside file stays a page of its own', async () => {
  const { host, file } = await newPageMeetingAnOutsideFile();

  expect(await deletePage(host, 'fresh.md')).toBe(200);
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    unsettled: await unsettledObligations(host),
    file: await onDisk(file),
    page: await documentText(host, 'fresh'),
  }).toEqual({ conflicts: [], unsettled: [], file: OUTSIDE, page: OUTSIDE });
});

test("rewriting the outside file to the page's exact text releases the page", async () => {
  const { host, file } = await newPageMeetingAnOutsideFile();

  await writeFile(file, await documentText(host, 'fresh'));
  await host.localBrain.files.reconcile();

  expect({ file: await onDisk(file), conflicts: await openConflicts(host) }).toEqual({
    file: `${PAGE}\nMore.\n`,
    conflicts: [],
  });
  expect((await writeDocument(host, 'fresh', 'Third.\n', 'append')).body).toMatchObject({
    saved: true,
  });
  expect(await onDisk(file)).toBe(`${PAGE}\nMore.\n\nThird.\n`);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  { page: 'fresh', locked: 'fresh.md' },
  { page: 'sub/fresh', locked: 'sub' },
])(
  'a held page stays held while $locked cannot be read, and its write still names the outside file',
  async ({ page, locked }) => {
    const { sandbox, host, file } = await newPageMeetingAnOutsideFile(page);
    const lockedPath = join(sandbox.folder, locked);
    const { mode } = await stat(lockedPath);
    await chmod(lockedPath, 0o000);
    onTestFinished(() => chmod(lockedPath, mode));

    const held = await writeDocument(host, page, 'Third.\n', 'append');
    await chmod(lockedPath, mode);

    expect(held).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(held.body.detail).toEqual(expect.stringContaining(`${page}.md`));
    expect({ file: await onDisk(file), page: await documentText(host, page) }).toEqual({
      file: OUTSIDE,
      page: `${PAGE}\nMore.\n\nThird.\n`,
    });
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder on a held page path that cannot be searched is logged once with the page, path and kind',
  async () => {
    const { sandbox, host } = await newPageMeetingAnOutsideFile('sub/fresh');
    const warn = vi.spyOn(getLogger('local-projector'), 'warn');
    onTestFinished(() => warn.mockRestore());
    const locked = join(sandbox.folder, 'sub');
    const { mode } = await stat(locked);
    await chmod(locked, 0o000);
    onTestFinished(() => chmod(locked, mode));

    await writeDocument(host, 'sub/fresh', 'Third.\n', 'append');
    await writeDocument(host, 'sub/fresh', 'Fourth.\n', 'append');
    await chmod(locked, mode);

    expect(
      warn.mock.calls
        .map(([fields]) => fields)
        .filter((fields) => (fields as { relPath?: unknown }).relPath === 'sub/fresh.md'),
    ).toEqual([
      expect.objectContaining({
        docId: expect.any(String),
        relPath: 'sub/fresh.md',
        kind: 'access-denied',
      }),
    ]);
  },
);
