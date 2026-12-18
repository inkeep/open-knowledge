import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CloudConvertWaitingCause } from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import * as daemon from '@inkeep/openknowledge-daemon';
import * as local from '@inkeep/openknowledge-local-brain';
import * as named from '@inkeep/openknowledge-node-sqlite-host/cloud-conversion';
import * as receipt from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import * as records from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import * as binding from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import {
  type FolderHostSandbox,
  makeFolderHostSandbox,
  renamePage,
} from '../../../../../node-sqlite-host/src/folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from '../../../../../node-sqlite-host/src/local-folder.ts';
import { writeDocumentAt } from '../../../../../node-sqlite-host/src/write-document.test-helper.ts';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostRequest,
  ConvertHostResults,
} from '../../../shared/convert-host-protocol.ts';
import { handleConvertHostRequest } from '../../../utility/convert-host.ts';

const OFFLINE_CHANGES = [
  'not-utf8',
  'edited-offline',
  'deleted-file',
  'symlink-at-path',
  'folder-at-path',
  'name-clash-outside',
  'interrupted-write-deleted',
] as const;

const RECORDED_ROWS = {
  'deleted-file': 'external-deletion',
  'interrupted-write': 'unaccounted-file',
  'interrupted-write-deleted': 'unaccounted-file',
  'unrecognized-record': 'quarantine',
} as const;

const HELD_PAGES = {
  'changed-file': 'file-changed',
  'outside-file-at-new-page': 'outside-file',
  'renamed-in-app': 'outside-file',
  'grown-past-page-limit': 'file-changed',
} as const satisfies Record<string, CloudConvertWaitingCause>;

export type HeldPages = keyof typeof HELD_PAGES;

function isHeldPages(cause: WaitingCause): cause is HeldPages {
  return cause in HELD_PAGES;
}

export type WaitingCause =
  | HeldPages
  | 'hard-link'
  | 'read-only-folder'
  | 'unportable-name-beside'
  | (typeof OFFLINE_CHANGES)[number]
  | keyof typeof RECORDED_ROWS;

type OfflineChange = (typeof OFFLINE_CHANGES)[number];

function isOfflineChange(cause: WaitingCause): cause is OfflineChange {
  return (OFFLINE_CHANGES as readonly string[]).includes(cause);
}

function isRecordedRow(cause: WaitingCause): cause is keyof typeof RECORDED_ROWS {
  return cause in RECORDED_ROWS;
}

export interface StrandedFile {
  readonly relPath: string;
  readonly text: string;
  readonly cause: CloudConvertWaitingCause;
}

export interface WaitingPage {
  readonly relPath: string;
  readonly documentPath: string;
  readonly brainText: string;
  readonly diskText: string | null;
  readonly commented: boolean;
  readonly versionsBeforeMove: readonly string[];
  readonly heldAs: CloudConvertWaitingCause | null;
  readonly stranded: StrandedFile | null;
}

export interface WaitingBrain {
  readonly sandbox: FolderHostSandbox;
  readonly folder: string;
  readonly stateRoot: string;
  readonly brain: ConvertBrainRef;
  readonly pages: readonly WaitingPage[];
  readonly historyRows: ReadonlyMap<string, number>;
  close(): Promise<void>;
}

const COMMENTER = 'local-5b0e6a32-6c1f-4a4e-9d55-3f1c2b7a8e90';

export const ANCHOR = 'anchor.md';

export const ANCHOR_TEXT = '# Anchor\n';

const HISTORY_AGE_MS = 86_400_000;

const HISTORY_STEP_MS = 600_000;

const numbered = (index: number): string => String(index + 1).padStart(3, '0');

async function writeDocument(
  host: LocalFolderHost,
  documentPath: string,
  content: string,
  mode: 'append' | 'replace',
): Promise<{ readonly outcome: unknown; readonly saved: unknown }> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, documentPath, {
    content,
    mode,
  });
  if (response.status !== 200)
    throw new Error(
      `writing ${documentPath} answered ${response.status}: ${await response.text()}`,
    );
  const body = (await response.json()) as { outcome: unknown; saved: unknown };
  return { outcome: body.outcome, saved: body.saved };
}

const localFetch = (url: string) =>
  fetch(url, { headers: { 'openknowledge-connection-type': 'cli' } });

async function brainText(host: LocalFolderHost, documentPath: string): Promise<string> {
  const response = await localFetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: documentPath })}`,
  );
  if (response.status !== 200)
    throw new Error(
      `reading ${documentPath} answered ${response.status}: ${await response.text()}`,
    );
  return ((await response.json()) as { content: string }).content;
}

async function docIdOf(host: LocalFolderHost, documentPath: string): Promise<string> {
  const response = await localFetch(
    `${host.url}/v1/brains/local/documents/lookup?${new URLSearchParams({ path: documentPath })}`,
  );
  if (response.status !== 200)
    throw new Error(`${documentPath} has no live document (status ${response.status})`);
  return ((await response.json()) as { id: string }).id;
}

export async function versionTexts(
  fetchFrom: (url: string) => Promise<Response>,
  versionsUrl: string,
): Promise<string[]> {
  const listed = await fetchFrom(`${versionsUrl}?limit=100`);
  if (listed.status !== 200) throw new Error(`listing versions answered ${listed.status}`);
  const { items } = (await listed.json()) as { items: { version: string }[] };
  const texts: string[] = [];
  for (const { version } of items) {
    const read = await fetchFrom(`${versionsUrl}/${encodeURIComponent(version)}`);
    if (read.status !== 200) throw new Error(`reading version ${version} answered ${read.status}`);
    texts.push(((await read.json()) as { content: string }).content);
  }
  return texts;
}

async function localVersionTexts(host: LocalFolderHost, documentPath: string): Promise<string[]> {
  const docId = await docIdOf(host, documentPath);
  return versionTexts(
    localFetch,
    `${host.url}/v1/brains/local/documents/${encodeURIComponent(docId)}/versions`,
  );
}

async function commentOn(host: LocalFolderHost, documentPath: string, at: number): Promise<void> {
  const db = host.localBrain.project.db;
  const threadId = randomUUID();
  await db.query(
    "INSERT OR IGNORE INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Reviewer', NULL, 'git-config')",
    [COMMENTER],
  );
  await db.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES (?, ?, '{"kind":"document"}', 'shared', ?, 'open', ?, NULL)`,
    [threadId, await docIdOf(host, documentPath), COMMENTER, at],
  );
  await db.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
    [threadId, threadId, COMMENTER, `Comment on ${documentPath}`, at],
  );
}

async function historyRowsByName(
  host: LocalFolderHost,
  pages: readonly { readonly documentPath: string }[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const { documentPath } of pages) {
    const { rows } = await host.localBrain.project.db.query<{ n: number }>(
      'SELECT count(*) AS n FROM doc_updates WHERE doc_id = ?',
      [await docIdOf(host, documentPath)],
    );
    counts.set(documentPath, Number(rows[0]?.n ?? 0));
  }
  return counts;
}

interface HeldPageTexts {
  readonly held: HeldPages;
  readonly relPath: string;
  readonly documentPath: string;
  readonly renamedFrom: string | null;
  readonly onDiskFirst: string | null;
  readonly brainWrite: string;
  readonly brainAddition: string;
  readonly diskText: string;
}

export const PAGE_LIMIT_BYTES = 512 * 1024;

const pastThePageLimit = (n: string): string =>
  `# Page ${n}\n\n${`Line ${n} of a file that grew past the page limit on disk.\n`.repeat(
    Math.ceil((PAGE_LIMIT_BYTES + 4096) / 52),
  )}`;

function heldPageTexts(held: HeldPages, index: number): HeldPageTexts {
  const n = numbered(index);
  switch (held) {
    case 'changed-file':
      return {
        held,
        relPath: `changed/page-${n}.md`,
        documentPath: `changed/page-${n}.md`,
        renamedFrom: null,
        onDiskFirst: `# Page ${n}\n\nFirst line ${n}.\n`,
        brainWrite: `Brain line ${n}.\n`,
        brainAddition: `Brain line ${n}.\n`,
        diskText: `# Page ${n}\n\nFirst line ${n}, edited on disk.\n`,
      };
    case 'outside-file-at-new-page':
      return {
        held,
        relPath: `arrived/page-${n}.md`,
        documentPath: `arrived/page-${n}.md`,
        renamedFrom: null,
        onDiskFirst: null,
        brainWrite: `# Page ${n}\n\nBrain text ${n}.\n`,
        brainAddition: `Second brain line ${n}.\n`,
        diskText: `# Page ${n}\n\nText written outside OpenKnowledge ${n}.\n`,
      };
    case 'renamed-in-app':
      return {
        held,
        relPath: `renamed/after-${n}.md`,
        documentPath: `renamed/after-${n}.md`,
        renamedFrom: `renamed/before-${n}.md`,
        onDiskFirst: `# Page ${n}\n\nWritten before the rename ${n}.\n`,
        brainWrite: '',
        brainAddition: '',
        diskText: `# Page ${n}\n\nWritten outside OpenKnowledge at the new name ${n}.\n`,
      };
    case 'grown-past-page-limit':
      return {
        held,
        relPath: `grown/page-${n}.md`,
        documentPath: `grown/page-${n}.md`,
        renamedFrom: null,
        onDiskFirst: `# Page ${n}\n\nFirst line ${n}.\n`,
        brainWrite: `Brain line ${n}.\n`,
        brainAddition: '',
        diskText: pastThePageLimit(n),
      };
  }
}

function heldPageTextsFor(specs: readonly HeldPagesSpec[]): HeldPageTexts[] {
  return specs.flatMap(({ held, count }) =>
    Array.from({ length: count }, (_, index) => heldPageTexts(held, index)),
  );
}

export interface HeldPagesSpec {
  readonly held: HeldPages;
  readonly count: number;
}

const keptPagePath = (index: number) => `kept/item-${numbered(index)}.md`;

export const editedOfflineText = (index: number) => `# Page ${numbered(index)}\n`;

const keptPageText = (index: number) =>
  `# Page ${numbered(index)}\n\n${'Every line of this page was written in OpenKnowledge and kept there. '.repeat(3)}\n`;

async function changeKeptPageOffline(
  sandbox: FolderHostSandbox,
  cause: OfflineChange,
  index: number,
): Promise<void> {
  const path = join(sandbox.folder, keptPagePath(index));
  switch (cause) {
    case 'not-utf8':
      await writeFile(
        path,
        Buffer.concat([
          Buffer.from(`# Page ${numbered(index)}\n\n`),
          Buffer.from([0xff, 0xfe, 0x0a]),
        ]),
      );
      return;
    case 'edited-offline':
      await writeFile(path, editedOfflineText(index));
      return;
    case 'deleted-file':
    case 'interrupted-write-deleted':
      await rm(path);
      return;
    case 'symlink-at-path': {
      const target = join(sandbox.root, 'elsewhere', `page-${numbered(index)}.md`);
      await mkdir(join(sandbox.root, 'elsewhere'), { recursive: true });
      await writeFile(target, `# Elsewhere ${numbered(index)}\n`);
      await rm(path);
      await symlink(target, path);
      return;
    }
    case 'folder-at-path':
      await rm(path);
      await mkdir(path);
      return;
    case 'name-clash-outside':
      await writeFile(
        join(sandbox.folder, `kept/\u0131tem-${numbered(index)}.md`),
        `# Outside ${numbered(index)}\n`,
      );
      return;
  }
}

async function recordRows(
  host: LocalFolderHost,
  reason: string,
  pages: readonly { readonly relPath: string }[],
): Promise<void> {
  const db = host.localBrain.project.db;
  for (const { relPath } of pages) {
    const { rows } = await db.query<{ workspace_id: string; doc_id: string }>(
      'SELECT workspace_id, doc_id FROM doc_mapping WHERE rel_path = ?',
      [relPath],
    );
    const mapping = rows[0];
    if (mapping === undefined) throw new Error(`${relPath} has no file mapping`);
    if (reason === 'quarantine')
      await db.query('INSERT INTO quarantine (workspace_id, doc_id, reason) VALUES (?, ?, ?)', [
        mapping.workspace_id,
        mapping.doc_id,
        'cloud-conflict-markers',
      ]);
    else
      await db.query(
        'INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text) VALUES (?, ?, ?, ?, ?, ?)',
        [mapping.workspace_id, mapping.doc_id, reason, '', '', ''],
      );
  }
}

const runGit = promisify(execFile);

const GIT_MARKER_TEXT = { MERGE_HEAD: `${'0'.repeat(40)}\n`, 'index.lock': '' } as const;

export type GitMarker = keyof typeof GIT_MARKER_TEXT;

export async function startGitOperation(
  sandbox: FolderHostSandbox,
  marker: GitMarker,
): Promise<void> {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: sandbox.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  await runGit('git', ['init', '--quiet', '--initial-branch=main', sandbox.folder], { env });
  await writeFile(join(sandbox.folder, '.git', marker), GIT_MARKER_TEXT[marker]);
}

async function writeBrainPagesHeld(
  sandbox: FolderHostSandbox,
  count: number,
): Promise<LocalFolderHost> {
  const paths = Array.from({ length: count }, (_, index) => keptPagePath(index));
  const held = new Set(paths);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  for (const relPath of paths) {
    const written = await writeDocument(
      host,
      relPath,
      'Written in OpenKnowledge while its folder could not be written.\n',
      'append',
    );
    if (written.outcome !== 'projection_held')
      throw new Error(`${relPath} was not held from its file: ${JSON.stringify(written)}`);
  }
  return host;
}

async function editThroughSecondLink(
  sandbox: FolderHostSandbox,
  host: LocalFolderHost,
  count: number,
): Promise<void> {
  await mkdir(join(sandbox.root, 'elsewhere'), { recursive: true });
  for (let index = 0; index < count; index++)
    await link(
      join(sandbox.folder, keptPagePath(index)),
      join(sandbox.root, 'elsewhere', `page-${numbered(index)}.md`),
    );
  await host.localBrain.files.reconcile();
  for (let index = 0; index < count; index++)
    await writeDocument(
      host,
      keptPagePath(index),
      `Written in OpenKnowledge after the file gained a second link ${numbered(index)}.\n`,
      'append',
    );
  await host.localBrain.files.reconcile();
}

async function heldPages(
  sandbox: FolderHostSandbox,
  texts: readonly HeldPageTexts[],
): Promise<LocalFolderHost> {
  const heldPublication = new Set(
    texts.flatMap((page) =>
      page.renamedFrom === null ? [page.relPath] : [page.relPath, page.renamedFrom],
    ),
  );
  const heldIntake = new Set(
    texts.filter((page) => page.held !== 'outside-file-at-new-page').map((page) => page.relPath),
  );
  const host = await sandbox.start({
    holdPublication: (relPath) => heldPublication.has(relPath),
    holdIntake: (relPath) => heldIntake.has(relPath),
  });
  await host.opening;
  for (const page of texts) {
    if (page.renamedFrom !== null) {
      await renamePage(host, page.renamedFrom, page.relPath);
      continue;
    }
    const written = await writeDocument(
      host,
      page.documentPath,
      page.brainWrite,
      page.held === 'outside-file-at-new-page' ? 'replace' : 'append',
    );
    if (written.outcome !== 'projection_held')
      throw new Error(`${page.relPath} was not held from its file: ${JSON.stringify(written)}`);
  }
  for (const page of texts) await sandbox.write(page.relPath, page.diskText);
  heldPublication.clear();
  for (const page of texts)
    if (page.held === 'outside-file-at-new-page')
      await writeDocument(host, page.documentPath, page.brainAddition, 'append');
  await host.localBrain.files.reconcile();
  return host;
}

async function keptPagesHost(
  sandbox: FolderHostSandbox,
  cause: WaitingCause,
  count: number,
): Promise<LocalFolderHost> {
  if (cause === 'read-only-folder') return writeBrainPagesHeld(sandbox, count);
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  if (cause === 'hard-link') await editThroughSecondLink(sandbox, host, count);
  if (isRecordedRow(cause))
    await recordRows(
      host,
      RECORDED_ROWS[cause],
      Array.from({ length: count }, (_, index) => ({ relPath: keptPagePath(index) })),
    );
  return host;
}

async function changeFolderOffline(
  sandbox: FolderHostSandbox,
  cause: WaitingCause,
  count: number,
): Promise<void> {
  if (isOfflineChange(cause))
    for (let index = 0; index < count; index++) await changeKeptPageOffline(sandbox, cause, index);
  if (cause === 'read-only-folder') await chmod(join(sandbox.folder, 'kept'), 0o555);
  if (cause === 'unportable-name-beside')
    await writeFile(join(sandbox.folder, 'kept', 'back\\slash.md'), '# Not portable\n');
}

async function regularFileText(path: string): Promise<string | null> {
  const stat = await lstat(path).catch(() => null);
  return stat?.isFile() === true ? readFile(path, 'utf8') : null;
}

export async function waitingPagesBrain(
  cause: WaitingCause,
  count: number,
  alongside: readonly HeldPagesSpec[] = [],
): Promise<WaitingBrain> {
  const heldTexts = isHeldPages(cause)
    ? heldPageTextsFor([{ held: cause, count }, ...alongside])
    : null;
  const initial =
    heldTexts === null
      ? Object.fromEntries(
          Array.from({ length: count }, (_, index) => [keptPagePath(index), keptPageText(index)]),
        )
      : {
          ...Object.fromEntries(
            heldTexts.flatMap((page) =>
              page.onDiskFirst === null
                ? []
                : [[page.renamedFrom ?? page.relPath, page.onDiskFirst]],
            ),
          ),
          [ANCHOR]: ANCHOR_TEXT,
        };
  const sandbox = await makeFolderHostSandbox(initial, `ok-move-waiting-${cause}-`);
  const close = async () => {
    await chmod(join(sandbox.folder, 'kept'), 0o755).catch(() => undefined);
    await sandbox.close();
  };
  try {
    const { host, paths } =
      heldTexts === null
        ? await keptPagesHost(sandbox, cause, count).then((host) => ({
            host,
            paths: Array.from({ length: count }, (_, index) => ({
              relPath: keptPagePath(index),
              documentPath: keptPagePath(index),
              heldAs: null,
              stranded: null,
            })),
          }))
        : await heldPages(sandbox, heldTexts).then((host) => ({
            host,
            paths: heldTexts.map((page) => ({
              relPath: page.relPath,
              documentPath: page.documentPath,
              heldAs: HELD_PAGES[page.held],
              stranded:
                page.renamedFrom === null || page.onDiskFirst === null
                  ? null
                  : ({
                      relPath: page.renamedFrom,
                      text: page.onDiskFirst,
                      cause: 'left-at-old-name',
                    } satisfies StrandedFile),
            })),
          }));
    const commentedAt = Date.now();
    const texts: Omit<WaitingPage, 'diskText' | 'versionsBeforeMove'>[] = [];
    for (const [index, page] of paths.entries()) {
      const commented = index % 3 === 0;
      if (commented) await commentOn(host, page.documentPath, commentedAt + index);
      texts.push({ ...page, brainText: await brainText(host, page.documentPath), commented });
    }
    await host.localBrain.project.db.query('UPDATE doc_updates SET actor_timestamp = ? + seq * ?', [
      Date.now() - HISTORY_AGE_MS,
      HISTORY_STEP_MS,
    ]);
    const historyRows = await historyRowsByName(host, texts);
    const listed: Omit<WaitingPage, 'diskText'>[] = [];
    for (const page of texts)
      listed.push({
        ...page,
        versionsBeforeMove: await localVersionTexts(host, page.documentPath),
      });
    await host.close();
    await changeFolderOffline(sandbox, cause, texts.length);
    const pages: WaitingPage[] = [];
    for (const page of listed)
      pages.push({ ...page, diskText: await regularFileText(join(sandbox.folder, page.relPath)) });
    return {
      sandbox,
      folder: sandbox.folder,
      stateRoot: join(sandbox.root, 'state'),
      brain: {
        kind: 'folder',
        projectDir: sandbox.folder,
        contentDir: sandbox.folder,
        name: 'notes',
      },
      pages,
      historyRows,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export interface CapturedSeed {
  result: daemon.SeedImportedBindingResult | null;
}

export type ConvertHost = <K extends ConvertHostRequest['kind']>(
  request: Extract<ConvertHostRequest, { readonly kind: K }>,
) => Promise<ConvertHostResults[K]>;

export function convertHost(stateRoot: string, captured: CapturedSeed): ConvertHost {
  const context = {
    modules: {
      local,
      named,
      daemon: {
        ...daemon,
        seedImportedBinding: async (input: daemon.SeedImportedBindingInput) => {
          const result = await daemon.seedImportedBinding(input);
          captured.result = result;
          return result;
        },
      },
      receipt,
      records,
      binding,
    },
    nativeBindingRoot: undefined,
    stateRoot,
  };
  return async (request) =>
    (await handleConvertHostRequest(context, request)) as ConvertHostResults[typeof request.kind];
}

export type DiskEntry =
  | { readonly kind: 'file'; readonly sha256: string; readonly ino: number }
  | { readonly kind: 'dir' }
  | { readonly kind: 'link'; readonly target: string }
  | { readonly kind: 'other' };

export async function diskEntries(folder: string): Promise<Map<string, DiskEntry>> {
  const entries = new Map<string, DiskEntry>();
  const walk = async (relDir: string): Promise<void> => {
    for (const name of (await readdir(join(folder, relDir))).sort()) {
      const relPath = relDir === '' ? name : `${relDir}/${name}`;
      const abs = join(folder, relPath);
      const stat = await lstat(abs);
      if (stat.isDirectory()) {
        entries.set(relPath, { kind: 'dir' });
        await walk(relPath);
      } else if (stat.isSymbolicLink())
        entries.set(relPath, { kind: 'link', target: await readlink(abs) });
      else if (stat.isFile())
        entries.set(relPath, {
          kind: 'file',
          sha256: createHash('sha256')
            .update(await readFile(abs))
            .digest('hex'),
          ino: stat.ino,
        });
      else entries.set(relPath, { kind: 'other' });
    }
  };
  await walk('');
  return entries;
}

export interface DiskChanges {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly replaced: readonly string[];
}

export function diskChanges(
  before: ReadonlyMap<string, DiskEntry>,
  after: ReadonlyMap<string, DiskEntry>,
): DiskChanges {
  const added = [...after.keys()].filter((relPath) => !before.has(relPath)).sort();
  const removed = [...before.keys()].filter((relPath) => !after.has(relPath)).sort();
  const changed: string[] = [];
  const replaced: string[] = [];
  for (const [relPath, was] of before) {
    const now = after.get(relPath);
    if (now === undefined) continue;
    if (was.kind === 'file' && now.kind === 'file') {
      if (was.sha256 !== now.sha256) changed.push(relPath);
      else if (was.ino !== now.ino) replaced.push(relPath);
    } else if (JSON.stringify(was) !== JSON.stringify(now)) changed.push(relPath);
  }
  return { added, removed, changed: changed.sort(), replaced: replaced.sort() };
}

export const NO_FOLDER_CHANGES: DiskChanges = {
  added: [],
  removed: [],
  changed: [],
  replaced: [],
};

export async function scratchDir(
  prefix: string,
): Promise<{ readonly path: string; remove(): Promise<void> }> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  return { path, remove: () => rm(path, { recursive: true, force: true }) };
}

export interface ExportedMove {
  readonly brain: WaitingBrain;
  readonly host: ConvertHost;
  readonly captured: CapturedSeed;
  readonly attemptId: string;
  readonly startedAt: number;
  readonly cloud: { readonly projectUrl: string; readonly cloudProjectId: string };
  readonly inventory: ConvertHostResults['inventory'];
  readonly diskBefore: ReadonlyMap<string, DiskEntry>;
  readonly exported: ConvertExportSummary;
  readonly diskAfterExport: ReadonlyMap<string, DiskEntry>;
  readonly outDir: string;
}

export async function exportMove(
  brain: WaitingBrain,
  outDir: string,
  cloud: { readonly projectUrl: string; readonly cloudProjectId: string },
  maxFileBytes: number = CLOUD_UPLOAD_LIMITS.maxSize,
): Promise<ExportedMove> {
  const captured: CapturedSeed = { result: null };
  const host = convertHost(brain.stateRoot, captured);
  const inventory = await host({ kind: 'inventory', project: brain.brain, maxFileBytes });
  const owner = await host({ kind: 'owner-ids', project: brain.brain });
  const diskBefore = await diskEntries(brain.folder);
  const startedAt = Date.now();
  const attemptId = randomUUID();
  await host({ kind: 'mark', project: brain.brain, state: 'converting', ...cloud, attemptId });
  const exported = await host({
    kind: 'export',
    project: brain.brain,
    ownerLocalIds: owner.ids,
    include: { history: true, comments: true, attachments: true, settings: true },
    outDir,
    maxFileBytes,
  });
  return {
    brain,
    host,
    captured,
    attemptId,
    startedAt,
    cloud,
    inventory,
    diskBefore,
    exported,
    diskAfterExport: await diskEntries(brain.folder),
    outDir,
  };
}

export interface SeedFileDocument {
  readonly relPath: string;
  readonly documentPath: string;
  readonly replicaUpdate: string;
  readonly baseBytes: string;
  readonly hold?: string;
}

export async function seedFileDocuments(seedFile: string | null): Promise<SeedFileDocument[]> {
  if (seedFile === null) return [];
  return (JSON.parse(await readFile(seedFile, 'utf8')) as { documents: SeedFileDocument[] })
    .documents;
}

export interface CarriedHold {
  readonly relPath: string;
  readonly reason: string;
  readonly owner: string;
  readonly shape: string | null;
  readonly detail: string | null;
  readonly conflictRows: number;
}

export interface SeededMove {
  readonly result: ConvertHostResults['seed'];
  readonly holds: readonly CarriedHold[];
  readonly workspaceId: string;
}

export async function seedMove(moved: ExportedMove, stateDir: string): Promise<SeededMove> {
  const workspaceId = `ws-${randomUUID()}`;
  const result = await moved.host({
    kind: 'seed',
    stateDir,
    workspaceId,
    folder: moved.brain.folder,
    attemptId: moved.attemptId,
    seedFile: moved.exported.seedFile ?? '',
    localOnly: moved.exported.localOnlyAttachments,
    keptAttachments: moved.exported.keptAttachments,
    assets: [],
  });
  const custody = daemon.CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    const holds = custody
      .allDocStatus(workspaceId)
      .map((row) => ({
        relPath: row.relPath,
        reason: row.reason,
        owner: row.owner,
        shape: row.shape,
        detail: row.detail,
        conflictRows: custody.readConflicts({ workspaceId, docId: row.docId }).length,
      }))
      .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return { result, holds, workspaceId };
  } finally {
    custody.close();
  }
}
