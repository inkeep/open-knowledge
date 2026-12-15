import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Hocuspocus } from '@hocuspocus/server';
import type { LocalBrainRuntime } from '@inkeep/openknowledge-local-brain';
import { z } from 'zod';
import {
  type DocumentEditorKind,
  documentEditorKind,
} from '../../src/components/document-editor-kind';
import { fileEntryToTreePath } from '../../src/components/file-tree-adapter';
import { resolveFileTreeSelectionAction } from '../../src/components/file-tree-selection';
import {
  type DocumentEntry,
  type FileEntry,
  isDocumentEntry,
  toFileEntries,
} from '../../src/components/file-tree-utils';
import { readBrainListing } from '../brain-listing.test-helper.ts';
import {
  createInspectableServer,
  fetchBacklinks,
  fetchForwardLinks,
  fetchTaggedDocuments,
} from './test-harness';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

function latin1(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);
}

function jsonOfSize(bytes: number): Uint8Array {
  const head = '{"rows":"';
  const tail = '"}\n';
  return utf8(`${head}${'x'.repeat(bytes - head.length - tail.length)}${tail}`);
}

const SKILL = '.agents/skills/example';

export const LOCAL_KIND_TAGS: readonly string[] = ['code-tag', 'notes-tag', 'readme-tag'];

export const LOCAL_KIND_FIXTURE: ReadonlyMap<string, Uint8Array> = new Map([
  [
    'notes.md',
    utf8(
      '# Notes\n\nCode lives in [[src/app.ts]], settings in [config](config.yaml) and the board in [[board.excalidraw]].\n\nSee also [[README]] and [the script](test.py). #notes-tag\n',
    ),
  ],
  ['README.md', utf8('# Readme page\n\nLinks to [[notes]].\n')],
  ['README', utf8('Plain readme without an extension. [x](notes.md) #readme-tag\n')],
  ['LICENSE', utf8('MIT License\n\nCopyright (c) fixture\n')],
  ['LICENSE.md', utf8('# License page\n')],
  ['Makefile', utf8('build:\n\techo building [[notes]]\n\ntest:\n\techo testing\n')],
  ['Dockerfile', utf8('FROM node:24\nRUN echo [x](notes.md)\n')],
  ['.gitignore', utf8('node_modules/\n')],
  ['.env', utf8('FIXTURE_SETTING=placeholder\n')],
  [
    'src/app.ts',
    utf8(
      '// see [x](notes.md) and [[notes]] #code-tag\nexport const answer = 42;   \n\n\n\nexport const other = answer;\n',
    ),
  ],
  ['config.yaml', utf8('# config [[notes]]\nname: fixture\nitems:\n  - one\n  - two\n')],
  ['data.json', utf8('{\n  "link": "[x](notes.md)",\n  "wiki": "[[notes]]"\n}\n')],
  ['test.py', utf8('# [x](notes.md)\ndef main():\n    return 1\n')],
  ['test.py.md', utf8('# Test page for test.py\n')],
  ['flow.mmd', utf8('graph TD\n  A[notes] --> B[app]\n')],
  [
    'board.excalidraw',
    utf8(
      '{\n  "type": "excalidraw",\n  "version": 2,\n  "source": "fixture",\n  "elements": [],\n  "appState": {},\n  "files": {}\n}\n',
    ),
  ],
  [
    'arch.svg',
    utf8('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect/></svg>\n'),
  ],
  ['fixtures-600k.json', jsonOfSize(600 * 1024)],
  ['latin1.txt', latin1('café crème [x](notes.md)\n')],
  ['crlf.ts', utf8('const a = 1;\r\n// [[notes]]\r\nconst b = 2;\r\n')],
  ['bom.json', utf8('﻿{"bom": true, "link": "[[notes]]"}\n')],
  [
    `${SKILL}/SKILL.md`,
    utf8('---\nname: example\ndescription: An example skill\n---\n\n# Example\n'),
  ],
  [`${SKILL}/scripts/helper.py`, utf8('# [x](../SKILL.md)\nprint("helper")\n')],
]);

const BRAIN_CONFIG = '';

export type LocalKindRoute = 'document' | 'asset' | 'unlisted';

export type LocalKindOpening =
  | { readonly kind: 'document'; readonly docName: string; readonly editor: DocumentEditorKind }
  | { readonly kind: 'asset' | 'folder' | 'none' };

export interface LocalKindRow {
  readonly path: string;
  readonly route: LocalKindRoute;
  readonly docName: string | null;
  readonly suffix: string | null;
  readonly markdownBridged: boolean | null;
  readonly opensAs: LocalKindOpening;
  readonly linksOut: readonly string[] | null;
  readonly linksIn: readonly string[] | null;
  readonly tags: readonly string[] | null;
}

export type LocalKindField = Exclude<keyof LocalKindRow, 'path'>;

export const LOCAL_KIND_FIELDS = [
  'route',
  'docName',
  'suffix',
  'markdownBridged',
  'opensAs',
  'linksOut',
  'linksIn',
  'tags',
] as const satisfies readonly LocalKindField[];

export type LocalBehaviorRequirement =
  | 'an extensionless text file is a document, and a page keeps a name it shares with a text file'
  | 'a page can link to a text document'
  | 'a text file in a skill folder is a document'
  | 'a document is named by its full path';

export type FolderHostFilesViewDifference =
  'the folder host files view lists a code file as the page the project holds';

export interface ExpectedLocalKindChange {
  readonly path: string;
  readonly field: LocalKindField;
  readonly because: LocalBehaviorRequirement | FolderHostFilesViewDifference;
  readonly becomes?: unknown;
}

export interface LocalKindDifference {
  readonly path: string;
  readonly field: LocalKindField | 'row';
  readonly baseline: unknown;
  readonly actual: unknown;
}

export interface LocalKindComparison {
  readonly unexpected: readonly LocalKindDifference[];
  readonly unobserved: readonly ExpectedLocalKindChange[];
}

export function diffLocalKindRows(
  baseline: readonly LocalKindRow[],
  actual: readonly LocalKindRow[],
): LocalKindDifference[] {
  const before = new Map(baseline.map((row) => [row.path, row]));
  const after = new Map(actual.map((row) => [row.path, row]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  return paths.flatMap((path): LocalKindDifference[] => {
    const was = before.get(path);
    const is = after.get(path);
    if (was === undefined || is === undefined)
      return [{ path, field: 'row', baseline: was ?? null, actual: is ?? null }];
    return LOCAL_KIND_FIELDS.filter(
      (field) => JSON.stringify(was[field]) !== JSON.stringify(is[field]),
    ).map((field) => ({ path, field, baseline: was[field], actual: is[field] }));
  });
}

export function compareLocalKindRows(
  baseline: readonly LocalKindRow[],
  actual: readonly LocalKindRow[],
  expected: readonly ExpectedLocalKindChange[],
): LocalKindComparison {
  const differences = diffLocalKindRows(baseline, actual);
  const matches = (change: ExpectedLocalKindChange, difference: LocalKindDifference): boolean =>
    change.path === difference.path &&
    change.field === difference.field &&
    (!('becomes' in change) ||
      JSON.stringify(change.becomes) === JSON.stringify(difference.actual));
  return {
    unexpected: differences.filter(
      (difference) => !expected.some((change) => matches(change, difference)),
    ),
    unobserved: expected.filter(
      (change) => !differences.some((difference) => matches(change, difference)),
    ),
  };
}

export function describeLocalKindDifference(difference: LocalKindDifference): string {
  return `${difference.path} ${difference.field}: ${JSON.stringify(difference.baseline)} -> ${JSON.stringify(difference.actual)}`;
}

const ForwardLinksSchema = z.object({
  items: z.array(z.object({ kind: z.string(), target: z.string().optional() })),
  assets: z.array(z.object({ kind: z.string(), target: z.string(), path: z.string().optional() })),
});
const BacklinksSchema = z.object({ items: z.array(z.object({ path: z.string() })) });
const TaggedDocumentsSchema = z.object({ items: z.array(z.object({ path: z.string() })) });

function linkRowLabel(link: { readonly kind: string; readonly target?: string }): string {
  return link.kind === 'external' ? 'external:' : `doc:${link.target ?? ''}`;
}

async function readJson<T>(response: Promise<Response>, schema: z.ZodType<T>): Promise<T> {
  const answered = await response;
  const body = await answered.text();
  if (!answered.ok) throw new Error(`${answered.url} answered ${answered.status}: ${body}`);
  return schema.parse(JSON.parse(body));
}

async function writeFixture(
  folder: string,
  fixture: ReadonlyMap<string, Uint8Array>,
): Promise<void> {
  for (const [relPath, bytes] of fixture) {
    const target = join(folder, relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), BRAIN_CONFIG);
}

function openingFor(entry: FileEntry | undefined, entries: readonly FileEntry[]): LocalKindOpening {
  if (entry === undefined) return { kind: 'none' };
  const action = resolveFileTreeSelectionAction(fileEntryToTreePath(entry), entries);
  if (action.kind !== 'document') return { kind: action.kind };
  const listed = entries.find(
    (item): item is DocumentEntry => isDocumentEntry(item) && item.docName === action.path,
  );
  return {
    kind: 'document',
    docName: action.path,
    editor: documentEditorKind(action.path, listed?.docExt),
  };
}

function routeOf(
  listedDocument: FileEntry | undefined,
  listedAsset: FileEntry | undefined,
): LocalKindRoute {
  if (listedDocument !== undefined) return 'document';
  return listedAsset === undefined ? 'unlisted' : 'asset';
}

export interface LocalHostServer {
  readonly localBrain: LocalBrainRuntime;
  readonly serverInstance: { readonly hocuspocus: Hocuspocus };
}

export interface LocalHostProbe {
  readonly server: LocalHostServer;
  readonly port: number;
  readonly entries: readonly FileEntry[];
}

interface FixtureFolder {
  readonly root: string;
  readonly folder: string;
  readonly home: string;
}

async function withFixtureFolder<T>(
  fixture: ReadonlyMap<string, Uint8Array>,
  run: (dirs: FixtureFolder) => Promise<T>,
): Promise<T> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-kinds-')));
  const folder = join(root, 'folder');
  const home = join(root, 'home');
  try {
    await mkdir(join(home, '.claude', 'skills'), { recursive: true });
    await writeFixture(folder, fixture);
    return await run({ root, folder, home });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function inspectHost<T>(
  server: LocalHostServer,
  port: number,
  inspect: (probe: LocalHostProbe) => Promise<T>,
): Promise<T> {
  const listing = await readBrainListing(port, { recursive: true });
  return inspect({ server, port, entries: toFileEntries(listing.items) });
}

export async function withHarnessLocalHost<T>(
  fixture: ReadonlyMap<string, Uint8Array>,
  inspect: (probe: LocalHostProbe) => Promise<T>,
): Promise<T> {
  return withFixtureFolder(fixture, async ({ folder, home }) => {
    const host = await createInspectableServer({ contentDir: folder, configHomedirOverride: home });
    try {
      const { localBrain, hocuspocus, port } = host;
      return await inspectHost({ localBrain, serverInstance: { hocuspocus } }, port, inspect);
    } finally {
      await host.shutdown();
    }
  });
}

export async function fileTreeOpening(port: number, path: string): Promise<LocalKindOpening> {
  const listing = await readBrainListing(port, { recursive: true });
  const entries = toFileEntries(listing.items);
  return openingFor(
    entries.find((entry) => fileEntryToTreePath(entry) === path),
    entries,
  );
}

export interface LoadedDocument {
  readonly source: string;
  readonly fragmentLength: number;
}

export async function readLoadedDocument(
  probe: LocalHostProbe,
  docName: string,
): Promise<LoadedDocument> {
  const connection = await probe.server.serverInstance.hocuspocus.openDirectConnection(docName);
  try {
    const document = connection.document;
    if (document === null) throw new Error(`${docName} did not load`);
    return {
      source: document.getText('source').toString(),
      fragmentLength: document.getXmlFragment('default').length,
    };
  } finally {
    await connection.disconnect();
  }
}

export function characterizeLocalHost(
  fixture: ReadonlyMap<string, Uint8Array> = LOCAL_KIND_FIXTURE,
): Promise<LocalKindRow[]> {
  return withHarnessLocalHost(fixture, (probe) => characterizeRows(probe, fixture));
}

async function characterizeRows(
  probe: LocalHostProbe,
  fixture: ReadonlyMap<string, Uint8Array>,
): Promise<LocalKindRow[]> {
  const { server, port, entries } = probe;
  const registry = server.localBrain.storage.docRegistry;
  const docNameByPath = new Map<string, string>();
  for (const name of registry.list()) {
    const id = registry.idForName(name);
    const path = id === undefined ? undefined : registry.pathForId(id);
    if (path !== undefined) docNameByPath.set(path, name);
  }
  const tagged = new Map<string, string[]>();
  for (const tag of LOCAL_KIND_TAGS) {
    const { items } = await readJson(fetchTaggedDocuments(port, tag), TaggedDocumentsSchema);
    for (const { path } of items) {
      const docName = docNameByPath.get(path) ?? path;
      tagged.set(docName, [...(tagged.get(docName) ?? []), tag]);
    }
  }
  const rows: LocalKindRow[] = [];
  for (const path of [...fixture.keys()].sort()) {
    const docName = docNameByPath.get(path) ?? null;
    const listedDocument = entries.find(
      (entry) => entry.kind === 'document' && entry.docName === docName,
    );
    const listedAsset = entries.find((entry) => entry.kind === 'asset' && entry.path === path);
    const listed = listedDocument ?? listedAsset;
    if (docName === null) {
      rows.push({
        path,
        route: routeOf(listedDocument, listedAsset),
        docName: null,
        suffix: null,
        markdownBridged: null,
        opensAs: openingFor(listed, entries),
        linksOut: null,
        linksIn: null,
        tags: null,
      });
      continue;
    }
    const forward = await readJson(fetchForwardLinks(port, path), ForwardLinksSchema);
    const back = await readJson(fetchBacklinks(port, path), BacklinksSchema);
    rows.push({
      path,
      route: routeOf(listedDocument, listedAsset),
      docName,
      suffix: path.slice(docName.length),
      markdownBridged: null,
      opensAs: openingFor(listed, entries),
      linksOut: [
        ...forward.items.map(linkRowLabel),
        ...forward.assets.map(
          (asset) => `file:${asset.kind === 'resolved' ? (asset.path ?? '') : asset.target}`,
        ),
      ].sort(),
      linksIn: back.items.map((link) => docNameByPath.get(link.path) ?? link.path).sort(),
      tags: tagged.get(docName) ?? [],
    });
  }
  const bridged: LocalKindRow[] = [];
  for (const row of rows) {
    if (row.docName === null) {
      bridged.push(row);
      continue;
    }
    const loaded = await readLoadedDocument(probe, row.docName);
    bridged.push({ ...row, markdownBridged: loaded.fragmentLength > 0 });
  }
  return bridged;
}
