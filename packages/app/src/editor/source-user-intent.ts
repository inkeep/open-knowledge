import { Transaction } from '@codemirror/state';
import type { ViewUpdate } from '@codemirror/view';

import { hasRawMarkdownEdit } from '@/components/text-source-collab';

export function isUserIntentCmUpdate(update: ViewUpdate): boolean {
  return update.transactions.some(
    (transaction) =>
      transaction.annotation(Transaction.userEvent) !== undefined &&
      (update.docChanged || hasRawMarkdownEdit(transaction)),
  );
}
