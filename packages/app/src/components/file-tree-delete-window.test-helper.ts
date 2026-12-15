import type { AssetItem, DocumentItem, FolderItem } from '@inkeep/openknowledge-core/schemas/api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, onTestFinished, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const FILE_DELETE_ROUTE = /\/v1\/brains\/[^/]+\/(documents|folders|assets)\/([^/]+)$/;

const KIND_OF_COLLECTION = {
  documents: 'document',
  folders: 'folder',
  assets: 'asset',
} as const;

export interface SentFileDelete {
  readonly kind: 'document' | 'folder' | 'asset';
  readonly id: string;
  readonly permanent: boolean;
}

export function sentFileDelete(
  url: URL,
  init: RequestInit | undefined,
): SentFileDelete | undefined {
  if ((init?.method ?? 'GET').toUpperCase() !== 'DELETE') return undefined;
  const match = FILE_DELETE_ROUTE.exec(url.pathname);
  const collection = match?.[1];
  const id = match?.[2];
  if (
    id === undefined ||
    (collection !== 'documents' && collection !== 'folders' && collection !== 'assets')
  )
    return undefined;
  return {
    kind: KIND_OF_COLLECTION[collection],
    id: decodeURIComponent(id),
    permanent: url.searchParams.get('permanent') === 'true',
  };
}

export function fileDeletedAnswer(
  item: DocumentItem | FolderItem | AssetItem,
  trashEntryId: string | null,
): Response {
  const deletedAt = new Date().toISOString();
  return Response.json({
    [item.kind]: item,
    trashEntry:
      trashEntryId === null
        ? null
        : {
            id: trashEntryId,
            kind: item.kind,
            path: item.path,
            deletedAt,
            createdAt: deletedAt,
            expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
            bytes: null,
            fileCount: item.kind === 'folder' ? 0 : 1,
          },
  });
}

export const TRASH_REFUSAL =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge could not move the file b-refused.md to the trash (EACCES: permission denied). Delete it again once that error clears.';

export async function exerciseTrashDeleteStopsAtFirstFailure(failure: 'response' | 'disconnect') {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  onTestFinished(() => online.mockRestore());
  const trashed = 'a-trashed';
  const refused = 'b-refused';
  const remaining = 'c-remaining';
  const documents = [trashed, refused, remaining];
  const listing = [...documents];
  const deletes: SentFileDelete[] = [];
  const idOf = (name: string) => documentItem(`${name}.md`).id;
  await openPaneWindow({
    documents: listing,
    answerRequest: (url, init) => {
      const sent = sentFileDelete(url, init);
      if (sent !== undefined) {
        deletes.push(sent);
        if (sent.id === idOf(trashed)) {
          listing.splice(listing.indexOf(trashed), 1);
          return fileDeletedAnswer(documentItem(`${trashed}.md`), 'doc:a:1');
        }
        if (sent.id !== idOf(refused)) throw new Error(`Unexpected delete of ${sent.id}`);
        if (failure === 'disconnect') throw new TypeError('Failed to fetch');
        const envelope = publicApiErrorEnvelope(
          'SERVICE_UNAVAILABLE',
          TRASH_REFUSAL,
          { defined: true },
          { reason: 'storage_error', committed: false },
        );
        return new Response(envelope.body, envelope);
      }
      return undefined;
    },
  });
  const row = (name: string) => page.getByRole('treeitem', { name: `${name}.md`, exact: true });
  const tab = (name: string) => page.getByRole('button', { name: `${name}.md`, exact: true });
  for (const name of documents) {
    await row(name).dblClick();
    await expect.element(tab(name)).toBeVisible();
  }
  await row(trashed).click();
  await userEvent.click(row(refused), { modifiers: ['ControlOrMeta'] });
  await userEvent.click(row(remaining), { modifiers: ['ControlOrMeta'] });
  for (const name of documents) {
    await expect.element(row(name)).toHaveAttribute('aria-selected', 'true');
  }
  await row(trashed).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move 3 items to the Trash', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();

  await expect
    .element(
      page.getByText(
        failure === 'response'
          ? TRASH_REFUSAL
          : 'Could not confirm the change. Check Files before trying again.',
        { exact: true },
      ),
    )
    .toBeVisible();
  if (failure === 'response')
    await expect
      .element(
        page.getByText(`Not moved to the Trash: ${refused}.md, ${remaining}.md.`, { exact: true }),
      )
      .toBeVisible();
  await expect.element(page.getByText(`Moved ${trashed}.md to the Trash`)).toBeVisible();
  expect(deletes).toEqual([
    { kind: 'document', id: idOf(trashed), permanent: false },
    ...Array(failure === 'disconnect' ? 4 : 1).fill({
      kind: 'document',
      id: idOf(refused),
      permanent: false,
    }),
  ]);
  expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: /Delete Permanently/i }).elements()).toHaveLength(0);
  await expect
    .poll(() => tab(trashed).elements().length, { message: 'the trashed page closes its tab' })
    .toBe(0);
  await expect
    .poll(() => row(trashed).elements().length, {
      message: 'the trashed page leaves the file tree',
    })
    .toBe(0);
  for (const name of [refused, remaining]) {
    await expect.element(row(name)).toBeVisible();
    await expect.element(tab(name)).toBeVisible();
  }
}
