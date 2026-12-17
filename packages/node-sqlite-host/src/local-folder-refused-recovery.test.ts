import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { publicationArtifactPrefix } from '../../daemon/src/publication-artifact.test-helper.ts';
import {
  deletePage,
  documentHistoryById,
  documentIdOf,
  filesIn,
  makeFolderHostSandbox,
  movePage,
  unsettledObligations,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const landing = vi.hoisted(() => ({
  stopAt: undefined as string | undefined,
  beforeStop: undefined as (() => void) | undefined,
}));

const removal = vi.hoisted(() => ({
  interrupt: undefined as
    | {
        readonly via: 'rename' | 'unlink';
        readonly matches: (path: string) => boolean;
        readonly afterRemoving: boolean;
      }
    | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      const interrupt = removal.interrupt;
      if (interrupt?.via === 'rename' && interrupt.matches(from)) {
        removal.interrupt = undefined;
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), {
          code: 'EPERM',
        });
      }
      await server.tracedRename(from, to, publish);
      if (landing.stopAt === undefined || to !== landing.stopAt) return;
      const beforeStop = landing.beforeStop;
      landing.stopAt = undefined;
      landing.beforeStop = undefined;
      beforeStop?.();
      throw new Error('the host stopped right after the page landed at its new name');
    },
    tracedRm: async (...args: Parameters<typeof server.tracedRm>) => {
      const path = String(args[0]);
      const interrupt = removal.interrupt;
      if (interrupt?.via !== 'unlink' || !interrupt.matches(path)) return server.tracedRm(...args);
      removal.interrupt = undefined;
      if (interrupt.afterRemoving) await server.tracedRm(...args);
      throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), {
        code: 'EPERM',
      });
    },
  };
});

const SAVED = '# Old\n\nShared paragraph.\n\nTail.\n';
const OTHER = '# Other\n\nSomething else entirely.\n';
const OTHER_AGAIN = '# Other\n\nSomething else again.\n';
const INNER = '# Inner\n\nA page inside the folder.\n';
const RECOVERY_REFUSED = 'publication-recovery-refused:';
const NOT_A_FILE = 'renamed.md is not a file; renaming or removing what is there releases the page';
const A_LINK =
  "renamed.md is a symbolic link; removing it, or replacing it with a file that holds exactly the page's text, releases the page";
const LINK_ON_ITS_FOLDER =
  'sub is a symbolic link; replacing it with the folder itself releases the page';
const FILE_FOR_ITS_FOLDER =
  "sub is not a folder, though the page's new path needs one there; removing it releases the page";
const LINK_ON_ITS_FOLDER_AFTER_A_MOVE =
  'sub is a symbolic link where sub/renamed.md, the path an earlier rename of the page stopped at, needs a folder; replacing it with the folder itself releases the page';
const FILE_FOR_ITS_FOLDER_AFTER_A_MOVE =
  'sub is not a folder, though sub/renamed.md, the path an earlier rename of the page stopped at, needs one there; removing it releases the page';
const HARD_LINKED =
  'renamed.md has more than one hard link; removing the extra links releases the page';
const CHANGED_OUTSIDE =
  "renamed.md changed outside OpenKnowledge while the page was being renamed to it, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page";

function heldBy(cause: string, held: 'file' | 'folder' = 'file'): string {
  return `${cause}. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which ${held} it is. Do not repeat this write.`;
}

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  return rows.map(({ reason }) => reason);
}

async function publicationsInFlight(host: LocalFolderHost): Promise<number> {
  const { rows } = await host.localBrain.project.db.query<{ count: number }>(
    "SELECT count(*) AS count FROM pending_op WHERE op_id = 'ok:publication:v1'",
    [],
  );
  return rows[0]?.count ?? 0;
}

async function storedFolders(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ name: string }>(
    'SELECT name FROM folders WHERE deleted_at IS NULL ORDER BY name',
    [],
  );
  return rows.map(({ name }) => name);
}

async function livePages(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ name: string }>(
    "SELECT CASE WHEN name GLOB '*.mdx' THEN substr(name, 1, length(name) - 4) WHEN name GLOB '*.md' THEN substr(name, 1, length(name) - 3) ELSE name END AS name FROM docs WHERE deleted_at IS NULL ORDER BY name",
    [],
  );
  return rows.map(({ name }) => name);
}

async function pageTextIfAny(host: LocalFolderHost, documentPath: string): Promise<string | null> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (response.status === 404) return null;
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function documentText(host: LocalFolderHost, documentPath: string): Promise<string> {
  const text = await pageTextIfAny(host, documentPath);
  if (text === null) throw new Error(`${documentPath} is not a page`);
  return text;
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
    readonly detail: string | null;
  };
  return {
    outcome: answer.outcome,
    saved: answer.saved,
    nextStep: answer.nextStep,
    detail: answer.detail,
  };
}

function entryAt(path: string): 'file' | 'folder' | 'link' | 'absent' {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return 'absent';
  return entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'folder' : 'file';
}

function textAt(path: string): string {
  const entry = entryAt(path);
  return entry === 'file' ? readFileSync(path, 'utf8') : entry;
}

interface StoppedRename {
  readonly host: LocalFolderHost;
  readonly folder: string;
  readonly root: string;
  readonly newFile: string;
  readonly documentPath: string;
  releaseIntake(): void;
}

async function renameStoppedOnArrival(
  replaceNewFile: (paths: { readonly newFile: string; readonly root: string }) => void,
  toPath = 'renamed.md',
  fromPath = 'old.md',
  otherFiles: Readonly<Record<string, string>> = {},
): Promise<StoppedRename> {
  const sandbox = await makeFolderHostSandbox(
    { ...otherFiles, [fromPath]: SAVED },
    'ok-refused-recovery-',
  );
  onTestFinished(() => sandbox.close());
  let intakeHeld = true;
  const host = await sandbox.start({ holdIntake: (relPath) => intakeHeld && relPath === fromPath });
  const newFile = join(sandbox.folder, toPath);
  onTestFinished(() => {
    landing.stopAt = undefined;
    landing.beforeStop = undefined;
  });
  landing.stopAt = newFile;
  landing.beforeStop = () => replaceNewFile({ newFile, root: sandbox.root });

  expect(await movePage(host, fromPath, toPath)).toBe(200);
  await host.localBrain.files.reconcile();

  expect(landing.stopAt).toBeUndefined();
  return {
    host,
    folder: sandbox.folder,
    root: sandbox.root,
    newFile,
    documentPath: toPath.replace(/\.md$/, ''),
    releaseIntake: () => {
      intakeHeld = false;
    },
  };
}

async function landed(stopped: StoppedRename) {
  const { host, newFile, documentPath } = stopped;
  const next = await appendAsAgent(host, documentPath, 'Next line.\n');
  const page = await documentText(host, documentPath);
  return {
    next: { outcome: next.outcome, saved: next.saved },
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    entry: entryAt(newFile),
    fileHoldsThePage: entryAt(newFile) === 'file' && readFileSync(newFile, 'utf8') === page,
    keptTheHeldEdit: page.includes('Agent line.'),
  };
}

const LANDED = {
  next: { outcome: 'applied', saved: true },
  conflicts: [],
  publicationsInFlight: 0,
  entry: 'file',
  fileHoldsThePage: true,
  keptTheHeldEdit: true,
};

function folderAt({ newFile }: { readonly newFile: string }): void {
  rmSync(newFile);
  mkdirSync(newFile);
  writeFileSync(join(newFile, 'inner.md'), INNER);
}

async function folderAtTheNewName(): Promise<StoppedRename> {
  const stopped = await renameStoppedOnArrival(folderAt);
  const answer = await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n');
  expect({
    answer,
    refusedRecovery: (await openConflicts(stopped.host)).some((reason) =>
      reason.startsWith(RECOVERY_REFUSED),
    ),
    storedFolders: await storedFolders(stopped.host),
    pages: await livePages(stopped.host),
  }).toEqual({
    answer: { outcome: 'refused', saved: false, nextStep: 'none', detail: heldBy(NOT_A_FILE) },
    refusedRecovery: true,
    storedFolders: [],
    pages: ['renamed'],
  });
  return stopped;
}

test('a renamed page whose stopped publication finds a folder at its new name answers refused, naming the folder, and removing the folder lands the page', async () => {
  const stopped = await folderAtTheNewName();

  rmSync(stopped.newFile, { recursive: true });
  await stopped.host.localBrain.files.reconcile();

  expect({
    ...(await landed(stopped)),
    storedFolders: await storedFolders(stopped.host),
  }).toEqual({ ...LANDED, storedFolders: [] });
});

test('a renamed page whose stopped publication finds a folder at its new name lands once the folder is moved away, and the pages in the folder come in at its new name', async () => {
  const stopped = await folderAtTheNewName();

  renameSync(stopped.newFile, join(stopped.folder, 'moved'));
  await stopped.host.localBrain.files.reconcile();

  expect({
    ...(await landed(stopped)),
    inner: await documentText(stopped.host, 'moved/inner'),
    innerFile: readFileSync(join(stopped.folder, 'moved', 'inner.md'), 'utf8'),
  }).toEqual({ ...LANDED, inner: INNER, innerFile: INNER });
});

function linkAt({ newFile, root }: { readonly newFile: string; readonly root: string }): void {
  const target = join(root, 'outside-copy.md');
  writeFileSync(target, SAVED);
  rmSync(newFile);
  symlinkSync(target, newFile);
}

async function linkAtTheNewName(): Promise<StoppedRename> {
  const stopped = await renameStoppedOnArrival(linkAt);
  const answer = await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n');
  expect({
    answer,
    refusedRecovery: (await openConflicts(stopped.host)).some((reason) =>
      reason.startsWith(RECOVERY_REFUSED),
    ),
  }).toEqual({
    answer: { outcome: 'refused', saved: false, nextStep: 'none', detail: heldBy(A_LINK) },
    refusedRecovery: true,
  });
  return stopped;
}

test('a renamed page whose stopped publication finds a link at its new name answers refused, naming the link, and removing the link lands the page', async () => {
  const stopped = await linkAtTheNewName();

  rmSync(stopped.newFile);
  await stopped.host.localBrain.files.reconcile();

  expect(await landed(stopped)).toEqual(LANDED);
});

test("a renamed page whose stopped publication finds a link at its new name lands once the link is replaced by a file holding the page's text", async () => {
  const stopped = await linkAtTheNewName();

  const page = await documentText(stopped.host, 'renamed');
  rmSync(stopped.newFile);
  writeFileSync(stopped.newFile, page);
  await stopped.host.localBrain.files.reconcile();

  expect(await landed(stopped)).toEqual(LANDED);
});

test('a renamed page whose stopped publication finds a link at its new name lands once the link is replaced by the file it pointed to, which holds the text OpenKnowledge renamed it with', async () => {
  const stopped = await linkAtTheNewName();

  rmSync(stopped.newFile);
  renameSync(join(stopped.root, 'outside-copy.md'), stopped.newFile);
  await stopped.host.localBrain.files.reconcile();

  expect(await landed(stopped)).toEqual(LANDED);
});

test('a renamed page whose stopped publication finds its file hard-linked at its new name answers refused, naming the link, and removing the extra link lands the page', async () => {
  const stopped = await renameStoppedOnArrival(({ newFile, root }) =>
    linkSync(newFile, join(root, 'extra-link.md')),
  );
  const answer = await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n');
  expect({
    answer,
    refusedRecovery: (await openConflicts(stopped.host)).some((reason) =>
      reason.startsWith(RECOVERY_REFUSED),
    ),
  }).toEqual({
    answer: { outcome: 'refused', saved: false, nextStep: 'none', detail: heldBy(HARD_LINKED) },
    refusedRecovery: true,
  });

  rmSync(join(stopped.root, 'extra-link.md'));
  await stopped.host.localBrain.files.reconcile();

  expect(await landed(stopped)).toEqual(LANDED);
});

test('a renamed page whose stopped publication finds its old file written again by another app, before file sync reads it, answers refused with no detail', async () => {
  const stopped = await renameStoppedOnArrival(({ newFile }) =>
    writeFileSync(join(dirname(newFile), 'old.md'), OTHER),
  );

  expect({
    answer: await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n'),
    conflicts: await openConflicts(stopped.host),
    publicationsInFlight: await publicationsInFlight(stopped.host),
  }).toEqual({
    answer: { outcome: 'refused', saved: false, nextStep: 'none', detail: null },
    conflicts: ['rename-versus-external-edit'],
    publicationsInFlight: 1,
  });
});

const PARENTS_OF_THE_NEW_PATH = [
  {
    parent: 'a link',
    replace: (sub: string, moved: string) => symlinkSync(moved, sub),
    detail: heldBy(LINK_ON_ITS_FOLDER, 'folder'),
    detailAfterAMove: heldBy(LINK_ON_ITS_FOLDER_AFTER_A_MOVE, 'folder'),
  },
  {
    parent: 'a file',
    replace: (sub: string) => writeFileSync(sub, OTHER),
    detail: heldBy(FILE_FOR_ITS_FOLDER),
    detailAfterAMove: heldBy(FILE_FOR_ITS_FOLDER_AFTER_A_MOVE),
  },
] as const;

for (const { parent, replace, detail } of PARENTS_OF_THE_NEW_PATH) {
  test(`a renamed page whose stopped publication finds ${parent} where a folder of its new path was answers refused, naming it, and removing it lands the page`, async () => {
    const stopped = await renameStoppedOnArrival(({ newFile, root }) => {
      const sub = dirname(newFile);
      const moved = join(root, 'moved-sub');
      renameSync(sub, moved);
      replace(sub, moved);
    }, 'sub/renamed.md');
    const answer = await appendAsAgent(stopped.host, stopped.documentPath, 'Agent line.\n');
    expect(answer).toEqual({
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
      detail,
    });

    rmSync(dirname(stopped.newFile));
    await stopped.host.localBrain.files.reconcile();

    expect(await landed(stopped)).toEqual(LANDED);
  });
}

test('a renamed page whose stopped publication finds a link where its folder of pages was answers refused, naming the link, and replacing the link with the folder itself lands the page and keeps the other pages', async () => {
  const stopped = await renameStoppedOnArrival(
    ({ newFile, root }) => {
      const sub = dirname(newFile);
      const moved = join(root, 'moved-sub');
      renameSync(sub, moved);
      symlinkSync(moved, sub);
    },
    'sub/renamed.md',
    'old.md',
    { 'sub/inner.md': INNER },
  );
  expect(await appendAsAgent(stopped.host, stopped.documentPath, 'Agent line.\n')).toEqual({
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: heldBy(LINK_ON_ITS_FOLDER, 'folder'),
  });

  const sub = dirname(stopped.newFile);
  rmSync(sub);
  renameSync(join(stopped.root, 'moved-sub'), sub);
  await stopped.host.localBrain.files.reconcile();

  expect({
    ...(await landed(stopped)),
    inner: await documentText(stopped.host, 'sub/inner'),
    innerFile: readFileSync(join(sub, 'inner.md'), 'utf8'),
  }).toEqual({ ...LANDED, inner: INNER, innerFile: INNER });
});

const OTHER_TEXT_ARRIVALS = [
  {
    arrival: 'a link that is then replaced by a file with other text',
    stop: linkAt,
    afterStop: async ({ host, newFile }: StoppedRename) => {
      rmSync(newFile);
      writeFileSync(newFile, OTHER);
      await host.localBrain.files.reconcile();
    },
  },
  {
    arrival: 'its file rewritten with other text',
    stop: ({ newFile }: { readonly newFile: string }) => writeFileSync(newFile, OTHER),
    afterStop: async () => undefined,
  },
] as const;

const RELEASES = [
  {
    release: 'removing that file',
    act: ({ newFile }: StoppedRename) => rmSync(newFile),
    elsewhere: undefined,
  },
  {
    release: 'renaming that file, which comes in as a page of its own',
    act: ({ newFile, folder }: StoppedRename) => renameSync(newFile, join(folder, 'other.md')),
    elsewhere: { documentPath: 'other', text: OTHER },
  },
  {
    release: "giving that file the page's text",
    act: async ({ host, newFile }: StoppedRename) =>
      writeFileSync(newFile, await documentText(host, 'renamed')),
    elsewhere: undefined,
  },
] as const;

for (const { arrival, stop, afterStop } of OTHER_TEXT_ARRIVALS) {
  for (const { release, act, elsewhere } of RELEASES) {
    test(`a renamed page whose stopped publication finds ${arrival} at its new name answers refused, naming the file, and ${release} lands the page`, async () => {
      const stopped = await renameStoppedOnArrival(stop);
      await afterStop(stopped);

      const answer = await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n');
      expect({
        answer,
        destinationChanged: (await openConflicts(stopped.host)).includes(
          'publication-destination-changed',
        ),
      }).toEqual({
        answer: {
          outcome: 'refused',
          saved: false,
          nextStep: 'none',
          detail: heldBy(CHANGED_OUTSIDE),
        },
        destinationChanged: true,
      });

      await act(stopped);
      await stopped.host.localBrain.files.reconcile();

      expect({
        ...(await landed(stopped)),
        elsewhere:
          elsewhere === undefined
            ? undefined
            : await documentText(stopped.host, elsewhere.documentPath),
      }).toEqual({ ...LANDED, elsewhere: elsewhere?.text });
    });
  }
}

async function changedOutsideWhileStopped(): Promise<StoppedRename> {
  const stopped = await renameStoppedOnArrival(({ newFile }) => writeFileSync(newFile, OTHER));
  expect(await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n')).toEqual({
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: heldBy(CHANGED_OUTSIDE),
  });
  return stopped;
}

const RENAMED_AGAIN = [
  { toPath: 'old.md', documentPath: 'old' },
  { toPath: 'free.md', documentPath: 'free' },
] as const;

for (const { toPath, documentPath } of RENAMED_AGAIN) {
  test(`a renamed page whose stopped publication finds its file rewritten with other text, renamed again in the app to ${toPath}, lands there on the next pass, and the file comes in as a page of its own`, async () => {
    const { host, folder, newFile } = await changedOutsideWhileStopped();

    expect(await movePage(host, 'renamed.md', toPath)).toBe(200);
    await host.localBrain.files.reconcile();

    const next = await appendAsAgent(host, documentPath, 'Next line.\n');
    const page = `${SAVED}\nAgent line.\n\nNext line.\n`;
    expect({
      next: { outcome: next.outcome, saved: next.saved },
      page: await pageTextIfAny(host, documentPath),
      conflicts: await openConflicts(host),
      publicationsInFlight: await publicationsInFlight(host),
      pages: await livePages(host),
      files: filesIn(folder),
      landed:
        entryAt(join(folder, toPath)) === 'file'
          ? readFileSync(join(folder, toPath), 'utf8')
          : null,
      outsidePage: await pageTextIfAny(host, 'renamed'),
      outsideFile: readFileSync(newFile, 'utf8'),
    }).toEqual({
      next: { outcome: 'applied', saved: true },
      page,
      conflicts: [],
      publicationsInFlight: 0,
      pages: [documentPath, 'renamed'].sort(),
      files: [toPath, 'renamed.md'].sort(),
      landed: page,
      outsidePage: OTHER,
      outsideFile: OTHER,
    });
  });
}

test('a renamed page whose stopped publication finds its file rewritten with other text records no new conflict on later passes while it is edited and stays held', async () => {
  const { host, newFile } = await changedOutsideWhileStopped();
  await host.localBrain.files.reconcile();
  const held = await openConflicts(host);

  const passes: { answer: string | null; conflicts: string[] }[] = [];
  for (const line of ['First.\n', 'Second.\n', 'Third.\n']) {
    const answer = await appendAsAgent(host, 'renamed', line);
    await host.localBrain.files.reconcile();
    passes.push({ answer: answer.detail, conflicts: await openConflicts(host) });
  }

  const stillHeld = { answer: heldBy(CHANGED_OUTSIDE), conflicts: held };
  expect({ passes, outsideFile: readFileSync(newFile, 'utf8') }).toEqual({
    passes: [stillHeld, stillHeld, stillHeld],
    outsideFile: OTHER,
  });
});

async function keptVersions(
  host: LocalFolderHost,
  relPath: string,
  reason: string,
): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ bytes: Uint8Array }>(
    'SELECT bytes FROM recovery_version WHERE rel_path = ? AND reason = ?',
    [relPath, reason],
  );
  return rows.map(({ bytes }) => Buffer.from(bytes).toString('utf8')).sort();
}

test('a renamed page whose stopped publication finds its file rewritten with other text records the next text another app writes there, once', async () => {
  const { host, newFile } = await changedOutsideWhileStopped();
  await host.localBrain.files.reconcile();
  const held = await openConflicts(host);

  writeFileSync(newFile, OTHER_AGAIN);
  const passes: string[][] = [];
  for (let pass = 0; pass < 2; pass += 1) {
    await host.localBrain.files.reconcile();
    passes.push(await openConflicts(host));
  }

  const recorded = [...held, 'publication-destination-changed'];
  expect({
    passes,
    kept: await keptVersions(host, 'renamed.md', 'publication-destination-changed'),
    answer: (await appendAsAgent(host, 'renamed', 'Agent line again.\n')).detail,
    outsideFile: readFileSync(newFile, 'utf8'),
  }).toEqual({
    passes: [recorded, recorded],
    kept: [OTHER, OTHER_AGAIN].sort(),
    answer: heldBy(CHANGED_OUTSIDE),
    outsideFile: OTHER_AGAIN,
  });
});

test('deleting a renamed page whose stopped publication finds its file rewritten with other text leaves the page deleted, removes its old file and leaves the outside file as a page of its own', async () => {
  const { host, folder, newFile } = await changedOutsideWhileStopped();
  const page = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'));

  expect(await deletePage(host, 'renamed.md')).toBe(200);
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    unsettled: await unsettledObligations(host),
    pages: await livePages(host),
    files: filesIn(folder),
    outsidePage: await pageTextIfAny(host, 'renamed'),
    outsidePageIsTheDeletedPage:
      host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md')) === page,
    outsideFile: readFileSync(newFile, 'utf8'),
  }).toEqual({
    conflicts: [],
    publicationsInFlight: 0,
    unsettled: [],
    pages: ['renamed'],
    files: ['renamed.md'],
    outsidePage: OTHER,
    outsidePageIsTheDeletedPage: false,
    outsideFile: OTHER,
  });
});

async function historyTexts(host: LocalFolderHost, documentPath: string): Promise<string[]> {
  return historyTextsById(host, await documentIdOf(host, `${documentPath}.md`));
}

async function historyTextsById(host: LocalFolderHost, documentId: string): Promise<string[]> {
  const { status, versions } = await documentHistoryById(host, documentId);
  expect(status).toBe(200);
  const texts: string[] = [];
  for (const { version } of versions) {
    const read = await fetch(
      `${host.url}/v1/brains/local/documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(version)}`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(read.status).toBe(200);
    texts.push(((await read.json()) as { content: string }).content);
  }
  return texts;
}

async function oldFileRewrittenWhileStopped(): Promise<StoppedRename> {
  const stopped = await renameStoppedOnArrival(({ newFile }) =>
    writeFileSync(join(dirname(newFile), 'old.md'), OTHER),
  );
  expect({
    answer: await appendAsAgent(stopped.host, 'renamed', 'Agent line.\n'),
    conflicts: await openConflicts(stopped.host),
  }).toEqual({
    answer: { outcome: 'refused', saved: false, nextStep: 'none', detail: null },
    conflicts: ['rename-versus-external-edit'],
  });
  return stopped;
}

const MERGED = `${OTHER}\nAgent line.\n\nNext line.\n`;

for (const { toPath, documentPath } of RENAMED_AGAIN) {
  test(`a renamed page whose stopped rename met another app's rewrite of its old file, renamed again in the app to ${toPath} before file sync reads that file, lands there with that text merged in and leaves no copy at the name the rename stopped at`, async () => {
    const stopped = await oldFileRewrittenWhileStopped();
    const { host, folder } = stopped;

    expect(await movePage(host, 'renamed.md', toPath)).toBe(200);
    stopped.releaseIntake();
    await host.localBrain.files.reconcile();

    const next = await appendAsAgent(host, documentPath, 'Next line.\n');
    expect({
      next: { outcome: next.outcome, saved: next.saved },
      page: await pageTextIfAny(host, documentPath),
      conflicts: await openConflicts(host),
      publicationsInFlight: await publicationsInFlight(host),
      unsettled: await unsettledObligations(host),
      pages: await livePages(host),
      files: filesIn(folder),
      landed:
        entryAt(join(folder, toPath)) === 'file'
          ? readFileSync(join(folder, toPath), 'utf8')
          : null,
      renameTextInHistory: (await historyTexts(host, documentPath)).includes(SAVED),
    }).toEqual({
      next: { outcome: 'applied', saved: true },
      page: MERGED,
      conflicts: [],
      publicationsInFlight: 0,
      unsettled: [],
      pages: [documentPath],
      files: [toPath],
      landed: MERGED,
      renameTextInHistory: true,
    });
  });
}

test("deleting a renamed page whose stopped rename met another app's rewrite of its old file, before file sync reads that file, leaves the page deleted, removes the file the rename wrote and keeps the other app's file as a page of its own", async () => {
  const stopped = await oldFileRewrittenWhileStopped();
  const { host, folder } = stopped;
  const page = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'));
  const renamedId = await documentIdOf(host, 'renamed.md');

  expect(await deletePage(host, 'renamed.md')).toBe(200);
  stopped.releaseIntake();
  for (let pass = 0; pass < 3; pass += 1) await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    unsettled: await unsettledObligations(host),
    pages: await livePages(host),
    files: filesIn(folder),
    outsidePage: await pageTextIfAny(host, 'old'),
    outsidePageIsTheDeletedPage:
      host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('old.md')) === page,
    renameTextInHistory: (await historyTextsById(host, renamedId)).includes(SAVED),
  }).toEqual({
    conflicts: [],
    publicationsInFlight: 0,
    unsettled: [],
    pages: ['old'],
    files: ['old.md'],
    outsidePage: OTHER,
    outsidePageIsTheDeletedPage: false,
    renameTextInHistory: true,
  });
});

test("a renamed page whose stopped rename met another app's rewrite of its old file keeps other text written at the name the rename stopped at as a page of its own when it is renamed again", async () => {
  const stopped = await oldFileRewrittenWhileStopped();
  const { host, folder, newFile } = stopped;
  writeFileSync(newFile, OTHER_AGAIN);
  await host.localBrain.files.reconcile();

  expect(await movePage(host, 'renamed.md', 'free.md')).toBe(200);
  stopped.releaseIntake();
  await host.localBrain.files.reconcile();

  const next = await appendAsAgent(host, 'free', 'Next line.\n');
  expect({
    next: { outcome: next.outcome, saved: next.saved },
    page: await pageTextIfAny(host, 'free'),
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    unsettled: await unsettledObligations(host),
    pages: await livePages(host),
    files: filesIn(folder),
    outsidePage: await pageTextIfAny(host, 'renamed'),
    outsideFile: readFileSync(newFile, 'utf8'),
  }).toEqual({
    next: { outcome: 'applied', saved: true },
    page: MERGED,
    conflicts: [],
    publicationsInFlight: 0,
    unsettled: [],
    pages: ['free', 'renamed'],
    files: ['free.md', 'renamed.md'],
    outsidePage: OTHER_AGAIN,
    outsideFile: OTHER_AGAIN,
  });
});

const KEPT_AT_THE_STOPPED_NAME = [
  {
    what: 'a second hard link to the file the rename wrote',
    replace: ({ newFile, root }: { readonly newFile: string; readonly root: string }) =>
      linkSync(newFile, join(root, 'extra-link.md')),
    kept: (newFile: string) =>
      entryAt(newFile) === 'file'
        ? { text: readFileSync(newFile, 'utf8'), links: lstatSync(newFile).nlink }
        : entryAt(newFile),
    expected: { text: SAVED, links: 2 },
    otherPages: [],
  },
  {
    what: 'a folder',
    replace: folderAt,
    kept: (newFile: string) =>
      entryAt(newFile) === 'folder'
        ? { files: filesIn(newFile), inner: readFileSync(join(newFile, 'inner.md'), 'utf8') }
        : entryAt(newFile),
    expected: { files: ['inner.md'], inner: INNER },
    otherPages: ['inner'],
  },
];

for (const { what, replace, kept, expected } of KEPT_AT_THE_STOPPED_NAME) {
  test(`deleting a renamed page whose stopped rename met another app's rewrite of its old file leaves ${what} at the name the rename stopped at as it is`, async () => {
    const stopped = await oldFileRewrittenWhileStopped();
    const { host, newFile } = stopped;
    replace(stopped);
    await host.localBrain.files.reconcile();

    expect(await deletePage(host, 'renamed.md')).toBe(200);
    stopped.releaseIntake();
    for (let pass = 0; pass < 3; pass += 1) await host.localBrain.files.reconcile();

    expect({
      kept: kept(newFile),
      deletedPageBack: (await livePages(host)).includes('renamed'),
    }).toEqual({ kept: expected, deletedPageBack: false });
  });
}

async function createPageHolding(host: LocalFolderHost, path: string, content: string) {
  const created = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ path, content: '' }),
  });
  expect(created.status).toBe(201);
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    path,
    { content, mode: 'replace' },
    { create: false },
  );
  expect(response.status).toBe(200);
  const answer = (await response.json()) as { readonly outcome: string; readonly saved: boolean };
  return { outcome: answer.outcome, saved: answer.saved };
}

async function pageCreatedAtTheStoppedNameWhileOldFolderHeld() {
  const stopped = await renameStoppedOnArrival(
    ({ newFile }) => writeFileSync(join(dirname(newFile), 'sub', 'old.md'), OTHER),
    'renamed.md',
    'sub/old.md',
  );
  const { host, folder, newFile } = stopped;
  expect((await appendAsAgent(host, 'renamed', 'Agent line.\n')).outcome).toBe('refused');
  const sub = join(folder, 'sub');
  const away = join(folder, 'sub-away');
  const copy = join(folder, 'sub-copy');
  mkdirSync(copy);
  writeFileSync(join(copy, 'old.md'), OTHER);
  renameSync(sub, away);
  renameSync(copy, sub);
  const held = await host.localBrain.files.reconcile();
  expect(held.projection.heldFolders?.map(({ relPath }) => relPath)).toEqual(['sub']);

  expect(await movePage(host, 'renamed.md', 'free.md')).toBe(200);
  expect(await createPageHolding(host, 'renamed.md', SAVED)).toEqual({
    outcome: 'applied',
    saved: true,
  });
  await host.localBrain.files.reconcile();
  expect({
    publicationsInFlight: await publicationsInFlight(host),
    newFile: readFileSync(newFile, 'utf8'),
  }).toEqual({ publicationsInFlight: 1, newFile: SAVED });

  return {
    ...stopped,
    restoreOldFolder: () => {
      rmSync(sub, { recursive: true });
      renameSync(away, sub);
    },
  };
}

async function bothPagesBesideTheStoppedName({ host, newFile }: StoppedRename) {
  return {
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    unsettled: await unsettledObligations(host),
    pages: await livePages(host),
    newPage: await pageTextIfAny(host, 'renamed'),
    newFile: entryAt(newFile) === 'file' ? readFileSync(newFile, 'utf8') : entryAt(newFile),
    movedPage: await pageTextIfAny(host, 'free'),
  };
}

const BOTH_PAGES_KEPT = {
  conflicts: [],
  publicationsInFlight: 0,
  unsettled: [],
  pages: ['free', 'renamed'],
  newPage: SAVED,
  newFile: SAVED,
  movedPage: `${OTHER}\nAgent line.\n`,
};

test('a page created at the name a stopped rename stopped at, holding exactly the text that rename wrote, keeps its file when the renamed page moves on while its old folder is held', async () => {
  const stopped = await pageCreatedAtTheStoppedNameWhileOldFolderHeld();

  stopped.restoreOldFolder();
  stopped.releaseIntake();
  for (let pass = 0; pass < 3; pass += 1) await stopped.host.localBrain.files.reconcile();

  expect(await bothPagesBesideTheStoppedName(stopped)).toEqual(BOTH_PAGES_KEPT);
});

const THROWS_WHILE_RETIRING = {
  when: "the retirement throws once while it removes the publication's draft file",
  via: 'unlink',
  at: (newFile: string) => (path: string) =>
    path.startsWith(publicationArtifactPrefix(newFile, 'draft')),
  afterRemoving: false,
} as const;

const INTERRUPTIONS = [
  {
    when: 'moving away the file the rename wrote is refused once',
    via: 'rename',
    at: (newFile: string) => (path: string) => path === newFile,
    afterRemoving: false,
  },
  {
    when: 'the retirement throws once right after removing the file the rename wrote',
    via: 'unlink',
    at: (newFile: string) => (path: string) =>
      path.startsWith(publicationArtifactPrefix(newFile, 'aside')),
    afterRemoving: true,
  },
  THROWS_WHILE_RETIRING,
] as const;

const MOVES_ON = [
  {
    how: 'deleted',
    act: (host: LocalFolderHost) => deletePage(host, 'renamed.md'),
    page: 'old',
    file: 'old.md',
  },
  {
    how: 'renamed again to free.md',
    act: (host: LocalFolderHost) => movePage(host, 'renamed.md', 'free.md'),
    page: 'free',
    file: 'free.md',
  },
  {
    how: 'renamed back to old.md',
    act: (host: LocalFolderHost) => movePage(host, 'renamed.md', 'old.md'),
    page: 'old',
    file: 'old.md',
  },
] as const;

for (const { when, via, at, afterRemoving } of INTERRUPTIONS) {
  for (const { how, act, page, file } of MOVES_ON) {
    test(`a renamed page whose stopped rename met another app's rewrite of its old file, ${how} before file sync reads that file, still leaves no copy at the name the rename stopped at and nothing open when ${when}`, async () => {
      const stopped = await oldFileRewrittenWhileStopped();
      const { host, folder, newFile } = stopped;

      removal.interrupt = { via, matches: at(newFile), afterRemoving };
      onTestFinished(() => {
        removal.interrupt = undefined;
      });
      expect(await act(host)).toBe(200);
      stopped.releaseIntake();
      for (let pass = 0; pass < 3; pass += 1) await host.localBrain.files.reconcile();

      expect({
        interrupted: removal.interrupt === undefined,
        conflicts: await openConflicts(host),
        publicationsInFlight: await publicationsInFlight(host),
        unsettled: await unsettledObligations(host),
        pages: await livePages(host),
        files: filesIn(folder),
        fileHoldsThePage:
          entryAt(join(folder, file)) === 'file' &&
          readFileSync(join(folder, file), 'utf8') === (await pageTextIfAny(host, page)),
      }).toEqual({
        interrupted: true,
        conflicts: [],
        publicationsInFlight: 0,
        unsettled: [],
        pages: [page],
        files: [file],
        fileHoldsThePage: true,
      });
    });
  }

  test(`deleting a renamed page whose stopped publication is held at its new name, after another app wrote back exactly the text the rename wrote there, leaves no files and nothing open when ${when}`, async () => {
    const stopped = await changedOutsideWhileStopped();
    const { host, folder, newFile } = stopped;
    writeFileSync(newFile, SAVED);

    removal.interrupt = { via, matches: at(newFile), afterRemoving };
    onTestFinished(() => {
      removal.interrupt = undefined;
    });
    expect(await deletePage(host, 'renamed.md')).toBe(200);
    stopped.releaseIntake();
    for (let pass = 0; pass < 3; pass += 1) await host.localBrain.files.reconcile();

    expect({
      interrupted: removal.interrupt === undefined,
      conflicts: await openConflicts(host),
      publicationsInFlight: await publicationsInFlight(host),
      unsettled: await unsettledObligations(host),
      pages: await livePages(host),
      files: filesIn(folder),
    }).toEqual({
      interrupted: true,
      conflicts: [],
      publicationsInFlight: 0,
      unsettled: [],
      pages: [],
      files: [],
    });
  });
}

test(`a page created at the name a stopped rename stopped at, holding exactly the text that rename wrote, keeps its file when the renamed page moves on while its old folder is held and ${THROWS_WHILE_RETIRING.when}`, async () => {
  const stopped = await pageCreatedAtTheStoppedNameWhileOldFolderHeld();

  removal.interrupt = {
    via: THROWS_WHILE_RETIRING.via,
    matches: THROWS_WHILE_RETIRING.at(stopped.newFile),
    afterRemoving: THROWS_WHILE_RETIRING.afterRemoving,
  };
  onTestFinished(() => {
    removal.interrupt = undefined;
  });
  stopped.restoreOldFolder();
  stopped.releaseIntake();
  for (let pass = 0; pass < 3; pass += 1) await stopped.host.localBrain.files.reconcile();

  expect({
    interrupted: removal.interrupt === undefined,
    ...(await bothPagesBesideTheStoppedName(stopped)),
  }).toEqual({ interrupted: true, ...BOTH_PAGES_KEPT });
});

for (const { what, replace, kept, expected, otherPages } of KEPT_AT_THE_STOPPED_NAME) {
  for (const { toPath, documentPath } of RENAMED_AGAIN) {
    test(`a renamed page whose stopped publication finds ${what} at its new name, renamed again in the app to ${toPath}, lands there on the next pass and leaves what is at the new name as it is`, async () => {
      const stopped = await renameStoppedOnArrival(replace);
      const { host, folder, newFile } = stopped;
      expect((await appendAsAgent(host, 'renamed', 'Agent line.\n')).outcome).toBe('refused');

      expect(await movePage(host, 'renamed.md', toPath)).toBe(200);
      await host.localBrain.files.reconcile();

      const next = await appendAsAgent(host, documentPath, 'Next line.\n');
      const page = `${SAVED}\nAgent line.\n\nNext line.\n`;
      expect({
        next: { outcome: next.outcome, saved: next.saved },
        page: await pageTextIfAny(host, documentPath),
        landed: textAt(join(folder, toPath)),
        conflicts: await openConflicts(host),
        publicationsInFlight: await publicationsInFlight(host),
        unsettled: await unsettledObligations(host),
        pages: await livePages(host),
        kept: kept(newFile),
      }).toEqual({
        next: { outcome: 'applied', saved: true },
        page,
        landed: page,
        conflicts: [],
        publicationsInFlight: 0,
        unsettled: [],
        pages: [documentPath, ...otherPages].sort(),
        kept: expected,
      });
    });
  }

  test(`deleting a renamed page whose stopped publication finds ${what} at its new name leaves the page deleted from the next pass on, removes its old file and leaves what is at the new name as it is`, async () => {
    const stopped = await renameStoppedOnArrival(replace);
    const { host, folder, newFile } = stopped;
    expect((await appendAsAgent(host, 'renamed', 'Agent line.\n')).outcome).toBe('refused');

    expect(await deletePage(host, 'renamed.md')).toBe(200);
    const passes: { conflicts: string[]; publicationsInFlight: number; unsettled: string[] }[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      await host.localBrain.files.reconcile();
      passes.push({
        conflicts: await openConflicts(host),
        publicationsInFlight: await publicationsInFlight(host),
        unsettled: await unsettledObligations(host),
      });
    }

    const settled = { conflicts: [], publicationsInFlight: 0, unsettled: [] };
    expect({
      passes,
      pages: await livePages(host),
      oldFile: entryAt(join(folder, 'old.md')),
      kept: kept(newFile),
    }).toEqual({
      passes: [settled, settled, settled],
      pages: otherPages,
      oldFile: 'absent',
      kept: expected,
    });
  });
}

test('a renamed page whose stopped publication finds a second hard link at its new name, renamed on in the app, leaves that file there, and the file comes in as a page of its own once the extra link is removed', async () => {
  const stopped = await renameStoppedOnArrival(({ newFile, root }) =>
    linkSync(newFile, join(root, 'extra-link.md')),
  );
  const { host, root, newFile } = stopped;
  expect((await appendAsAgent(host, 'renamed', 'Agent line.\n')).outcome).toBe('refused');
  expect(await movePage(host, 'renamed.md', 'free.md')).toBe(200);
  await host.localBrain.files.reconcile();

  rmSync(join(root, 'extra-link.md'));
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    pages: await livePages(host),
    movedPage: await pageTextIfAny(host, 'free'),
    leftover: await pageTextIfAny(host, 'renamed'),
    leftoverFile: textAt(newFile),
  }).toEqual({
    conflicts: [],
    publicationsInFlight: 0,
    pages: ['free', 'renamed'],
    movedPage: `${SAVED}\nAgent line.\n`,
    leftover: SAVED,
    leftoverFile: SAVED,
  });
});

for (const { parent, replace } of PARENTS_OF_THE_NEW_PATH) {
  test(`a renamed page whose stopped publication finds ${parent} where a folder of its new path was, renamed on in the document store, leaves it as it is and later passes still run`, async () => {
    const stopped = await renameStoppedOnArrival(({ newFile, root }) => {
      const sub = dirname(newFile);
      const moved = join(root, 'moved-sub');
      renameSync(sub, moved);
      replace(sub, moved);
    }, 'sub/renamed.md');
    const { host, folder } = stopped;
    expect((await appendAsAgent(host, stopped.documentPath, 'Agent line.\n')).outcome).toBe(
      'refused',
    );
    const sub = join(folder, 'sub');
    const before = textAt(sub);

    expect(
      await host.localBrain.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('sub/renamed.md'),
        to: storedDocumentPath('free.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const passes: string[] = [];
    for (let pass = 0; pass < 2; pass += 1)
      passes.push(
        await host.localBrain.files.reconcile().then(
          () => 'ran',
          (error: unknown) => String(error),
        ),
      );

    expect({ passes, sub: textAt(sub) }).toEqual({ passes: ['ran', 'ran'], sub: before });
  });
}

for (const { parent, replace, detailAfterAMove } of PARENTS_OF_THE_NEW_PATH.filter(
  ({ parent }) => parent === 'a link',
)) {
  test(`a renamed page whose stopped publication finds ${parent} where a folder of its new path was, renamed on in the document store, still answers writes refused, naming it and the path the rename stopped at, and removing it lands the page`, async () => {
    const stopped = await renameStoppedOnArrival(({ newFile, root }) => {
      const sub = dirname(newFile);
      const moved = join(root, 'moved-sub');
      renameSync(sub, moved);
      replace(sub, moved);
    }, 'sub/renamed.md');
    const { host, folder } = stopped;
    expect((await appendAsAgent(host, stopped.documentPath, 'Agent line.\n')).outcome).toBe(
      'refused',
    );
    expect(
      await host.localBrain.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('sub/renamed.md'),
        to: storedDocumentPath('free.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    await host.localBrain.files.reconcile();

    expect(await appendAsAgent(host, 'free', 'Next line.\n')).toEqual({
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
      detail: detailAfterAMove,
    });

    rmSync(join(folder, 'sub'));
    await host.localBrain.files.reconcile();
    const page = `${SAVED}\nAgent line.\n\nNext line.\n`;

    expect({
      next: await appendAsAgent(host, 'free', 'Last line.\n'),
      landed: textAt(join(folder, 'free.md')),
      conflicts: await openConflicts(host),
      publicationsInFlight: await publicationsInFlight(host),
    }).toEqual({
      next: { outcome: 'applied', saved: true, nextStep: 'none', detail: null },
      landed: `${page}\nLast line.\n`,
      conflicts: [],
      publicationsInFlight: 0,
    });
  });
}

test('a renamed page whose stopped publication finds a link where a folder of its new path was, renamed on in the document store, lands at its new name once the link is replaced by the folder itself', async () => {
  const stopped = await renameStoppedOnArrival(({ newFile, root }) => {
    const sub = dirname(newFile);
    renameSync(sub, join(root, 'moved-sub'));
    symlinkSync(join(root, 'moved-sub'), sub);
  }, 'sub/renamed.md');
  const { host, folder, root } = stopped;
  expect((await appendAsAgent(host, stopped.documentPath, 'Agent line.\n')).outcome).toBe(
    'refused',
  );
  expect(
    await host.localBrain.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('sub/renamed.md'),
      to: storedDocumentPath('free.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  await host.localBrain.files.reconcile();
  expect(await appendAsAgent(host, 'free', 'Next line.\n')).toEqual({
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail: heldBy(LINK_ON_ITS_FOLDER_AFTER_A_MOVE, 'folder'),
  });

  rmSync(join(folder, 'sub'));
  renameSync(join(root, 'moved-sub'), join(folder, 'sub'));
  await host.localBrain.files.reconcile();
  const page = `${SAVED}\nAgent line.\n\nNext line.\n`;

  expect({
    next: await appendAsAgent(host, 'free', 'Last line.\n'),
    landed: textAt(join(folder, 'free.md')),
    stopped: textAt(join(folder, 'sub', 'renamed.md')),
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
  }).toEqual({
    next: { outcome: 'applied', saved: true, nextStep: 'none', detail: null },
    landed: `${page}\nLast line.\n`,
    stopped: 'absent',
    conflicts: [],
    publicationsInFlight: 0,
  });
});

test('a renamed page whose stopped publication finds a file where a folder of its new path was, renamed on in the document store, lands at its new name and leaves the file as it is', async () => {
  const stopped = await renameStoppedOnArrival(({ newFile, root }) => {
    const sub = dirname(newFile);
    renameSync(sub, join(root, 'moved-sub'));
    writeFileSync(sub, OTHER);
  }, 'sub/renamed.md');
  const { host, folder } = stopped;
  expect((await appendAsAgent(host, stopped.documentPath, 'Agent line.\n')).outcome).toBe(
    'refused',
  );
  expect(
    await host.localBrain.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('sub/renamed.md'),
      to: storedDocumentPath('free.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  await host.localBrain.files.reconcile();
  const next = await appendAsAgent(host, 'free', 'Next line.\n');

  expect({
    next: { outcome: next.outcome, saved: next.saved },
    landed: textAt(join(folder, 'free.md')),
    sub: textAt(join(folder, 'sub')),
    conflicts: await openConflicts(host),
    publicationsInFlight: await publicationsInFlight(host),
    unsettled: await unsettledObligations(host),
  }).toEqual({
    next: { outcome: 'applied', saved: true },
    landed: `${SAVED}\nAgent line.\n\nNext line.\n`,
    sub: OTHER,
    conflicts: [],
    publicationsInFlight: 0,
    unsettled: [],
  });
});

const HELD_WHERE_THE_APP_REFUSED_TO_MOVE = [
  {
    what: 'a link outside the folder at its new name',
    toPath: 'renamed.md',
    stop: linkAt,
    kept: ({ newFile, root }: StoppedRename) => ({
      link: readlinkSync(newFile),
      target: readFileSync(join(root, 'outside-copy.md'), 'utf8'),
    }),
  },
  {
    what: 'a link that loops at its new name',
    toPath: 'renamed.md',
    stop: ({ newFile }: { readonly newFile: string }) => {
      rmSync(newFile);
      symlinkSync('renamed.md', newFile);
    },
    kept: ({ newFile }: StoppedRename) => ({ link: readlinkSync(newFile) }),
  },
  {
    what: 'a file where a folder of its new path was',
    toPath: 'sub/renamed.md',
    stop: ({ newFile, root }: { readonly newFile: string; readonly root: string }) => {
      const sub = dirname(newFile);
      renameSync(sub, join(root, 'moved-sub'));
      writeFileSync(sub, OTHER);
    },
    kept: ({ newFile }: StoppedRename) => ({ file: textAt(dirname(newFile)) }),
  },
] as const;

describe('a stopped rename held by a link at its new name or a file in place of its folder, renamed or deleted in the app', () => {
  for (const { what, toPath, stop, kept } of HELD_WHERE_THE_APP_REFUSED_TO_MOVE) {
    test(`a renamed page whose stopped publication finds ${what}, renamed again in the app, lands at its new name and leaves what holds it as it is`, async () => {
      const stopped = await renameStoppedOnArrival(stop, toPath);
      const { host, folder } = stopped;
      expect((await appendAsAgent(host, stopped.documentPath, 'Agent line.\n')).outcome).toBe(
        'refused',
      );
      const before = kept(stopped);

      expect(await movePage(host, toPath, 'free.md')).toBe(200);
      await host.localBrain.files.reconcile();
      const next = await appendAsAgent(host, 'free', 'Next line.\n');
      const page = `${SAVED}\nAgent line.\n\nNext line.\n`;

      expect({
        next: { outcome: next.outcome, saved: next.saved },
        landed:
          entryAt(join(folder, 'free.md')) === 'file'
            ? textAt(join(folder, 'free.md'))
            : entryAt(join(folder, 'free.md')),
        page: await pageTextIfAny(host, 'free'),
        conflicts: await openConflicts(host),
        publicationsInFlight: await publicationsInFlight(host),
        unsettled: await unsettledObligations(host),
        pages: await livePages(host),
        kept: kept(stopped),
      }).toEqual({
        next: { outcome: 'applied', saved: true },
        landed: page,
        page,
        conflicts: [],
        publicationsInFlight: 0,
        unsettled: [],
        pages: ['free'],
        kept: before,
      });
    });

    test(`deleting a renamed page whose stopped publication finds ${what} leaves the page deleted, removes its old file and leaves what holds it as it is`, async () => {
      const stopped = await renameStoppedOnArrival(stop, toPath);
      const { host, folder } = stopped;
      expect((await appendAsAgent(host, stopped.documentPath, 'Agent line.\n')).outcome).toBe(
        'refused',
      );
      const before = kept(stopped);

      expect(await deletePage(host, toPath)).toBe(200);
      const passes = [];
      for (let pass = 0; pass < 3; pass += 1) {
        await host.localBrain.files.reconcile();
        passes.push({
          conflicts: await openConflicts(host),
          publicationsInFlight: await publicationsInFlight(host),
          unsettled: await unsettledObligations(host),
        });
      }
      const settled = { conflicts: [], publicationsInFlight: 0, unsettled: [] };

      expect({
        passes,
        pages: await livePages(host),
        oldFile: entryAt(join(folder, 'old.md')),
        kept: kept(stopped),
      }).toEqual({
        passes: [settled, settled, settled],
        pages: [],
        oldFile: 'absent',
        kept: before,
      });
    });
  }
});
