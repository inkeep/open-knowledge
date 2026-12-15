import type { Node as TiptapNode } from '@tiptap/core';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import { tableEditingKey } from '@tiptap/pm/tables';
import { ySyncPluginKey } from '@tiptap/y-tiptap';

function roundStartedBySync(transactions: readonly Transaction[]): boolean {
  const first = transactions[0];
  if (first === undefined) return false;
  const root: Transaction = first.getMeta('appendedTransaction') ?? first;
  return root.getMeta(ySyncPluginKey)?.isChangeOrigin === true;
}

function squaringOnlyLocalEdits(plugin: Plugin): Plugin {
  const appendTransaction = plugin.spec.appendTransaction;
  if (plugin.spec.key !== tableEditingKey || appendTransaction === undefined) return plugin;
  return new Plugin({
    ...plugin.spec,
    appendTransaction: (transactions, oldState, newState) =>
      roundStartedBySync(transactions)
        ? null
        : appendTransaction.call(plugin, transactions, oldState, newState),
  });
}

export function keepingSyncedTableShape(table: TiptapNode): TiptapNode {
  return table.extend({
    addProseMirrorPlugins() {
      return (this.parent?.() ?? []).map(squaringOnlyLocalEdits);
    },
  });
}
