import { composeWithSourceHead, normalizeBridge } from '@inkeep/openknowledge-core/bridge';
import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import * as Y from 'yjs';
import type { DocumentEditorKind } from '../components/document-editor-kind';
import { computeUnsyncedUpdate } from './client-persistence';
import { markdownOfFragment } from './fragment-markdown';
import {
  type HeldPageResume,
  isServerSnapshot,
  type RecoveredEdit,
  type RecoveredEditReason,
  type RecoveryScope,
  readStoredDocument,
  saveRecoveredEdit,
} from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import {
  consumeReplayOutboxEntry,
  readReplayOutboxEntry,
  writeReplayOutboxEntry,
} from './replay-outbox';
import { carriesOtherLineageEpoch } from './server-sync-update';

function firstEndingAfter<T>(
  items: readonly T[],
  clock: number,
  start: (item: T) => number,
  length: (item: T) => number,
): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const item = items[middle];
    if (item !== undefined && start(item) + length(item) <= clock) low = middle + 1;
    else high = middle;
  }
  return low;
}

function rangesNotCovered(
  from: number,
  to: number,
  covered: readonly { readonly clock: number; readonly len: number }[],
): [number, number][] {
  const gaps: [number, number][] = [];
  let cursor = from;
  for (
    let index = firstEndingAfter(
      covered,
      from,
      (range) => range.clock,
      (range) => range.len,
    );
    cursor < to;
    index++
  ) {
    const range = covered[index];
    if (range === undefined || range.clock >= to) {
      gaps.push([cursor, to]);
      break;
    }
    if (range.clock > cursor) gaps.push([cursor, range.clock]);
    cursor = Math.max(cursor, range.clock + range.len);
  }
  return gaps;
}

export function liveDeletedShownText(saved: Y.Text | Y.XmlFragment, live: Y.Doc): boolean {
  const liveDeleted = Y.createDeleteSetFromStructStore(live.store);
  const deletedLive = (item: Y.Item): boolean => {
    const ranges = liveDeleted.clients.get(item.id.client);
    if (ranges === undefined) return false;
    const range =
      ranges[
        firstEndingAfter(
          ranges,
          item.id.clock,
          (deleted) => deleted.clock,
          (deleted) => deleted.len,
        )
      ];
    return range !== undefined && range.clock < item.id.clock + item.length;
  };
  const shownDeletedLive = (start: Y.Item | null): boolean => {
    for (let item = start; item !== null; item = item.right) {
      if (item.deleted) continue;
      if (deletedLive(item)) return true;
      if (item.content instanceof Y.ContentType && shownDeletedLive(item.content.type._start))
        return true;
    }
    return false;
  };
  return shownDeletedLive(saved._start);
}

export function selectionFromDelta(
  doc: Y.Doc,
  delta: Uint8Array | null | undefined,
  live?: Y.Doc,
): RecoveryCopySelection {
  if (delta === null || delta === undefined) return { baseline: null, unsentDeletions: new Set() };
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(delta);
  } catch {
    return { baseline: null, unsentDeletions: new Set() };
  }
  const baseline = Y.decodeStateVector(Y.encodeStateVector(doc));
  for (const struct of decoded.structs) {
    const current = baseline.get(struct.id.client);
    if (current === undefined || struct.id.clock < current)
      baseline.set(struct.id.client, struct.id.clock);
  }
  const unsentDeletions = new Set<string>();
  if (live !== undefined) {
    const names = new Map<object, string>();
    for (const [name, type] of doc.share) names.set(type, name);
    const liveDeleted = Y.createDeleteSetFromStructStore(live.store);
    for (const [client, deleted] of decoded.ds.clients) {
      const structs = doc.store.clients.get(client) ?? [];
      const acknowledged = liveDeleted.clients.get(client) ?? [];
      for (const { clock, len } of deleted) {
        for (const [from, to] of rangesNotCovered(clock, clock + len, acknowledged)) {
          for (
            let index = firstEndingAfter(
              structs,
              from,
              (struct) => struct.id.clock,
              (struct) => struct.length,
            );
            index < structs.length;
            index++
          ) {
            const struct = structs[index];
            if (struct === undefined || struct.id.clock >= to) break;
            if (!(struct instanceof Y.Item)) continue;
            const root = rootOf(struct);
            const name = root === null ? undefined : names.get(root);
            if (name !== undefined) unsentDeletions.add(name);
          }
        }
      }
    }
  }
  return { baseline: Y.encodeStateVector(baseline), unsentDeletions };
}

function rootOf(struct: Y.Item): Y.AbstractType<unknown> | null {
  let type = struct.parent instanceof Y.AbstractType ? struct.parent : null;
  while (type?._item) type = type._item.parent instanceof Y.AbstractType ? type._item.parent : null;
  return type;
}

export class DocumentDeletionReceipts {
  private confirmed = Y.createDeleteSet();
  private readonly pending = new Map<string, ReturnType<typeof Y.createDeleteSet>>();

  get roots(): ReadonlySet<string> {
    return new Set(this.pending.keys());
  }

  record(transaction: Y.Transaction): void {
    if (transaction.deleteSet.clients.size === 0) return;
    const names = new Map<object, string>(
      [...transaction.doc.share].map(([name, type]) => [type, name] as const),
    );
    const changed = new Map<string, ReturnType<typeof Y.createDeleteSet>>();
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      const type = struct instanceof Y.Item ? rootOf(struct) : null;
      const name = type === null ? undefined : names.get(type);
      if (name !== 'source' && name !== 'default') return;
      const deleted = changed.get(name) ?? Y.createDeleteSet();
      const ranges = deleted.clients.get(struct.id.client) ?? [];
      ranges.push({ clock: struct.id.clock, len: struct.length });
      deleted.clients.set(struct.id.client, ranges);
      changed.set(name, deleted);
    });
    for (const [name, deleted] of changed) {
      this.pending.set(
        name,
        Y.mergeDeleteSets([this.pending.get(name) ?? Y.createDeleteSet(), deleted]),
      );
    }
    this.removeConfirmed();
  }

  confirm(deleted: ReturnType<typeof Y.createDeleteSet>): void {
    if (deleted.clients.size === 0) return;
    this.confirmed = Y.mergeDeleteSets([this.confirmed, deleted]);
    this.removeConfirmed();
  }

  private removeConfirmed(): void {
    for (const [name, deleted] of this.pending) {
      const remaining = Y.createDeleteSet();
      for (const [client, ranges] of deleted.clients) {
        const unconfirmed = ranges.flatMap(({ clock, len }) => {
          const gaps: { clock: number; len: number }[] = [];
          const end = clock + len;
          let from = clock;
          for (const receipt of this.confirmed.clients.get(client) ?? []) {
            if (receipt.clock >= end) break;
            if (receipt.clock + receipt.len <= from) continue;
            if (receipt.clock > from) gaps.push({ clock: from, len: receipt.clock - from });
            from = Math.max(from, receipt.clock + receipt.len);
          }
          if (from < end) gaps.push({ clock: from, len: end - from });
          return gaps;
        });
        if (unconfirmed.length > 0) remaining.clients.set(client, unconfirmed);
      }
      if (remaining.clients.size === 0) this.pending.delete(name);
      else this.pending.set(name, remaining);
    }
  }
}

function rootsWithUnsentChanges(doc: Y.Doc, selection?: RecoveryCopySelection): Set<string> | null {
  const baseline = selection?.baseline;
  if (baseline === null || baseline === undefined) return null;
  let synced: Map<number, number>;
  try {
    synced = Y.decodeStateVector(baseline);
  } catch {
    return null;
  }
  const unsentDeletions = selection?.unsentDeletions;
  const deletionsUnknown = unsentDeletions === 'unknown';
  const roots = new Set<object>();
  for (const [client, structs] of doc.store.clients) {
    const from = synced.get(client) ?? 0;
    for (const struct of structs) {
      if (!(struct instanceof Y.Item)) continue;
      const insertedAfterBaseline = struct.id.clock + struct.length > from;
      if (!insertedAfterBaseline && !(deletionsUnknown && struct.deleted)) continue;
      const type = rootOf(struct);
      if (type !== null) roots.add(type);
    }
  }
  const names = new Set(deletionsUnknown ? undefined : unsentDeletions);
  for (const [name, type] of doc.share) if (roots.has(type)) names.add(name);
  return names;
}

export function hasUnsentDocumentContent(
  doc: Y.Doc,
  serverHeldClocks: ReadonlyMap<number, number> | undefined,
  unsentDeletions: ReadonlySet<string>,
): boolean {
  const edited = rootsWithUnsentChanges(doc, {
    baseline:
      serverHeldClocks === undefined ? null : Y.encodeStateVector(new Map(serverHeldClocks)),
    unsentDeletions,
  });
  return edited === null || edited.has('source') || edited.has('default');
}

export interface DocumentMarkdownForm {
  readonly view: 'source' | 'visual';
  readonly markdown: string;
}

function recoverableDocumentForms(
  doc: Y.Doc,
  selection?: RecoveryCopySelection,
): DocumentMarkdownForm[] {
  const source: DocumentMarkdownForm = {
    view: 'source',
    markdown: doc.getText('source').toString(),
  };
  let visual: DocumentMarkdownForm | null = null;
  if (doc.getXmlFragment('default').length > 0) {
    const body = markdownOfFragment(doc.getXmlFragment('default'));
    if (normalizeBridge(body) !== normalizeBridge(stripFrontmatter(source.markdown).body))
      visual = {
        view: 'visual',
        markdown: composeWithSourceHead(source.markdown, body).md,
      };
  }
  const edited = rootsWithUnsentChanges(doc, selection);
  const sourceEdited = edited?.has('source') === true;
  const fragmentEdited = edited?.has('default') === true;
  const forms =
    visual === null
      ? [source]
      : fragmentEdited && !sourceEdited
        ? [visual]
        : sourceEdited && !fragmentEdited
          ? [source]
          : [source, visual];
  return forms.filter((form) => form.markdown.length > 0);
}

export function everyEditedFormHasText(doc: Y.Doc, selection?: RecoveryCopySelection): boolean {
  const edited = rootsWithUnsentChanges(doc, selection);
  const sourceEdited = edited === null || edited.has('source');
  const fragmentEdited = edited?.has('default') === true;
  if (sourceEdited && doc.getText('source').length === 0) return false;
  const fragment = doc.getXmlFragment('default');
  if (fragmentEdited && (fragment.length === 0 || markdownOfFragment(fragment).trim() === ''))
    return false;
  return true;
}

function recoverableDocumentMarkdown(doc: Y.Doc, selection?: RecoveryCopySelection): string[] {
  return recoverableDocumentForms(doc, selection).map((form) => form.markdown);
}

export function documentMarkdownForms(doc: Y.Doc): readonly DocumentMarkdownForm[] {
  return recoverableDocumentForms(doc);
}

export function markdownForms(doc: Y.Doc): ReadonlySet<string> {
  return new Set(recoverableDocumentMarkdown(doc));
}

export async function preserveDocument(
  scope: RecoveryScope,
  documentPath: string,
  branch: string,
  editorKind: DocumentEditorKind | undefined,
  doc: Y.Doc,
  liveText?: string,
  notify = true,
  reason: RecoveredEditReason = 'merge-unavailable',
  selection?: RecoveryCopySelection,
  serverHeld?: ReadonlySet<string>,
  held?: { readonly by: string; readonly resume: HeldPageResume | undefined },
): Promise<RecoveredEdit[]> {
  const edits: RecoveredEdit[] = [];
  const candidates = recoverableDocumentMarkdown(doc, selection);
  const heldState = held === undefined ? undefined : Y.encodeStateAsUpdate(doc);
  for (const markdown of candidates) {
    if (markdown === liveText || serverHeld?.has(markdown) === true) continue;
    const edit = await saveRecoveredEdit(scope, {
      documentPath,
      branch,
      markdown,
      reason,
      editorKind,
      ...(held === undefined ? {} : { heldBy: held.by, heldState }),
      ...(held?.resume === undefined ? {} : { resume: held.resume }),
    });
    edits.push(edit);
    if (notify) showRecoveredEdit(scope, edit);
  }
  return edits;
}

export interface ReplacedLineage {
  readonly unsentState: Uint8Array | null;
  readonly selection: RecoveryCopySelection;
}

export interface RecoveryCopySelection {
  readonly baseline: Uint8Array | null;
  readonly unsentDeletions: ReadonlySet<string> | 'unknown';
}

export function captureReplacedLineage(
  doc: Y.Doc,
  serverSnapshot: Uint8Array,
  durableBaseline: Uint8Array | null,
  selection: RecoveryCopySelection,
): ReplacedLineage | null {
  const epoch = doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  if (typeof epoch !== 'string' || !carriesOtherLineageEpoch(serverSnapshot, epoch)) return null;
  const authored =
    durableBaseline === null ||
    Y.getState(doc.store, doc.clientID) >
      (Y.decodeStateVector(durableBaseline).get(doc.clientID) ?? 0);
  return { unsentState: authored ? Y.encodeStateAsUpdate(doc) : null, selection };
}

export async function preserveReplacedLineage(
  scope: RecoveryScope,
  documentPath: string,
  branch: string,
  editorKind: DocumentEditorKind | undefined,
  liveDoc: Y.Doc,
  replaced: ReplacedLineage,
  reason: RecoveredEditReason,
): Promise<RecoveredEdit[]> {
  if (replaced.unsentState === null) return [];
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, replaced.unsentState);
    const authoredSince = Y.decodeStateVector(Y.encodeStateVector(liveDoc));
    authoredSince.set(liveDoc.clientID, Y.getState(doc.store, liveDoc.clientID));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(liveDoc, Y.encodeStateVector(authoredSince)));
    return await preserveDocument(
      scope,
      documentPath,
      branch,
      editorKind,
      doc,
      undefined,
      true,
      reason,
      replaced.selection,
    );
  } finally {
    doc.destroy();
  }
}

export interface RenameRecoveryInput {
  scope: RecoveryScope;
  branch: string;
  fromDocumentPath: string;
  toDocumentPath: string;
  serverInstanceId: string | null;
  liveDoc: Y.Doc | null;
  hasSynced: boolean;
  unsyncedChanges: number;
  bufferedState: Uint8Array | null;
  onServerHeldStoredSource: (forms: ReadonlySet<string>) => void;
}

export async function captureRestartEdits(
  scope: RecoveryScope,
  documentPath: string,
  branch: string,
  editorKind: DocumentEditorKind | undefined,
  doc: Y.Doc,
  baseline: Uint8Array | null,
  maxBytes: number,
) {
  while (true) {
    const fullState = Y.encodeStateAsUpdate(doc);
    const delta = computeUnsyncedUpdate(doc, baseline);
    let durable = false;
    if (baseline !== null && fullState.length <= maxBytes && delta.length <= maxBytes) {
      try {
        durable = await writeReplayOutboxEntry(
          { ...scope, branch, documentPath },
          { fullState, delta },
        );
      } catch {}
    }
    if (!durable) {
      await preserveDocument(
        scope,
        documentPath,
        branch,
        editorKind,
        doc,
        undefined,
        true,
        undefined,
        {
          baseline,
          unsentDeletions: 'unknown',
        },
      );
      await consumeReplayOutboxEntry({ ...scope, branch, documentPath });
    }
    const current = Y.encodeStateAsUpdate(doc);
    if (
      current.length === fullState.length &&
      current.every((byte, index) => byte === fullState[index])
    )
      return durable ? { fullState, delta, branch, durable } : null;
  }
}

export async function captureRenamedEdits(input: RenameRecoveryInput) {
  const { scope, branch, fromDocumentPath, toDocumentPath, serverInstanceId, liveDoc } = input;
  const stored =
    serverInstanceId === null
      ? null
      : await readStoredDocument({
          ...scope,
          branch,
          serverInstanceId,
          documentPath: fromDocumentPath,
        });
  const storedDoc = stored?.document ?? null;
  const durable = await readReplayOutboxEntry({ ...scope, branch, documentPath: fromDocumentPath });
  const scratch = new Y.Doc();
  let pending =
    input.unsyncedChanges > 0 ||
    (!input.hasSynced &&
      liveDoc !== null &&
      (liveDoc.getText('source').length > 0 || liveDoc.getXmlFragment('default').length > 0));
  try {
    if (liveDoc !== null) Y.applyUpdate(scratch, Y.encodeStateAsUpdate(liveDoc));
    if (storedDoc !== null) {
      const sameEpoch =
        liveDoc === null ||
        storedDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) ===
          liveDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
      if (sameEpoch) {
        if (await isServerSnapshot(storedDoc, stored))
          input.onServerHeldStoredSource(markdownForms(storedDoc));
        pending ||=
          liveDoc === null ||
          storedDoc.getText('source').toString() !== liveDoc.getText('source').toString();
        Y.applyUpdate(scratch, Y.encodeStateAsUpdate(storedDoc));
        pending ||=
          liveDoc !== null &&
          scratch.getXmlFragment('default').toString() !==
            liveDoc.getXmlFragment('default').toString();
      } else
        await preserveDocument(
          scope,
          fromDocumentPath,
          branch,
          undefined,
          storedDoc,
          liveDoc.getText('source').toString(),
          true,
          'document-changed',
        );
    }
    const bufferedState = input.bufferedState ?? durable?.fullState;
    if (bufferedState !== null && bufferedState !== undefined) {
      const buffer = new Y.Doc();
      try {
        Y.applyUpdate(buffer, bufferedState);
        if (
          scratch.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) === undefined ||
          scratch.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) ===
            buffer.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY)
        ) {
          Y.applyUpdate(scratch, bufferedState);
          pending = true;
        } else
          await preserveDocument(
            scope,
            fromDocumentPath,
            branch,
            undefined,
            buffer,
            undefined,
            true,
            'document-changed',
          );
      } finally {
        buffer.destroy();
      }
    }
    if (!pending) return null;
    while (true) {
      const liveState = liveDoc === null ? null : Y.encodeStateAsUpdate(liveDoc);
      if (liveState !== null) Y.applyUpdate(scratch, liveState);
      const fullState = Y.encodeStateAsUpdate(scratch);
      const buffered = {
        delta: fullState,
        fullState,
        branch,
        durable: true,
        requireSameLineage: true,
      };
      if (
        !(await writeReplayOutboxEntry(
          { ...scope, branch, documentPath: toDocumentPath },
          buffered,
        ))
      )
        throw new Error('Cannot durably preserve renamed edits');
      const current = liveDoc === null ? null : Y.encodeStateAsUpdate(liveDoc);
      if (
        liveState === null ||
        current === null ||
        (liveState.length === current.length &&
          liveState.every((byte, index) => byte === current[index]))
      )
        return buffered;
    }
  } finally {
    storedDoc?.destroy();
    scratch.destroy();
  }
}
