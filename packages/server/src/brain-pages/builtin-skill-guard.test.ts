import { expect, test, vi } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES } from '../skill-bundles.ts';
import type { PageWrite } from './context.ts';
import { deleteBrainPath } from './delete.ts';
import { duplicateBrainPath } from './duplicate.ts';

const LOGO = '.claude/skills/openknowledge/assets/logo.png';
const LINKED = '.claude/skills/openknowledge/references/linked.md';

function write(symlinked: boolean) {
  const docRegistry = {
    folderGraph: () => [],
    symlinkAt: (path: string) =>
      symlinked && path === LINKED ? { target: 'elsewhere.md' } : undefined,
    resolveLinkedPath: (path: string) =>
      path === 'S' ? '.claude/skills/openknowledge/references' : undefined,
    removeSymlink: vi.fn(async () => ({ ok: true }) as const),
    deleteAssetRecord: vi.fn(async () => ({ ok: true }) as const),
    duplicateAssetRecord: vi.fn(async () => ({ ok: true, path: LOGO }) as const),
  };
  const application = {
    docRegistry,
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    signal: vi.fn(),
  };
  const page: PageWrite = {
    application: application as unknown as BrainApplication,
    attribution: { actor: 'person', session: 's', summary: undefined },
    writerKey: 'person',
    requestId: 'request-1',
  };
  return { page, docRegistry };
}

const refused = {
  problem: { status: 400, type: 'urn:openknowledge:error:reserved-document-name' },
};

test('deleting a registered link inside the built-in skill is refused and removes nothing', async () => {
  const { page, docRegistry } = write(true);
  await expect(deleteBrainPath(page, { kind: 'file', path: LINKED })).rejects.toMatchObject(
    refused,
  );
  expect(docRegistry.removeSymlink).not.toHaveBeenCalled();
});

test('deleting that link through a folder link that points into the built-in skill is refused and removes nothing', async () => {
  const { page, docRegistry } = write(true);
  await expect(deleteBrainPath(page, { kind: 'file', path: 'S/linked.md' })).rejects.toMatchObject(
    refused,
  );
  expect(docRegistry.removeSymlink).not.toHaveBeenCalled();
});

test('deleting a built-in skill attachment directly is refused and deletes nothing', async () => {
  const { page, docRegistry } = write(false);
  await expect(deleteBrainPath(page, { kind: 'asset', path: LOGO })).rejects.toMatchObject(refused);
  expect(docRegistry.deleteAssetRecord).not.toHaveBeenCalled();
});

test('duplicating a built-in skill attachment is refused and copies nothing', async () => {
  const { page, docRegistry } = write(false);
  await expect(duplicateBrainPath(page, { kind: 'asset', path: LOGO })).rejects.toMatchObject(
    refused,
  );
  expect(docRegistry.duplicateAssetRecord).not.toHaveBeenCalled();
});
