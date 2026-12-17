import type { Extension } from '@hocuspocus/server';
import {
  carriedLeadingEmpties,
  composeWithDerivedBody,
  isParseEquivalentBridge,
  type MarkdownManager,
  normalizeBridge,
  parsedBodyOf,
  splitDocumentHeadBom,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { createRegistry } from '@inkeep/openknowledge-core/registry';
import { Fragment, type Node, type Schema } from '@tiptap/pm/model';
import {
  initProseMirrorDoc,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { isSystemDoc, isTextOnlyDoc } from './cc1-broadcast.ts';
import { createDocCanonicalizer } from './doc-canonicalizer.ts';
import { identifiedLineageOfLoadedDoc } from './doc-lineage-guard.ts';
import { seedEmptyFragment } from './empty-fragment-seed.ts';
import type { LossCaptureSink } from './loss-capture-model.ts';
import { incrementServerObserverError } from './metrics.ts';
import { type ParseEquivalenceMemo, watchEmbedLookups } from './parse-equivalence-memo.ts';
import { getLogger } from './runtime-logger.ts';
import {
  type AttachedFragment,
  leadingBreakRun,
  OBSERVER_SYNC_ORIGIN,
  setupServerObservers,
} from './server-observers.ts';

const log = getLogger('server-observers');

export interface ServerObserverExtensionOptions {
  maxMergedSourceBytes?: number;
  mdManager: MarkdownManager;
  schema: Schema;
  resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  deferGuardEnabled?: boolean;
  lossDetectorEnabled?: boolean;
  fixedPointBackstopEnabled?: boolean;
  preDrainEnabled?: boolean;
  onDeriveTimingDefer?: (documentName: string) => void;
  lossRing?: LossCaptureSink;
  admitAttachRetry?: (
    documentName: string,
    document: Y.Doc,
  ) => Promise<{ finish(): Promise<unknown> } | undefined>;
  attachExhausted?: (documentName: string, document: Y.Doc) => void;
  parseEquivalenceMemo?: ParseEquivalenceMemo;
}

export type BridgeAttachment = 'attached' | 'attach-failed' | 'not-applicable';

export type BridgeAttachCheck =
  | 'bytes-match'
  | 'parse-equivalent'
  | 'rebuilt'
  | 'rebuilt-no-change';

const bridgeAttachments = new WeakMap<Y.Doc, BridgeAttachment>();

const bridgeAttachChecks = new WeakMap<Y.Doc, BridgeAttachCheck>();

const bridgeReattachers = new WeakMap<Y.Doc, () => boolean>();

export type BridgeParseEquivalence = 'recalled' | 'computed';

const bridgeParseEquivalences = new WeakMap<Y.Doc, BridgeParseEquivalence>();

export function readBridgeParseEquivalence(document: Y.Doc): BridgeParseEquivalence | undefined {
  return bridgeParseEquivalences.get(document);
}

function recordingParseEquivalence(memo: ParseEquivalenceMemo, doc: Y.Doc): ParseEquivalenceMemo {
  return {
    recall(documentPath, source, rendered) {
      const recalled = memo.recall(documentPath, source, rendered);
      bridgeParseEquivalences.set(
        doc,
        recalled !== undefined && bridgeParseEquivalences.get(doc) !== 'computed'
          ? 'recalled'
          : 'computed',
      );
      return recalled;
    },
    remember: (documentPath, source, rendered, verdict) =>
      memo.remember(documentPath, source, rendered, verdict),
  };
}

export function readBridgeAttachment(document: Y.Doc): BridgeAttachment | undefined {
  return bridgeAttachments.get(document);
}

export function readBridgeAttachCheck(document: Y.Doc): BridgeAttachCheck | undefined {
  return bridgeAttachChecks.get(document);
}

export function reattachBridgeObservers(document: Y.Doc): boolean {
  if (bridgeAttachments.get(document) !== 'attach-failed') return true;
  return bridgeReattachers.get(document)?.() ?? false;
}

export function bridgeConverges(
  document: Y.Doc,
  documentName: string,
  opts: Pick<
    ServerObserverExtensionOptions,
    'mdManager' | 'schema' | 'resolveEmbed' | 'resolveSize'
  >,
): boolean {
  return fragmentMatchesSource(document, documentName, opts);
}

export function isObserverBridgedDoc(documentName: string): boolean {
  return !(isSystemDoc(documentName) || isTextOnlyDoc(documentName));
}

export interface FragmentSourceCheck {
  readonly mdManager: MarkdownManager;
  readonly schema: Schema;
  readonly resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  readonly resolveSize?: (basename: string, sourcePath: string) => number | null;
}

export function fragmentMatchesSource(
  doc: Y.Doc,
  documentName: string,
  check: FragmentSourceCheck,
): boolean {
  return compareFragmentToSource(doc, documentName, check).matches;
}

type FragmentSourceComparison =
  | {
      readonly matches: true;
      readonly check: 'bytes-match' | 'parse-equivalent';
      readonly attached: AttachedFragment;
      readonly embedsConsulted?: true;
    }
  | {
      readonly matches: false;
      readonly rebuildChangesNothing: boolean;
      readonly source: string;
      readonly rendered: string;
      readonly attached: AttachedFragment;
      readonly embedsConsulted?: true;
      readonly canonicalizeThrew?: true;
    };

function isEmptyParagraph(node: Node): boolean {
  return node.type.name === 'paragraph' && node.childCount === 0;
}

function leadingEmptyParagraphs(fragment: Node): number {
  let count = 0;
  while (count < fragment.childCount) {
    if (!isEmptyParagraph(fragment.child(count))) break;
    count++;
  }
  return count;
}

function missingStoredHead(
  fragment: Node,
  source: string,
  documentName: string,
  { mdManager, resolveEmbed, resolveSize }: FragmentSourceCheck,
): boolean {
  const run = leadingBreakRun(source);
  if (!run?.includes('\r')) return false;
  const count = carriedLeadingEmpties(run);
  if (count === 0 || leadingEmptyParagraphs(fragment) >= count) return false;
  const body = parsedBodyOf(source);
  if (run.length === splitDocumentHeadBom(body).source.length) return false;
  const parsed = mdManager.parseWithFallback(
    body,
    resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
  );
  return (
    parsed.content?.findIndex((node) => node.type !== 'paragraph' || !!node.content?.length) ===
    count
  );
}

const componentRegistry = createRegistry();

function isStructuralUnknownComponent(node: Node): boolean {
  if (node.type.name !== 'jsxComponent') return false;
  const name = node.attrs.componentName;
  return (
    node.attrs.kind === 'expression' ||
    typeof name !== 'string' ||
    componentRegistry.getOrWildcard(name).name === '*'
  );
}

function holdsStructuralUnknownComponent(fragment: Node, { mdManager }: FragmentSourceCheck) {
  if (!mdManager.parsesUnknownComponentsAsSource) return false;
  let found = false;
  fragment.descendants((node) => {
    found ||= isStructuralUnknownComponent(node);
    return !found;
  });
  return found;
}

function sourceBlockAt(stored: Node, parsed: Node): Node {
  if (!isStructuralUnknownComponent(stored)) {
    return stored.type === parsed.type ? withParsedSourceBlocks(stored, parsed) : stored;
  }
  const { sourceRaw, sourceDirty } = stored.attrs;
  const current =
    !sourceDirty && parsed.type.name === 'rawMdxFallback' && parsed.textContent === sourceRaw;
  return current ? parsed : stored;
}

function filledChildrenOf(node: Node): Node[] {
  const filled: Node[] = [];
  node.forEach((child) => {
    if (!isEmptyParagraph(child)) filled.push(child);
  });
  return filled;
}

function withParsedSourceBlocks(stored: Node, parsed: Node): Node {
  const parsedBlocks = filledChildrenOf(parsed);
  if (filledChildrenOf(stored).length !== parsedBlocks.length) return stored;
  let filledIndex = 0;
  let changed = false;
  const children: Node[] = [];
  stored.forEach((child) => {
    const next = isEmptyParagraph(child)
      ? child
      : sourceBlockAt(child, parsedBlocks[filledIndex++]);
    if (next !== child) changed = true;
    children.push(next);
  });
  return changed ? stored.copy(Fragment.from(children)) : stored;
}

function upgradeStoredUnknownComponents(
  doc: Y.Doc,
  documentName: string,
  check: FragmentSourceCheck,
): Node {
  const { mdManager, schema, resolveEmbed, resolveSize } = check;
  const xmlFragment = doc.getXmlFragment('default');
  const { doc: stored, meta } = initProseMirrorDoc(xmlFragment, schema);
  if (!holdsStructuralUnknownComponent(stored, check)) return stored;
  const parsed = schema.nodeFromJSON(
    mdManager.parseWithFallback(
      parsedBodyOf(doc.getText('source').toString()),
      resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
    ),
  );
  const upgraded = withParsedSourceBlocks(stored, parsed);
  if (upgraded === stored) return stored;
  doc.transact(() => {
    updateYFragment(doc, xmlFragment, upgraded, meta);
  }, OBSERVER_SYNC_ORIGIN);
  return yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
}

function compareFragmentToSource(
  doc: Y.Doc,
  documentName: string,
  check: FragmentSourceCheck,
  attach?: { memo: ParseEquivalenceMemo | undefined; fragment: Node },
): FragmentSourceComparison {
  const source = doc.getText('source').toString();
  const { frontmatter } = stripFrontmatter(source);
  const fragment =
    attach?.fragment ??
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), check.schema);
  const fragmentBody = check.mdManager.serialize(fragment.toJSON());
  const rendered = composeWithDerivedBody(frontmatter, fragmentBody).md;
  if (
    attach &&
    (missingStoredHead(fragment, source, documentName, check) ||
      holdsStructuralUnknownComponent(fragment, check))
  )
    return {
      matches: false,
      rebuildChangesNothing: false,
      source,
      rendered,
      attached: { fragmentBody },
    };
  if (normalizeBridge(source) === normalizeBridge(rendered))
    return { matches: true, check: 'bytes-match', attached: { fragmentBody } };
  const memo = attach?.memo;
  const remembered = memo?.recall(documentName, source, rendered);
  if (remembered === 'parse-equivalent')
    return { matches: true, check: 'parse-equivalent', attached: { fragmentBody } };
  if (remembered !== undefined)
    return {
      matches: false,
      rebuildChangesNothing: remembered === 'rebuilt-no-change',
      source,
      rendered,
      attached: { fragmentBody },
    };
  const embeds = watchEmbedLookups(check);
  const canonicalize = createDocCanonicalizer(check.mdManager, {
    ...embeds.resolvers,
    documentPath: documentName,
  });
  let canonicalSource: AttachedFragment['canonicalSource'];
  let canonicalizeAttempted = false;
  const matches = isParseEquivalentBridge(
    source,
    rendered,
    (body) => {
      canonicalizeAttempted = true;
      const canonical = canonicalize(body);
      canonicalSource = { body, canonical };
      return canonical;
    },
    (body) => check.mdManager.readRespelledMarkup(body),
  );
  const attached: AttachedFragment =
    canonicalSource === undefined ? { fragmentBody } : { fragmentBody, canonicalSource };
  const embedsConsulted = embeds.consulted() ? { embedsConsulted: true as const } : {};
  if (!matches)
    return {
      matches: false,
      rebuildChangesNothing: false,
      source,
      rendered,
      attached,
      ...embedsConsulted,
      ...(canonicalizeAttempted && canonicalSource === undefined
        ? { canonicalizeThrew: true as const }
        : {}),
    };
  if (!embeds.consulted()) memo?.remember(documentName, source, rendered, 'parse-equivalent');
  return { matches: true, check: 'parse-equivalent', attached, ...embedsConsulted };
}

function rebuildFragmentFromSource(
  doc: Y.Doc,
  documentName: string,
  opts: Pick<ServerObserverExtensionOptions, 'resolveEmbed' | 'resolveSize'>,
): { readonly changed: boolean; readonly embedsConsulted: boolean } {
  const embeds = watchEmbedLookups(opts);
  const { resolveEmbed, resolveSize } = embeds.resolvers;
  let changed = false;
  const noteChange = () => {
    changed = true;
  };
  doc.on('update', noteChange);
  try {
    doc.transact(() => {
      deriveFragmentFromYtext(
        doc,
        resolveEmbed ? { resolveEmbed, resolveSize, sourcePath: documentName } : undefined,
      );
    }, OBSERVER_SYNC_ORIGIN);
  } finally {
    doc.off('update', noteChange);
  }
  return { changed, embedsConsulted: embeds.consulted() };
}

export function createServerObserverExtension(opts: ServerObserverExtensionOptions): Extension {
  const cleanups = new Map<string, () => void>();
  const pendingRetries = new Map<string, ReturnType<typeof setTimeout>>();

  return {
    async afterLoadDocument({ documentName, document, instance }) {
      const doc = document as unknown as Y.Doc;
      if (!isObserverBridgedDoc(documentName)) {
        bridgeAttachments.set(doc, 'not-applicable');
        return;
      }
      if (cleanups.has(documentName)) return;

      const xmlFragment = doc.getXmlFragment('default');
      const ytext = doc.getText('source');
      const { onDeriveTimingDefer } = opts;

      const attach = (): boolean => {
        try {
          const lineage = identifiedLineageOfLoadedDoc(doc);
          if (lineage) seedEmptyFragment(doc, lineage, opts.mdManager, opts.schema);
          bridgeParseEquivalences.delete(doc);
          const memo =
            opts.parseEquivalenceMemo && recordingParseEquivalence(opts.parseEquivalenceMemo, doc);
          const fragment = upgradeStoredUnknownComponents(doc, documentName, opts);
          const attachCheck = compareFragmentToSource(doc, documentName, opts, { memo, fragment });
          let fragmentUnchanged = true;
          if (attachCheck.matches) {
            bridgeAttachChecks.set(doc, attachCheck.check);
          } else if (attachCheck.rebuildChangesNothing) {
            bridgeAttachChecks.set(doc, 'rebuilt-no-change');
          } else {
            const rebuild = rebuildFragmentFromSource(doc, documentName, opts);
            if (memo !== undefined) bridgeParseEquivalences.set(doc, 'computed');
            fragmentUnchanged = !rebuild.changed;
            bridgeAttachChecks.set(doc, rebuild.changed ? 'rebuilt' : 'rebuilt-no-change');
            if (
              fragmentUnchanged &&
              !attachCheck.embedsConsulted &&
              !attachCheck.canonicalizeThrew &&
              !rebuild.embedsConsulted
            )
              memo?.remember(
                documentName,
                attachCheck.source,
                attachCheck.rendered,
                'rebuilt-no-change',
              );
          }

          const unsubscribe = setupServerObservers({
            doc,
            xmlFragment,
            ytext,
            mdManager: opts.mdManager,
            schema: opts.schema,
            documentPath: documentName,
            resolveEmbed: opts.resolveEmbed,
            resolveSize: opts.resolveSize,
            maxMergedSourceBytes: opts.maxMergedSourceBytes,
            deferGuardEnabled: opts.deferGuardEnabled,
            lossDetectorEnabled: opts.lossDetectorEnabled,
            fixedPointBackstopEnabled: opts.fixedPointBackstopEnabled,
            preDrainEnabled: opts.preDrainEnabled,
            ...(onDeriveTimingDefer === undefined
              ? {}
              : { onDeriveTimingDefer: () => onDeriveTimingDefer(documentName) }),
            lossRing: opts.lossRing,
            ...(fragmentUnchanged ? { attachedFragment: attachCheck.attached } : {}),
            ...(memo === undefined || attachCheck.embedsConsulted
              ? {}
              : { parseEquivalenceMemo: memo }),
          });
          cleanups.set(documentName, unsubscribe);
          bridgeAttachments.set(doc, 'attached');
          return true;
        } catch (err) {
          bridgeAttachments.set(doc, 'attach-failed');
          log.error(
            { documentPath: documentName, err },
            `[ServerObserverExtension] Failed to attach observers for '${documentName}'`,
          );
          incrementServerObserverError('a');
          incrementServerObserverError('b');
          return false;
        }
      };

      const resident = (): boolean => instance.documents.get(documentName) === document;
      bridgeReattachers.set(doc, () => resident() && (cleanups.has(documentName) || attach()));

      const retry = async (): Promise<void> => {
        const owner = await opts.admitAttachRetry?.(documentName, doc);
        try {
          if (!resident() || cleanups.has(documentName)) return;
          log.warn(
            { documentPath: documentName },
            `[ServerObserverExtension] Retrying observer attachment for '${documentName}'`,
          );
          if (attach()) return;
          log.error(
            { documentPath: documentName },
            `[ServerObserverExtension] Observers for '${documentName}' still failed to attach; the document refuses changes until recovery attaches them`,
          );
          opts.attachExhausted?.(documentName, doc);
        } finally {
          await owner?.finish();
        }
      };

      if (!attach()) {
        const retryId = setTimeout(() => {
          pendingRetries.delete(documentName);
          if (cleanups.has(documentName)) return;
          retry().catch((err: unknown) => {
            log.error(
              { documentPath: documentName, err },
              `[ServerObserverExtension] Observer attachment retry was not admitted for '${documentName}'; the document refuses changes until recovery attaches them`,
            );
            if (resident() && !cleanups.has(documentName))
              opts.attachExhausted?.(documentName, doc);
          });
        }, 5000);
        pendingRetries.set(documentName, retryId);
      }
    },

    async afterUnloadDocument({ documentName }) {
      const pending = pendingRetries.get(documentName);
      if (pending) {
        clearTimeout(pending);
        pendingRetries.delete(documentName);
      }

      const cleanup = cleanups.get(documentName);
      if (!cleanup) return;
      cleanup();
      cleanups.delete(documentName);
    },

    async onDestroy() {
      for (const id of pendingRetries.values()) clearTimeout(id);
      pendingRetries.clear();

      for (const [documentPath, cleanup] of cleanups.entries()) {
        try {
          cleanup();
        } catch (err) {
          log.error(
            { documentPath, err },
            `[ServerObserverExtension] Cleanup failed for '${documentPath}'`,
          );
        }
      }
      cleanups.clear();
    },
  };
}
