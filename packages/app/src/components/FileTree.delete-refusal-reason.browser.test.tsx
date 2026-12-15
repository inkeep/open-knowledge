import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { type SentFileDelete, sentFileDelete } from './file-tree-delete-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const SERVER_SENTENCE =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder notes to the trash.';

test.each([
  {
    reason: 'git_operation',
    type: 'git-operation-in-progress',
    sentence: "Git is working in this brain's folder. Try again once Git finishes.",
  },
  {
    reason: 'in_conflict',
    type: 'doc-in-conflict',
    sentence:
      "A file in this brain has a conflict waiting to be resolved. Try again once it's resolved.",
  },
  {
    reason: 'busy',
    type: 'concurrent-operation',
    sentence: 'This brain is busy with other work. Try again shortly.',
  },
])(
  'a delete refused with reason $reason shows the app’s own sentence and keeps the page',
  async ({ reason, type, sentence }) => {
    const deletes: SentFileDelete[] = [];
    await openPaneWindow({
      documents: ['notes.md'],
      answerRequest: (url, init) => {
        const sent = sentFileDelete(url, init);
        if (sent === undefined) return undefined;
        deletes.push(sent);
        const envelope = publicApiErrorEnvelope(
          'SERVICE_UNAVAILABLE',
          SERVER_SENTENCE,
          { defined: true },
          { reason, type: `urn:openknowledge:error:${type}`, committed: false },
        );
        return new Response(envelope.body, envelope);
      },
    });
    const row = page.getByRole('treeitem', { name: 'notes.md', exact: true });
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Move to Trash', exact: true })
      .click();

    await expect.element(page.getByText(sentence, { exact: true })).toBeVisible();
    expect(page.getByText(SERVER_SENTENCE, { exact: true }).elements()).toHaveLength(0);
    expect(deletes).toEqual([
      { kind: 'document', id: documentItem('notes.md').id, permanent: false },
    ]);
    await expect.element(row).toBeVisible();
  },
);
