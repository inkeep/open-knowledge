import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicWriteFile } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import {
  freshSlotResidue,
  parseServerResetResidue,
  serverResetResidueProblems,
} from '../stress/_helpers/reuse/fresh-slot.ts';
import { trackWorkerContent } from '../stress/_helpers/worker-content-guard.ts';

const FIXTURE_DOCS = ['test-doc.md', 'sidebar-folder/nested-doc.md'] as const;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, text = ''): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, 'utf-8');
}

function freshSlot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-fresh-slot-')));
  roots.push(root);
  write(root, 'test-doc.md');
  write(root, 'sidebar-folder/nested-doc.md');
  mkdirSync(join(root, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(root, '.openknowledge', 'skills'), { recursive: true });
  mkdirSync(join(root, '.openknowledge', 'threads'), { recursive: true });
  write(root, '.openknowledge/local/.gitignore', '*\n');
  write(root, '.openknowledge/local/cache/main/backlinks.json', '{}');
  write(root, '.openknowledge/local/cache/tags.json', '{}');
  write(root, '.openknowledge/local/principal.json', '{}');
  write(root, '.openknowledge/local/server.lock', '{}');
  write(root, '.openknowledge/local/state.json', '{}');
  write(root, '.openknowledge/local/stale-external-writes.json', '{}');
  write(root, '.openknowledge/local/receipts.jsonl', '');
  write(root, '.openknowledge/local/removed-docs.json', '{}');
  write(root, '.git/HEAD', 'ref: refs/heads/main\n');
  return root;
}

describe('a reset slot is compared with what a freshly booted server holds', () => {
  test('the tree a freshly booted test server writes has no residue', () => {
    expect(freshSlotResidue(freshSlot(), FIXTURE_DOCS)).toEqual([]);
  });

  test('the shared agent registry cache is persistent server-owned state', async () => {
    const root = freshSlot();
    const tracker = trackWorkerContent(root);
    const cacheDirectory = join(root, '.openknowledge/agents');
    const cachePath = join(cacheDirectory, 'acp-registry-cache.json');
    const payload = '{"agents":[]}\n';
    const during: {
      files: { name: string; text: string }[];
      cacheExists: boolean;
      workerLeftovers: string[];
      slotResidue: readonly string[];
    }[] = [];
    mkdirSync(cacheDirectory);
    await atomicWriteFile(cachePath, payload, {
      beforeRename: () => {
        during.push({
          files: readdirSync(cacheDirectory).map((name) => ({
            name,
            text: readFileSync(join(cacheDirectory, name), 'utf8'),
          })),
          cacheExists: existsSync(cachePath),
          workerLeftovers: tracker.check().leftovers,
          slotResidue: freshSlotResidue(root, FIXTURE_DOCS),
        });
      },
    });

    expect(during).toEqual([
      {
        files: [
          {
            name: expect.stringMatching(/^acp-registry-cache\.json\.tmp\.[0-9a-f-]+$/),
            text: payload,
          },
        ],
        cacheExists: false,
        workerLeftovers: [],
        slotResidue: [],
      },
    ]);
    expect(readFileSync(cachePath, 'utf8')).toBe(payload);
    expect(tracker.check().leftovers).toEqual([]);
    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([]);
  });

  test('unknown shared agent state is residue', () => {
    const root = freshSlot();
    const tracker = trackWorkerContent(root);
    write(root, '.openknowledge/agents/unexpected.json', '{}\n');
    write(root, '.openknowledge/agents/acp-registry-cache.json.tmp.kept', 'test content\n');
    write(
      root,
      '.openknowledge/agents/acp-registry-cache.json.tmp.kept.tmp.00000000-0000-4000-8000-000000000000',
      'test content\n',
    );

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.openknowledge/agents/acp-registry-cache.json.tmp.kept is not in a freshly booted slot',
      '.openknowledge/agents/acp-registry-cache.json.tmp.kept.tmp.00000000-0000-4000-8000-000000000000 is not in a freshly booted slot',
      '.openknowledge/agents/unexpected.json is not in a freshly booted slot',
    ]);
    expect(tracker.check().leftovers).toEqual(
      expect.arrayContaining([
        '.openknowledge/agents/acp-registry-cache.json.tmp.kept',
        '.openknowledge/agents/acp-registry-cache.json.tmp.kept.tmp.00000000-0000-4000-8000-000000000000',
        '.openknowledge/agents/unexpected.json',
      ]),
    );
  });

  test('the legacy brain-local registry cache is residue', () => {
    const root = freshSlot();
    write(root, '.openknowledge/local/acp-registry-cache.json', '{}\n');

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.openknowledge/local/acp-registry-cache.json is not in a freshly booted slot',
    ]);
  });

  test('saved settings of every scope are residue', () => {
    const root = freshSlot();
    write(root, '.openknowledge/config.yml', 'content: {}\n');
    write(root, '.openknowledge/local/config.yml', 'search: {}\n');
    write(root, '.openknowledge/global.yml', 'editor:\n  wordWrap: false\n');
    write(root, '.openknowledge/themes/mine.yaml', 'scheme: mine\n');
    write(root, '.ok/config.yml', 'content: {}\n');

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.ok is not in a freshly booted slot',
      '.openknowledge/config.yml is not in a freshly booted slot',
      '.openknowledge/global.yml is not in a freshly booted slot',
      '.openknowledge/local/config.yml is not in a freshly booted slot',
      '.openknowledge/themes is not in a freshly booted slot',
    ]);
  });

  test('a saved brain settings copy is residue', () => {
    const root = freshSlot();
    write(
      root,
      '.openknowledge/local/brain-settings.yml',
      'content:\n  attachmentFolderPath: assets\n',
    );

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.openknowledge/local/brain-settings.yml is not in a freshly booted slot',
    ]);
  });

  test('the local brain marker and runtime directory written at boot are admitted', () => {
    const root = freshSlot();
    write(root, '.openknowledge/local/brain.json', '{}');
    write(root, '.openknowledge/local/test-runtime/project.sqlite', 'database');

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([]);
  });

  test('local runtime boot artifacts must have their expected filesystem shape', () => {
    const root = freshSlot();
    mkdirSync(join(root, '.openknowledge/local/brain.json'));
    write(root, '.openknowledge/local/test-runtime', 'not a directory');

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.openknowledge/local/brain.json is not a file',
      '.openknowledge/local/test-runtime is not a directory',
    ]);
  });

  test('local runtime boot artifacts cannot be symlinks', () => {
    const root = freshSlot();
    symlinkSync(join(root, 'test-doc.md'), join(root, '.openknowledge/local/brain.json'));
    symlinkSync(root, join(root, '.openknowledge/local/test-runtime'));

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.openknowledge/local/brain.json is not a file',
      '.openknowledge/local/test-runtime is not a directory',
    ]);
  });

  test('created content, edited fixture documents and missing fixtures are residue', () => {
    const root = freshSlot();
    write(root, 'created.md', '# made by a test\n');
    write(root, 'test-doc.md', 'edited\n');
    write(root, 'sidebar-folder/extra.md', '');
    rmSync(join(root, 'sidebar-folder', 'nested-doc.md'));
    rmSync(join(root, '.claude', 'skills'), { recursive: true });

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.claude/skills is missing',
      'created.md is not in a freshly booted slot',
      'sidebar-folder/extra.md is not in a freshly booted slot',
      'sidebar-folder/nested-doc.md is missing',
      'test-doc.md is not empty',
    ]);
  });

  test('an installed skill is residue', () => {
    const root = freshSlot();
    write(root, '.claude/skills/helper/SKILL.md', '---\nname: helper\n---\n');
    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.claude/skills/helper is not in a freshly booted slot',
    ]);
  });

  test('a chat thread a test leaves is residue', () => {
    const root = freshSlot();
    write(root, '.openknowledge/threads/6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b.meta.json', '{}');
    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      '.openknowledge/threads/6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b.meta.json is not in a freshly booted slot',
    ]);
  });

  test('a symlink where the slot expects a directory or file is residue', () => {
    const root = freshSlot();
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ok-fresh-slot-elsewhere-')));
    roots.push(elsewhere);
    rmSync(join(root, 'sidebar-folder'), { recursive: true });
    symlinkSync(elsewhere, join(root, 'sidebar-folder'));
    rmSync(join(root, 'test-doc.md'));
    symlinkSync(join(elsewhere, 'missing.md'), join(root, 'test-doc.md'));

    expect(freshSlotResidue(root, FIXTURE_DOCS)).toEqual([
      'sidebar-folder is not a directory',
      'test-doc.md is not a file',
    ]);
  });
});

describe('the server reset report', () => {
  test('a report naming nothing left behind has no problems', () => {
    const residue = parseServerResetResidue({
      scope: 'server',
      residue: {
        loadedDocuments: [],
        clientConnections: 0,
        agentSessions: 0,
        agentPresence: [],
        staleExternalWrites: [],
        removedDocuments: [],
      },
    });

    expect(serverResetResidueProblems(residue)).toEqual([]);
  });

  test('documents, connections, sessions and presence the server kept are each named', () => {
    const residue = parseServerResetResidue({
      scope: 'server',
      residue: {
        loadedDocuments: ['notes'],
        clientConnections: 2,
        agentSessions: 1,
        agentPresence: ['agent-a'],
        staleExternalWrites: ['drafts/plan'],
        removedDocuments: ['old-notes'],
      },
    });

    expect(serverResetResidueProblems(residue)).toEqual([
      'loaded documents notes',
      '2 client connections',
      '1 agent sessions',
      'agent presence for agent-a',
      'stale external writes for drafts/plan',
      'removal records for old-notes',
    ]);
  });

  test('a residue field this check does not inspect is rejected, so leftover state of a new kind discards the slot', () => {
    expect(() =>
      parseServerResetResidue({
        scope: 'server',
        residue: {
          loadedDocuments: [],
          clientConnections: 0,
          agentSessions: 0,
          agentPresence: [],
          staleExternalWrites: [],
          removedDocuments: [],
          watchedFolders: ['drafts'],
        },
      }),
    ).toThrow(
      'the test-reset response residue reports watchedFolders, which this check does not inspect',
    );
  });

  test('a body that is not a server-scope report is rejected', () => {
    expect(() => parseServerResetResidue({})).toThrow(
      'the test-reset response is not a server-scope report',
    );
    expect(() =>
      parseServerResetResidue({
        scope: 'server',
        residue: { loadedDocuments: 'notes', clientConnections: 0, agentSessions: 0 },
      }),
    ).toThrow('the test-reset response residue.loadedDocuments is not a list of strings');
  });
});
