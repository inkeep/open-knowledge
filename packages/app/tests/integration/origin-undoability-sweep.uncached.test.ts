import { existsSync, globSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../../test-support/test-only-source-file.mjs';

type UndoClass =
  | 'agent-session-um'
  | 'agent-undo-system'
  | 'client-editor-um'
  | 'system-not-undoable'
  | 'no-undo-manager'
  | 'replay-not-undoable';

interface UndoRow {
  undo: UndoClass;
  why: string;
  contract: string;
  clearsSourceUndoOnModeReturn?: true;
}

const ORIGIN_UNDO_CONTRACT: Record<string, UndoRow> = {
  AGENT_WRITE_ORIGIN: {
    undo: 'agent-session-um',
    clearsSourceUndoOnModeReturn: true,
    why: 'Typed exemplar for the agent-write origin; real writes carry the per-session session.origin. Undoable only by the server per-session UndoManager, never by a human Cmd+Z. The paired write reaches Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract:
      'session-undo-manager.test.ts, integration/agent-undo.test.ts, source-undo-mode-flip.test.ts',
  },
  FILE_WATCHER_ORIGIN: {
    undo: 'system-not-undoable',
    clearsSourceUndoOnModeReturn: true,
    why: 'Disk-to-CRDT intake (paired). A system origin tracked by no UndoManager. The paired write reaches Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract: 'external-change disk intake (system origin), source-undo-mode-flip.test.ts',
  },
  COMMITTED_PUBLICATION_ORIGIN: {
    undo: 'system-not-undoable',
    clearsSourceUndoOnModeReturn: true,
    why: 'The store host publishing a committed outside change into an open document, with the fragment derived from Y.Text in the same paired transaction. A system origin tracked by no UndoManager. The paired write reaches Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract: 'store-host publish intake (system origin), source-undo-mode-flip.test.ts',
  },
  ROLLBACK_ORIGIN: {
    undo: 'system-not-undoable',
    clearsSourceUndoOnModeReturn: true,
    why: 'Timeline restore rewrites body + fragment as a paired write; deliberately not client-undoable, and it stales pre-rollback client undo items. The paired write reaches Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract: 'undo-after-rollback.test.ts, source-undo-mode-flip.test.ts',
  },
  EMPTY_FRAGMENT_SEED_ORIGIN: {
    undo: 'system-not-undoable',
    why: 'Seeds the one empty paragraph a never-typed page loads with on the store host, into Y.XmlFragment only. Applied under skipStoreHooks and tracked by no UndoManager, so no Cmd+Z can remove the paragraph the first edit is typed into. It never reaches Y.Text(source), so it cannot clear the source undo history.',
    contract: 'server-observer-extension.test.ts, empty-page-fragment.test.ts',
  },
  HELD_PAGE_FIRST_SYNC_ORIGIN: {
    undo: 'system-not-undoable',
    why: 'Drops the empty paragraph the store host seeded into a new page when the page also holds paragraphs typed before its create answered, on the first sync after the create. Into Y.XmlFragment only, tracked by no UndoManager, so no Cmd+Z brings the stray blank line back; Observer A derives Y.Text from the result.',
    contract: 'held-page-first-sync.test.ts, integration/new-page-typed-before-create.test.ts',
  },
  HELD_PAGE_MOVE_ORIGIN: {
    undo: 'replay-not-undoable',
    clearsSourceUndoOnModeReturn: true,
    why: 'Copies what was typed into a new page held for its create, and anything typed there until its editor unmounts, into the page under the next free name when the first name was taken. A copy of edits the person already made, never sent under the old name, so it is not a fresh Cmd+Z-undoable action. A copied Y.Text(source) edit can land while source mode is inactive and clear the source undo history on return.',
    contract:
      'integration/new-page-typed-before-create.test.ts, App.new-file-opens-before-create.browser.test.tsx, source-undo-mode-flip.test.ts',
  },
  HELD_PAGE_RESTORE_ORIGIN: {
    undo: 'replay-not-undoable',
    clearsSourceUndoOnModeReturn: true,
    why: 'Restores what was typed into a new page held for its create, from the copy this device kept, after a crash or reload, into the held page whose create is sent again. A copy of edits the person already made, so it is not a fresh Cmd+Z-undoable action. A restored Y.Text(source) edit can land while source mode is inactive and clear the source undo history on return.',
    contract:
      'integration/new-page-typed-before-create.test.ts, App.new-file-survives-crash.browser.test.tsx, source-undo-mode-flip.test.ts',
  },
  MERMAID_DIAGRAM_EDIT_ORIGIN: {
    undo: 'client-editor-um',
    why: 'Diagram-label commits, tracked by the MermaidDocEditor own client Y.UndoManager so Cmd+Z reverts a label edit.',
    contract: 'MermaidDocEditor.test.ts (own UndoManager)',
  },
  FORM_WRITE_ORIGIN: {
    undo: 'no-undo-manager',
    clearsSourceUndoOnModeReturn: true,
    why: 'Frontmatter property-panel write to the YAML region of Y.Text; single-root, captured by no editor UndoManager, and one landing while source mode is inactive clears the source undo history on return.',
    contract: 'write-surface-undo-exclusion.test.ts, source-undo-mode-flip.test.ts',
  },
  SOURCE_PASTE_ORIGIN: {
    undo: 'no-undo-manager',
    clearsSourceUndoOnModeReturn: true,
    why: 'Chunked large source-mode paste writing Y.Text(source) directly, bypassing CM6 dispatch; captured by no editor UndoManager. Issued only from the source view paste handler, but the chunked insert yields per animation frame, so a tail chunk can land after a mode flip and clear the source undo history on return.',
    contract: 'write-surface-undo-exclusion.test.ts, source-undo-mode-flip.test.ts',
  },
  UNDO_TRACKED_LOCAL_ORIGIN: {
    undo: 'client-editor-um',
    why: 'Puts back the selection a failed chunked Source paste replaced, after its surviving pasted bytes are removed under SOURCE_PASTE_ORIGIN. Null, the origin a new Y.UndoManager tracks by default, so the source editor UndoManager captures the restore beside the selection delete the binding made and Cmd+Z does not insert the selection a second time. Tracked, so it never clears the source undo history on mode return.',
    contract: 'source-clipboard-chunked-placement.test.ts',
  },
  TAB_REPLAY_ORIGIN: {
    undo: 'replay-not-undoable',
    clearsSourceUndoOnModeReturn: true,
    why: 'Recovery replay of buffered updates onto a recycled provider. The replayed bytes are durable but not Cmd+Z-undoable — post-recycle, the last pre-hiccup edits are recovery machinery, not a fresh user action. The replay reaches Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract: 'undo-recycle-reset.test.ts, source-undo-mode-flip.test.ts',
  },
};

const FACTORY_ORIGIN_ROWS: Record<string, UndoRow> = {
  createSessionOrigin: {
    undo: 'agent-session-um',
    clearsSourceUndoOnModeReturn: true,
    why: 'Mints the per-session frozen agent-write origin (session.origin); object-identity-unique, added to the session UndoManager trackedOrigins so only that session can undo its writes. Its paired writes reach Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract:
      'session-undo-manager.test.ts, integration/agent-undo.test.ts, source-undo-mode-flip.test.ts',
  },
  createUndoOrigin: {
    undo: 'agent-undo-system',
    clearsSourceUndoOnModeReturn: true,
    why: 'Mints the per-session agent-undo origin (session.undoOrigin); filtered out of its own stack so undo-of-undo never stacks. Idle-LRU eviction destroys the session UndoManager, and a later undo gets the loud no-active-session refusal rather than a wrong-frame pop. Its undo writes reach Y.Text(source), so one landing while source mode is inactive clears the source undo history on return.',
    contract:
      'integration/agent-undo.test.ts, agent-sessions.eviction.test.ts, source-undo-mode-flip.test.ts',
  },
};

const RESERVED_UNDO_ROWS: Record<string, UndoRow> = {
  'machine-merge': {
    undo: 'system-not-undoable',
    why: 'Reserved for the conflict spec machine-merge landing; a system paired write excluded from undo pending cross-spec convergence. Becomes an ORIGIN_UNDO_CONTRACT row when the origin ships.',
    contract: 'reserved (conflict spec extension point)',
  },
};

const NON_CONTENT_ORIGINS: Record<string, string> = {
  STAGED_DERIVE_ORIGIN:
    'Stamps the fragment derivation on a detached fork Y.Doc inside an exec commit; its bytes are merged into the commit update and reach live documents only under the exec apply path, never under this origin.',
  STAGED_SOURCE_ORIGIN:
    'Stamps staged source edits (exec writes and source-link rewrites) on a detached scratch or clone Y.Doc before commitStagedWrites persists the resulting update; live documents receive those bytes under the exec or managed-rename commit path, never under this origin.',
  UNDO_PREVIEW_ORIGIN:
    'Stamps a dry-run agent undo on a detached preview Y.Doc that measures the source an undo would leave before the size line is checked; the preview is destroyed and its bytes never reach a live document.',
  OBSERVER_SYNC_ORIGIN:
    'The bridge itself — Observer A/B cross-CRDT self-skip; routing it through a UndoManager or the content sweep would loop.',
  EFFECT_CAPTURE_ORIGIN:
    'agent-effects Y.Map ring-buffer side-channel; touches no Y.Text/XmlFragment content.',
  ORIGIN_TREE_TO_TEXT:
    'Client observer-direction baseline marker; the client cross-CRDT write path is deleted (precedent #single-writer-cross-crdt-sync), so it drives no content write.',
  ORIGIN_TEXT_TO_TREE:
    'Client observer-direction baseline marker; the client cross-CRDT write path is deleted (precedent #single-writer-cross-crdt-sync), so it drives no content write.',
  SELECTION_ORIGIN_META_KEY:
    'A ProseMirror selection transaction-meta key, not a Y.Doc transaction origin.',
  DEFAULT_INTAKE_ORIGIN:
    'The uninstall-feedback submission source label, not a CRDT transaction origin.',
  LAUNCHER_FREE_ORIGIN:
    'The default provenance stamp on a menu-action dispatch, describing whether the surface that dispatched dismisses itself. It rides the menu-action bus, never a Y.Doc transaction.',
  OPAQUE_ORIGIN_REFUSAL_DETAIL:
    'The problem-details text the server sends when it refuses a null or file: HTTP Origin header, never a Y.Doc transaction origin.',
  APP_SHELL_ORIGIN:
    "The HTTP Origin of the desktop app's own pages, which a local server admits with CORS; a browser origin, never a Y.Doc transaction origin.",
  LOCAL_SERVER_ORIGIN_TEXT:
    'OpenAPI guide text describing the HTTP origins the local server accepts.',
  PRODUCTION_CLOUD_ORIGIN:
    'The HTTP origin of the hosted API used to select the OpenAPI download, not a Y.Doc transaction origin.',
  LOCAL_BRAIN_CLIENT_ORIGIN:
    "The placeholder URL origin a desktop window's public API client for a local brain is built with; its fetch swaps in the shown brain's server address before sending, so it is an HTTP origin, never a Y.Doc transaction origin.",
  CLOUD_CONTENT_ORIGIN_PATH:
    'The well-known URL path where a Cloud deployment declares the origin its download links come from, read by the CLI before it trusts a link; an HTTP route, never a Y.Doc transaction origin.',
};

import {
  CONTRACT_SEARCH_ROOTS as CONTRACT_ROOTS,
  SOURCE_SCAN_ROOTS,
} from './origin-undoability-sweep.reads';

const HERE = import.meta.dirname;

const SRC_ROOTS = SOURCE_SCAN_ROOTS.map((root) => join(HERE, '../../../..', root));
const AGENT_SESSIONS_PATH = join(HERE, '../../../server/src/agent-sessions.ts');
const CONTRACT_SEARCH_ROOTS = CONTRACT_ROOTS.map((root) => join(HERE, '../../../..', root));

const ORIGIN_SEGMENT = /(^|_)ORIGIN(_|$)/;
const CONST_DECL = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=;\n]+)?=/g;
const CONTRACT_TEST_FILE = /[\w./-]+\.test\.tsx?\b/g;

function isScannedSource(fileName: string): boolean {
  if (!fileName.endsWith('.ts') && !fileName.endsWith('.tsx')) return false;
  return !(
    isTestOnlySourceFile(fileName) ||
    fileName.endsWith('-test-harness.ts') ||
    fileName.endsWith('.d.ts')
  );
}

function walkTsFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkTsFiles(full, out);
    else if (isScannedSource(entry)) out.push(full);
  }
}

function enumerateContractTestFiles(): Array<{ owner: string; file: string }> {
  const rows: Array<[string, UndoRow]> = [
    ...Object.entries(ORIGIN_UNDO_CONTRACT),
    ...Object.entries(FACTORY_ORIGIN_ROWS),
    ...Object.entries(RESERVED_UNDO_ROWS),
  ];
  return rows.flatMap(([owner, row]) =>
    (row.contract.match(CONTRACT_TEST_FILE) ?? []).map((file) => ({ owner, file })),
  );
}

function rowsPromisingSourceUndoClear(): Array<[string, UndoRow]> {
  return [
    ...Object.entries(ORIGIN_UNDO_CONTRACT),
    ...Object.entries(FACTORY_ORIGIN_ROWS),
    ...Object.entries(RESERVED_UNDO_ROWS),
  ].filter(([, row]) => row.clearsSourceUndoOnModeReturn);
}

function contractFileHits(file: string): string[] {
  return CONTRACT_SEARCH_ROOTS.flatMap((root) =>
    globSync(`**/${file}`, { cwd: root, exclude: ['node_modules/**'] }).map((hit) =>
      join(root, hit),
    ),
  );
}

function missingSearchRoots(roots: readonly string[]): string[] {
  return roots
    .filter((root) => !existsSync(root))
    .map((root) => relative(join(HERE, '../../..'), root));
}

function enumerateOriginConstants(): string[] {
  const files: string[] = [];
  for (const root of SRC_ROOTS) walkTsFiles(root, files);
  const names = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (!source.includes('ORIGIN')) continue;
    for (const match of source.matchAll(CONST_DECL)) {
      const name = match[1];
      if (ORIGIN_SEGMENT.test(name)) names.add(name);
    }
  }
  return [...names].sort();
}

function findUnclassified(originNames: string[]): string[] {
  return originNames.filter(
    (name) => !(name in ORIGIN_UNDO_CONTRACT) && !(name in NON_CONTENT_ORIGINS),
  );
}

const classifiedNames = [
  ...Object.keys(ORIGIN_UNDO_CONTRACT),
  ...Object.keys(NON_CONTENT_ORIGINS),
].sort();

describe('origin-undoability sweep', () => {
  const declared = enumerateOriginConstants();

  test('every declared origin constant carries an undoability ruling or a non-content reason', () => {
    expect(declared.length).toBeGreaterThanOrEqual(15);
    expect(findUnclassified(declared)).toEqual([]);
  });

  test('the undoability contract has no stale rows (every classified name is declared in source)', () => {
    const stale = classifiedNames.filter((name) => !declared.includes(name));
    expect(stale).toEqual([]);
  });

  test('the per-session factory write + undo origins are present', () => {
    const source = readFileSync(AGENT_SESSIONS_PATH, 'utf8');
    for (const factory of Object.keys(FACTORY_ORIGIN_ROWS)) {
      expect(source).toContain(`function ${factory}`);
    }
  });

  test('the sweep catches an unregistered content origin (planted positive)', () => {
    expect(findUnclassified(['__PLANTED_UNCLASSIFIED_ORIGIN__'])).toEqual([
      '__PLANTED_UNCLASSIFIED_ORIGIN__',
    ]);
    expect(findUnclassified(['FORM_WRITE_ORIGIN', '__PLANTED_UNCLASSIFIED_ORIGIN__'])).toEqual([
      '__PLANTED_UNCLASSIFIED_ORIGIN__',
    ]);
  });

  test('every test file named in a contract ruling resolves to exactly one path', () => {
    const unresolved = enumerateContractTestFiles()
      .map(({ owner, file }) => ({ owner, file, hits: contractFileHits(file) }))
      .filter(({ hits }) => hits.length !== 1);
    expect(unresolved).toEqual([]);
  });

  test('every ruling that promises a source-undo clear cites the mode-flip contract', () => {
    expect(rowsPromisingSourceUndoClear().length).toBeGreaterThanOrEqual(9);
    const missing = rowsPromisingSourceUndoClear()
      .filter(([, row]) => !row.contract.includes('source-undo-mode-flip.test.ts'))
      .map(([owner]) => owner);

    expect(missing).toEqual([]);
  });

  test('the contract resolver catches an invented file (planted positive)', () => {
    expect(contractFileHits('__never_a_real__.test.ts')).toEqual([]);
    expect(contractFileHits(basename(import.meta.filename))).toHaveLength(1);
  });

  test('every contract search root exists, and a missing one is named (planted positive)', () => {
    expect(
      missingSearchRoots(CONTRACT_SEARCH_ROOTS),
      'contract search roots that do not exist: the resolver would stop searching them, so point ' +
        'CONTRACT_SEARCH_ROOTS at where those sources moved',
    ).toEqual([]);
    expect(
      missingSearchRoots([...CONTRACT_SEARCH_ROOTS, join(HERE, '__no_such_search_root__')]),
    ).toEqual([join('app', 'tests', 'integration', '__no_such_search_root__')]);
  });
});
