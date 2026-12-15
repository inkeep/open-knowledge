import { leafKey } from '@inkeep/openknowledge-core';
import type * as Y from 'yjs';
import type { DocumentKindFacts } from './cc1-broadcast.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { mdManager, schema } from './md-manager.ts';
import { redactedErrorSummary } from './redacted-error-summary.ts';
import { getLogger } from './runtime-logger.ts';
import { fragmentMatchesSource, isObserverBridgedDoc } from './server-observer-extension.ts';
import { isPairedWriteOrigin, OBSERVER_SYNC_ORIGIN } from './server-observers.ts';

type EmbedResolve = (basename: string, sourcePath: string) => string | null;
type EmbedSize = (basename: string, sourcePath: string) => number | null;

interface EmbedResolvers {
  readonly resolveEmbed: EmbedResolve;
  readonly resolveSize?: EmbedSize;
}

type EmbedRerenderContext =
  | { readonly reason: 'startup' }
  | { readonly reason: 'asset-event'; readonly assetBasenames: readonly string[] };

type EmbedRerenderOutcome = 'applied' | 'waiting' | 'not-bridged' | 'failed' | 'closed';

interface EmbedRerenderGate {
  readonly rerender: (
    docName: string,
    doc: Y.Doc,
    context: EmbedRerenderContext,
  ) => EmbedRerenderOutcome;
  readonly waitingDocuments: () => readonly string[];
  readonly close: () => void;
}

const isSettlement = (transaction: Y.Transaction): boolean =>
  transaction.origin === OBSERVER_SYNC_ORIGIN || isPairedWriteOrigin(transaction.origin);

const tagOf = (context: EmbedRerenderContext): string =>
  context.reason === 'asset-event' ? '[asset-event]' : '[basename-index]';

const fieldsOf = (docName: string, context: EmbedRerenderContext) =>
  context.reason === 'asset-event'
    ? { docName, reason: context.reason, assetBasenames: context.assetBasenames }
    : { docName, reason: context.reason };

function createEmbedRerenderGate(
  docExtensions: DocumentKindFacts,
  resolvers: EmbedResolvers,
): EmbedRerenderGate {
  const log = getLogger('server');
  const waiting = new Map<
    Y.Doc,
    { readonly name: string; context: EmbedRerenderContext; readonly stop: () => void }
  >();
  let closed = false;

  const pendingEdit = (doc: Y.Doc, name: string): boolean =>
    !fragmentMatchesSource(doc, name, { mdManager, schema, ...resolvers });

  const apply = (doc: Y.Doc, name: string, context: EmbedRerenderContext): boolean => {
    try {
      const source = doc.getText('source').toString();
      doc.transact(() => {
        applyDiskContentToDoc(doc, source, resolvers.resolveEmbed, name, resolvers.resolveSize);
      }, FILE_WATCHER_ORIGIN);
      return true;
    } catch (err) {
      log.error(
        { originalError: redactedErrorSummary(err), ...fieldsOf(name, context) },
        `${tagOf(context)} failed to re-render embeds in ${name}`,
      );
      return false;
    }
  };

  const checkFailed = (name: string, context: EmbedRerenderContext, err: unknown): void => {
    log.error(
      { originalError: redactedErrorSummary(err), ...fieldsOf(name, context) },
      `${tagOf(context)} could not compare ${name} with its source; its embeds were not re-rendered`,
    );
  };

  const wait = (name: string, doc: Y.Doc, context: EmbedRerenderContext): void => {
    let checkQueued = false;
    const stop = (): void => {
      doc.off('afterTransaction', onTransaction);
      doc.off('destroy', stop);
      waiting.delete(doc);
    };
    const check = (): void => {
      checkQueued = false;
      const entry = waiting.get(doc);
      if (closed || entry?.stop !== stop) return;
      let pending: boolean;
      try {
        pending = pendingEdit(doc, name);
      } catch (err) {
        stop();
        checkFailed(name, entry.context, err);
        return;
      }
      if (pending) return;
      stop();
      log.debug(
        fieldsOf(name, entry.context),
        `${tagOf(entry.context)} unsettled edit converged; re-rendering embeds`,
      );
      apply(doc, name, entry.context);
    };
    const onTransaction = (transaction: Y.Transaction): void => {
      if (checkQueued || !isSettlement(transaction)) return;
      checkQueued = true;
      setImmediate(check);
    };
    doc.on('afterTransaction', onTransaction);
    doc.on('destroy', stop);
    waiting.set(doc, { name, context, stop });
    log.info(
      fieldsOf(name, context),
      `${tagOf(context)} embed re-render waiting: the document holds an edit that has not reached its source`,
    );
  };

  return {
    rerender: (name, doc, context) => {
      if (closed) return 'closed';
      if (!isObserverBridgedDoc(docExtensions, name)) return 'not-bridged';
      const entry = waiting.get(doc);
      if (entry) {
        entry.context = context;
        return 'waiting';
      }
      let pending: boolean;
      try {
        pending = pendingEdit(doc, name);
      } catch (err) {
        checkFailed(name, context, err);
        return 'failed';
      }
      if (pending) {
        wait(name, doc, context);
        return 'waiting';
      }
      return apply(doc, name, context) ? 'applied' : 'failed';
    },
    waitingDocuments: () => [...waiting.values()].map((entry) => entry.name),
    close: () => {
      if (closed) return;
      closed = true;
      for (const entry of waiting.values()) entry.stop();
    },
  };
}

export interface ResidentEmbedRefreshSource extends EmbedResolvers {
  readonly onChange: (listener: () => void) => () => void;
  readonly assetPaths: () => ReadonlySet<string>;
  readonly residentDocuments: () => Iterable<readonly [string, Y.Doc]>;
}

function changedBasenames(
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const changed = new Map<string, string>();
  const add = (path: string): void => {
    const basename = path.slice(path.lastIndexOf('/') + 1);
    changed.set(leafKey('file', basename), basename);
  };
  for (const path of next) if (!previous.has(path)) add(path);
  for (const path of previous) if (!next.has(path)) add(path);
  return changed;
}

export interface ResidentEmbedRefresh {
  readonly waitingDocuments: () => readonly string[];
  readonly close: () => void;
}

export function createResidentEmbedRefresh(
  docExtensions: DocumentKindFacts,
  source: ResidentEmbedRefreshSource,
): ResidentEmbedRefresh {
  const gate = createEmbedRerenderGate(docExtensions, source);
  let known = source.assetPaths();
  let scheduled = false;
  let closed = false;

  const refresh = (): void => {
    scheduled = false;
    if (closed) return;
    const next = source.assetPaths();
    if (next === known) return;
    const changed = changedBasenames(known, next);
    known = next;
    if (changed.size === 0) return;
    for (const [name, doc] of source.residentDocuments()) {
      if (!isObserverBridgedDoc(docExtensions, name)) continue;
      const text = doc.getText('source').toString();
      if (!text.includes('![[')) continue;
      const folded = leafKey('file', text);
      const assetBasenames = [...changed]
        .filter(([key]) => folded.includes(key))
        .map(([, basename]) => basename);
      if (assetBasenames.length === 0) continue;
      gate.rerender(name, doc, { reason: 'asset-event', assetBasenames });
    }
  };

  const unsubscribe = source.onChange(() => {
    if (scheduled || closed) return;
    scheduled = true;
    setImmediate(refresh);
  });
  return {
    waitingDocuments: gate.waitingDocuments,
    close: () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      gate.close();
    },
  };
}
