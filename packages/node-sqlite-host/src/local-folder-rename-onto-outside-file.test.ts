import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import {
  deletePage,
  filesIn,
  makeFolderHostSandbox,
  movePage,
  unsettledObligations,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const SAVED = '# Old\n\nShared paragraph.\n\nTail.\n';
const OTHER = '# Other\n\nSomething else entirely.\n';
const OUTSIDE_AT_NEW_NAME =
  "renamed.md is a file OpenKnowledge did not write, at the path the page is being renamed to, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page";

function heldBy(cause: string): string {
  return `${cause}. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which file it is. Do not repeat this write.`;
}

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  return rows.map(({ reason }) => reason);
}

async function livePages(host: LocalFolderHost): Promise<{ name: string; doc_id: string }[]> {
  const { rows } = await host.localBrain.project.db.query<{ name: string; doc_id: string }>(
    "SELECT CASE WHEN name GLOB '*.mdx' THEN substr(name, 1, length(name) - 4) WHEN name GLOB '*.md' THEN substr(name, 1, length(name) - 3) ELSE name END AS name, doc_id FROM docs WHERE deleted_at IS NULL ORDER BY name",
    [],
  );
  return rows;
}

async function documentText(host: LocalFolderHost, documentPath: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function appendAsAgent(host: LocalFolderHost, documentPath: string, content: string) {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${documentPath}.md`, {
    content,
    mode: 'append',
  });
  expect(response.status).toBe(200);
  const answer = (await response.json()) as {
    readonly outcome: string;
    readonly saved: boolean;
    readonly nextStep: string;
    readonly detail?: string;
  };
  return {
    outcome: answer.outcome,
    saved: answer.saved,
    nextStep: answer.nextStep,
    detail: answer.detail,
  };
}

function onDisk(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

interface RenamedOntoOutsideFile {
  readonly host: LocalFolderHost;
  readonly folder: string;
  readonly oldFile: string;
  readonly newFile: string;
}

async function renamedOntoAnOutsideFile(): Promise<RenamedOntoOutsideFile> {
  const sandbox = await makeFolderHostSandbox({ 'old.md': SAVED }, 'ok-rename-onto-outside-');
  onTestFinished(() => sandbox.close());
  const unwritten = new Set(['renamed.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => unwritten.has(relPath) });
  const oldFile = join(sandbox.folder, 'old.md');
  const newFile = join(sandbox.folder, 'renamed.md');

  expect(await movePage(host, 'old.md', 'renamed.md')).toBe(200);
  writeFileSync(newFile, OTHER);
  await host.localBrain.files.reconcile();
  expect({ oldFile: onDisk(oldFile), newFile: onDisk(newFile) }).toEqual({
    oldFile: SAVED,
    newFile: OTHER,
  });

  unwritten.clear();
  await host.localBrain.files.reconcile();
  return { host, folder: sandbox.folder, oldFile, newFile };
}

const RELEASES = [
  {
    release: 'removing that file',
    act: ({ newFile }: RenamedOntoOutsideFile) => rmSync(newFile),
    elsewhere: undefined,
  },
  {
    release: 'renaming that file, which comes in as a page of its own',
    act: ({ newFile, folder }: RenamedOntoOutsideFile) =>
      renameSync(newFile, join(folder, 'other.md')),
    elsewhere: { documentPath: 'other', text: OTHER },
  },
  {
    release: "giving that file the page's text",
    act: async ({ host, newFile }: RenamedOntoOutsideFile) =>
      writeFileSync(newFile, await documentText(host, 'renamed')),
    elsewhere: undefined,
  },
] as const;

for (const { release, act, elsewhere } of RELEASES) {
  test(`a page renamed in the app onto a file file sync has not read yet answers refused, naming the file, and ${release} lands the page`, async () => {
    const renamed = await renamedOntoAnOutsideFile();
    const { host, oldFile, newFile } = renamed;

    const held = await appendAsAgent(host, 'renamed', 'Agent line.\n');
    await host.localBrain.files.reconcile();
    expect({
      held,
      again: await appendAsAgent(host, 'renamed', 'Second line.\n'),
      page: await documentText(host, 'renamed'),
      oldFile: onDisk(oldFile),
      newFile: onDisk(newFile),
    }).toEqual({
      held: {
        outcome: 'refused',
        saved: false,
        nextStep: 'none',
        detail: heldBy(OUTSIDE_AT_NEW_NAME),
      },
      again: {
        outcome: 'refused',
        saved: false,
        nextStep: 'none',
        detail: heldBy(OUTSIDE_AT_NEW_NAME),
      },
      page: `${SAVED}\nAgent line.\n\nSecond line.\n`,
      oldFile: SAVED,
      newFile: OTHER,
    });

    await act(renamed);
    await host.localBrain.files.reconcile();

    const next = await appendAsAgent(host, 'renamed', 'Next line.\n');
    const page = `${SAVED}\nAgent line.\n\nSecond line.\n\nNext line.\n`;
    expect({
      next: { outcome: next.outcome, saved: next.saved },
      page: await documentText(host, 'renamed'),
      conflicts: await openConflicts(host),
      oldFile: onDisk(oldFile),
      newFile: onDisk(newFile),
      elsewhere:
        elsewhere === undefined ? undefined : await documentText(host, elsewhere.documentPath),
    }).toEqual({
      next: { outcome: 'applied', saved: true },
      page,
      conflicts: [],
      oldFile: null,
      newFile: page,
      elsewhere: elsewhere?.text,
    });
  });
}

const RENAMED_AGAIN = [
  { toPath: 'old.md', documentPath: 'old' },
  { toPath: 'free.md', documentPath: 'free' },
] as const;

for (const { toPath, documentPath } of RENAMED_AGAIN) {
  test(`a page held by a file file sync had not read, renamed again in the app to ${toPath}, lands there, and the file comes in as a page of its own`, async () => {
    const { host, folder, newFile } = await renamedOntoAnOutsideFile();
    expect(await appendAsAgent(host, 'renamed', 'Agent line.\n')).toEqual({
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
      detail: heldBy(OUTSIDE_AT_NEW_NAME),
    });

    expect(await movePage(host, 'renamed.md', toPath)).toBe(200);
    await host.localBrain.files.reconcile();

    const next = await appendAsAgent(host, documentPath, 'Next line.\n');
    const page = `${SAVED}\nAgent line.\n\nNext line.\n`;
    expect({
      next: { outcome: next.outcome, saved: next.saved },
      page: await documentText(host, documentPath),
      conflicts: await openConflicts(host),
      files: filesIn(folder),
      landed: onDisk(join(folder, toPath)),
      outsidePage: await documentText(host, 'renamed'),
      newFile: onDisk(newFile),
    }).toEqual({
      next: { outcome: 'applied', saved: true },
      page,
      conflicts: [],
      files: [toPath, 'renamed.md'].sort(),
      landed: page,
      outsidePage: OTHER,
      newFile: OTHER,
    });
  });
}

test('deleting a page held by a file file sync had not read leaves the page deleted, removes its old file and leaves the outside file as a page of its own', async () => {
  const { host, oldFile, newFile } = await renamedOntoAnOutsideFile();
  const page = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'));
  expect({
    held: await appendAsAgent(host, 'renamed', 'Agent line.\n'),
    conflicts: await openConflicts(host),
  }).toEqual({
    held: {
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
      detail: heldBy(OUTSIDE_AT_NEW_NAME),
    },
    conflicts: ['external-edit'],
  });

  expect(await deletePage(host, 'renamed.md')).toBe(200);
  for (let pass = 0; pass < 3; pass += 1) await host.localBrain.files.reconcile();

  const pages = await livePages(host);
  expect({
    oldFile: onDisk(oldFile),
    newFile: onDisk(newFile),
    pages: pages.map(({ name }) => name),
    outsidePage: await documentText(host, 'renamed'),
    conflicts: await openConflicts(host),
    unsettled: await unsettledObligations(host),
  }).toEqual({
    oldFile: null,
    newFile: OTHER,
    pages: ['renamed'],
    outsidePage: OTHER,
    conflicts: [],
    unsettled: [],
  });
  expect(pages.map(({ doc_id }) => doc_id)).not.toContain(page);
});
