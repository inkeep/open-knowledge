import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const TRACKED = '# Tracked\n';
const HELD = 'tra\\cked.md';

async function writeDocument(
  host: LocalFolderHost,
  docName: string,
  content: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${docName}.md`, {
    content,
    mode: 'append',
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

async function startOpened(sandbox: FolderHostSandbox): Promise<LocalFolderHost> {
  const host = await sandbox.start();
  await host.opening;
  return host;
}

function onDisk(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function pageRenamedToAHeldName() {
  const sandbox = await makeFolderHostSandbox({ 'tracked.md': TRACKED }, 'ok-held-name-write-');
  onTestFinished(() => sandbox.close());
  const host = await startOpened(sandbox);
  expect(await documentText(host, 'tracked')).toBe(TRACKED);
  const tracked = join(sandbox.folder, 'tracked.md');
  const held = join(sandbox.folder, HELD);
  await rename(tracked, held);
  expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
    { relPath: HELD, hazard: 'backslash', kind: 'document' },
  ]);
  const write = await writeDocument(host, 'tracked', 'Agent text.\n');
  return { sandbox, host, tracked, held, write };
}

test.skipIf(process.platform === 'win32')(
  'an agent write to a page renamed on disk to a name the host holds keeps the edit in the document, writes no file, and names the held file',
  async () => {
    const { host, tracked, held, write } = await pageRenamedToAHeldName();

    expect(write).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(write.body.detail).toEqual(expect.stringContaining(HELD));
    expect(write.body.detail).toEqual(expect.stringContaining('renaming it releases the page'));
    expect({
      tracked: await onDisk(tracked),
      held: await onDisk(held),
      page: await documentText(host, 'tracked'),
    }).toEqual({ tracked: null, held: TRACKED, page: `${TRACKED}\nAgent text.\n` });

    await host.localBrain.files.reconcile();
    expect({ tracked: await onDisk(tracked), held: await onDisk(held) }).toEqual({
      tracked: null,
      held: TRACKED,
    });
  },
);

async function lockedFolder(path: string): Promise<void> {
  const { mode } = await stat(path);
  await chmod(path, 0o000);
  onTestFinished(() =>
    chmod(path, mode).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    }),
  );
}

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an agent write to a page whose file may be in either of two held folders that cannot be read names both, and still names the one left once the other is readable',
  async () => {
    const sandbox = await makeFolderHostSandbox({ 'tracked.md': TRACKED }, 'ok-held-name-write-');
    onTestFinished(() => sandbox.close());
    const host = await startOpened(sandbox);
    expect(await documentText(host, 'tracked')).toBe(TRACKED);
    const notes = join(sandbox.folder, 'no\\tes');
    const other = join(sandbox.folder, 'ot\\her');
    await mkdir(notes);
    await mkdir(other);
    await rename(join(sandbox.folder, 'tracked.md'), join(notes, 'tracked.md'));
    const { mode } = await stat(other);
    await lockedFolder(notes);
    await lockedFolder(other);
    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      { relPath: 'no\\tes', hazard: 'backslash', kind: 'folder' },
      { relPath: 'ot\\her', hazard: 'backslash', kind: 'folder' },
    ]);

    const both = await writeDocument(host, 'tracked', 'Agent text.\n');

    expect(both).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(both.body.detail).toBe(
      "OpenKnowledge cannot read no\\tes (EACCES) or ot\\her (EACCES), so it cannot tell whether the page's file is in no\\tes or ot\\her; making all of no\\tes and ot\\her readable releases the page, unless the page's file is there: the brain does not accept the name no\\tes on this computer (backslash); renaming it releases the page; or the brain does not accept the name ot\\her on this computer (backslash); renaming it releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which folders they are. Do not repeat this write.",
    );

    await chmod(other, mode);
    await host.localBrain.files.reconcile();
    const one = await writeDocument(host, 'tracked', 'More.\n');

    expect(one).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(one.body.detail).toBe(
      "OpenKnowledge cannot read no\\tes (EACCES), so it cannot tell whether the page's file is in no\\tes; making all of no\\tes readable releases the page, unless the page's file is there: the brain does not accept the name no\\tes on this computer (backslash); renaming it releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which folder it is. Do not repeat this write.",
    );
    expect(await documentText(host, 'tracked')).toBe(`${TRACKED}\nAgent text.\n\nMore.\n`);
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an agent write to a page whose file may be in a folder that cannot be read inside a held folder names the folder that cannot be read and the held folder separately',
  async () => {
    const sandbox = await makeFolderHostSandbox({ 'tracked.md': TRACKED }, 'ok-held-name-write-');
    onTestFinished(() => sandbox.close());
    const host = await startOpened(sandbox);
    expect(await documentText(host, 'tracked')).toBe(TRACKED);
    const inner = join(sandbox.folder, 'no\\tes', 'inner');
    await mkdir(inner, { recursive: true });
    await rename(join(sandbox.folder, 'tracked.md'), join(inner, 'tracked.md'));
    await lockedFolder(inner);
    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      { relPath: 'no\\tes', hazard: 'backslash', kind: 'folder' },
    ]);

    const write = await writeDocument(host, 'tracked', 'Agent text.\n');

    expect(write).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(write.body.detail).toBe(
      "OpenKnowledge cannot read no\\tes/inner (EACCES), so it cannot tell whether the page's file is in no\\tes; making all of no\\tes readable releases the page, unless the page's file is there: the brain does not accept the name no\\tes on this computer (backslash); renaming it releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which folders they are. Do not repeat this write.",
    );
  },
);

test.skipIf(process.platform === 'win32')(
  'an agent write to a page whose file comes back at its own path while the held file stays is saved to that file',
  async () => {
    const sandbox = await makeFolderHostSandbox({ 'tracked.md': TRACKED }, 'ok-held-name-write-');
    onTestFinished(() => sandbox.close());
    const host = await startOpened(sandbox);
    expect(await documentText(host, 'tracked')).toBe(TRACKED);
    const tracked = join(sandbox.folder, 'tracked.md');
    const held = join(sandbox.folder, HELD);
    await rename(tracked, held);
    const heldName = [{ relPath: HELD, hazard: 'backslash', kind: 'document' }];
    expect((await host.localBrain.files.reconcile()).heldNames).toEqual(heldName);
    await writeFile(tracked, TRACKED);
    expect((await host.localBrain.files.reconcile()).heldNames).toEqual(heldName);

    const write = await writeDocument(host, 'tracked', 'Agent text.\n');

    expect(write).toMatchObject({
      status: 200,
      body: { outcome: 'applied', saved: true, nextStep: 'none' },
    });
    expect({ tracked: await onDisk(tracked), held: await onDisk(held) }).toEqual({
      tracked: `${TRACKED}\nAgent text.\n`,
      held: TRACKED,
    });
  },
);

test.skipIf(process.platform === 'win32').each([
  { file: 'tracked.md', docName: 'tracked' },
  { file: 'renamed.md', docName: 'renamed' },
])(
  'renaming the held file to $file releases the page, and the edit reaches that file',
  async ({ file, docName }) => {
    const { sandbox, host, held } = await pageRenamedToAHeldName();
    const accepted = join(sandbox.folder, file);

    await rename(held, accepted);
    const released = await host.localBrain.files.reconcile();

    expect(released.heldNames).toBeUndefined();
    expect({
      files: (await readdir(sandbox.folder)).filter((name) => name.endsWith('.md')),
      file: await onDisk(accepted),
      page: await documentText(host, docName),
    }).toEqual({
      files: [file],
      file: `${TRACKED}\nAgent text.\n`,
      page: `${TRACKED}\nAgent text.\n`,
    });
    expect((await writeDocument(host, docName, 'More.\n')).body).toMatchObject({ saved: true });
    expect(await onDisk(accepted)).toBe(`${TRACKED}\nAgent text.\n\nMore.\n`);
  },
);

test.skipIf(process.platform === 'win32')(
  'an agent write to a page whose folder was renamed on disk to a name the host holds writes no file until the folder is renamed to a name the host accepts',
  async () => {
    const sandbox = await makeFolderHostSandbox(
      { 'notes/tracked.md': TRACKED },
      'ok-held-name-write-',
    );
    onTestFinished(() => sandbox.close());
    const host = await startOpened(sandbox);
    expect(await documentText(host, 'notes/tracked')).toBe(TRACKED);
    await rename(join(sandbox.folder, 'notes'), join(sandbox.folder, 'no\\tes'));
    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      { relPath: 'no\\tes', hazard: 'backslash', kind: 'folder' },
    ]);

    const write = await writeDocument(host, 'notes/tracked', 'Agent text.\n');

    expect(write).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(write.body.detail).toBe(
      'the brain does not accept the name no\\tes on this computer (backslash); renaming it releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which folder it is. Do not repeat this write.',
    );
    expect({
      notes: await onDisk(join(sandbox.folder, 'notes', 'tracked.md')),
      held: await onDisk(join(sandbox.folder, 'no\\tes', 'tracked.md')),
    }).toEqual({ notes: null, held: TRACKED });

    await rename(join(sandbox.folder, 'no\\tes'), join(sandbox.folder, 'renamed'));
    await host.localBrain.files.reconcile();

    expect({
      notes: await onDisk(join(sandbox.folder, 'notes', 'tracked.md')),
      renamed: await onDisk(join(sandbox.folder, 'renamed', 'tracked.md')),
      page: await documentText(host, 'renamed/tracked'),
    }).toEqual({
      notes: null,
      renamed: `${TRACKED}\nAgent text.\n`,
      page: `${TRACKED}\nAgent text.\n`,
    });
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an agent write to a page whose file was moved into a held folder that cannot be read writes no file, names that folder, and saves once the folder is readable and renamed',
  async () => {
    const sandbox = await makeFolderHostSandbox({ 'tracked.md': TRACKED }, 'ok-held-name-write-');
    onTestFinished(() => sandbox.close());
    const host = await startOpened(sandbox);
    expect(await documentText(host, 'tracked')).toBe(TRACKED);
    const tracked = join(sandbox.folder, 'tracked.md');
    const locked = join(sandbox.folder, 'no\\tes');
    await mkdir(locked);
    await rename(tracked, join(locked, 'tracked.md'));
    const { mode } = await stat(locked);
    await chmod(locked, 0o000);
    onTestFinished(() =>
      chmod(locked, mode).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      }),
    );
    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      { relPath: 'no\\tes', hazard: 'backslash', kind: 'folder' },
    ]);

    const write = await writeDocument(host, 'tracked', 'Agent text.\n');

    expect(write).toMatchObject({
      status: 200,
      body: { outcome: 'refused', saved: false, nextStep: 'none' },
    });
    expect(write.body.detail).toBe(
      "OpenKnowledge cannot read no\\tes (EACCES), so it cannot tell whether the page's file is in no\\tes; making all of no\\tes readable releases the page, unless the page's file is there: the brain does not accept the name no\\tes on this computer (backslash); renaming it releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which folder it is. Do not repeat this write.",
    );
    await host.localBrain.files.reconcile();
    expect({
      tracked: await onDisk(tracked),
      page: await documentText(host, 'tracked'),
    }).toEqual({ tracked: null, page: `${TRACKED}\nAgent text.\n` });

    await chmod(locked, mode);
    await rename(locked, join(sandbox.folder, 'renamed'));
    expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();

    expect({
      tracked: await onDisk(tracked),
      renamed: await onDisk(join(sandbox.folder, 'renamed', 'tracked.md')),
      page: await documentText(host, 'renamed/tracked'),
    }).toEqual({
      tracked: null,
      renamed: `${TRACKED}\nAgent text.\n`,
      page: `${TRACKED}\nAgent text.\n`,
    });
  },
);
