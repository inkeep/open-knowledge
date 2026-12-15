import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createContentFilterAsync } from '@inkeep/openknowledge-server';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let folder: string;
let stateRoot: string;
let local: LocalBrainRuntime | undefined;
let runtime: Awaited<ReturnType<typeof createBrainRuntime>> | undefined;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-copy-sync-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-local-copy-sync-state-'));
});
afterEach(async () => {
  await runtime?.destroy();
  runtime = undefined;
  await local?.close();
  local = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function put(path: string, text: string) {
  await mkdir(dirname(join(folder, path)), { recursive: true });
  await writeFile(join(folder, path), text);
}

test.each([
  { label: 'plain text', control: '' },
  { label: 'retained C0', control: '\u0001' },
])(
  'a canonical SKILL.md edited on disk refreshes untouched store copies and leaves forks ($label)',
  async ({ control }) => {
    const skillMd = (body: string) =>
      `---\nname: pdf\ndescription: Pdf skill.\n---\n${body}${control}\n`;
    const copies = new Set(['.claude/skills/pdf', '.cursor/skills/pdf', '.codex/skills/pdf']);
    for (const dir of copies) await put(`${dir}/SKILL.md`, skillMd('# One'));
    const errors: unknown[] = [];
    local = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      filter: await createContentFilterAsync({
        projectDir: folder,
        contentDir: folder,
        includeAssets: false,
        inPlaceSkillDirs: copies,
        rescanInPlaceSkillDirs: () => copies,
      }),
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => errors.push(error),
    });
    const active = local;
    const recorded = active.storage.skillCopyPlacements;
    if (!recorded) throw new Error('local storage has no copy placements');
    runtime = await createBrainRuntime({
      websiteTransport: { fetch: globalThis.fetch },

      storage: {
        ...active.storage,
        skillCopyPlacements: {
          list: () => recorded.list(),
          record: (rows, authority) => recorded.record(rows, authority),
          forget: (skillName, copyPaths, authority) =>
            recorded.forget(skillName, copyPaths, authority),
        },
      },
      serverInstanceId: 'local-copy-sync',
      maxResidentDocuments: 4,
      principalResolver: {
        name: 'test',
        async resolve() {
          return { outcome: 'resolved', principal: { id: 'principal-test', source: 'test' } };
        },
      },
    });
    const copySync = runtime.skillCopySync;
    if (!copySync) throw new Error('local storage did not build the copy sync');
    await copySync.settled();
    const placements = async () =>
      (await active.storage.skillCopyPlacements?.list())?.map((row) => row.copyPath).sort();
    expect(await placements()).toEqual(['.codex/skills/pdf', '.cursor/skills/pdf']);
    const syncCommits = async () =>
      (
        await active.project.db.query<{
          principal_id: string | null;
          actor_connection_type: string | null;
        }>(
          "SELECT DISTINCT actor_timestamp, principal_id, actor_connection_type FROM doc_updates WHERE session = 'skill-copy-sync'",
        )
      ).rows.map(({ principal_id, actor_connection_type }) => ({
        principal_id,
        actor_connection_type,
      }));
    const stored = async (path: DocumentPath) => {
      const head = await active.storage.collaborationPersistence.readStoredHead(path);
      return head.ok ? head.content : undefined;
    };

    await put('.codex/skills/pdf/SKILL.md', skillMd('# Fork'));
    await active.files.reconcile();
    await copySync.settled();
    expect(await stored(storedDocumentPath('.codex/skills/pdf/SKILL.md'))).toBe(skillMd('# Fork'));
    expect(await syncCommits()).toEqual([]);

    await put('.claude/skills/pdf/SKILL.md', skillMd('# Two'));
    await active.files.reconcile();
    await copySync.settled();
    expect(await stored(storedDocumentPath('.cursor/skills/pdf/SKILL.md'))).toBe(skillMd('# Two'));
    expect(await stored(storedDocumentPath('.codex/skills/pdf/SKILL.md'))).toBe(skillMd('# Fork'));
    expect(await syncCommits()).toEqual([
      { principal_id: 'openknowledge-service', actor_connection_type: 'system' },
    ]);
    await expect
      .poll(() => readFile(join(folder, '.cursor/skills/pdf/SKILL.md'), 'utf8'), { timeout: 5_000 })
      .toBe(skillMd('# Two'));
    expect(await readFile(join(folder, '.codex/skills/pdf/SKILL.md'), 'utf8')).toBe(
      skillMd('# Fork'),
    );
    await active.files.reconcile();
    await copySync.settled();
    expect(await syncCommits()).toHaveLength(1);
    expect(errors).toEqual([]);
  },
);
