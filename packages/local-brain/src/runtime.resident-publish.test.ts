import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let runtime: LocalBrainRuntime | undefined;
const directories: string[] = [];

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function loadResident(active: LocalBrainRuntime, name: DocumentPath): Promise<Y.Doc> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName: name,
  } as unknown as LoadPayload);
  return document;
}

test.each([
  ['succeeds', false],
  ['fails after its apply', true],
] as const)(
  'a resident publish that %s settles its observation while the document is still open',
  async (_, failAfterApply) => {
    const folder = await mkdtemp(join(tmpdir(), 'ok-resident-publish-'));
    const stateRoot = await mkdtemp(join(tmpdir(), 'ok-resident-publish-state-'));
    directories.push(folder, stateRoot);
    await writeFile(join(folder, 'note.md'), 'first words\n');
    const residents = new Map<DocumentPath, Y.Doc>();
    const applied: DocumentPath[] = [];
    const settledWhileOpen: boolean[] = [];
    runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async (name) => residents.get(name),
      invalidateResident: async (name) => {
        residents.delete(name);
      },
      observeResidentPublish: (name) => ({
        observe(apply) {
          const result = apply();
          applied.push(name);
          if (failAfterApply) throw new Error('append failed after the apply');
          return result;
        },
        settle() {
          settledWhileOpen.push(residents.has(name));
        },
      }),
      onError: () => undefined,
    });
    const document = await loadResident(runtime, storedDocumentPath('note.md'));
    residents.set(storedDocumentPath('note.md'), document);

    await writeFile(join(folder, 'note.md'), 'second words\n');
    await runtime.files.reconcile().catch(() => undefined);

    expect(applied).toEqual(['note.md']);
    expect(settledWhileOpen).toEqual([true]);
    expect(residents.has(storedDocumentPath('note.md'))).toBe(!failAfterApply);
    document.destroy();
  },
);
