import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  AUDIO_EXTENSIONS,
  DEFAULT_DEDUP_UI,
  DEFAULT_EMIT_FORMAT,
  FILE_ATTACHMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  WIKI_EMBED_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import type { PropDefString } from '@inkeep/openknowledge-core/registry/types';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { i18n } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { Editor } from '@tiptap/core';
import type { Mark, Node as ProseMirrorNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { type AnchoredRange, anchorRange, moveAnchoredRange } from '@/comments/anchored-range';
import { renderFilePath } from '@/components/entity-name';
import { WAITING_TO_UPLOAD_MESSAGE } from '@/components/file-status-copy';
import { noteUploadedAssetLinks } from '@/lib/arriving-asset-links';
import { recordAssetLinkInserted } from '@/lib/asset-link-telemetry';
import { waitForCreated, waitForLinkTarget, waitForSettled } from '@/lib/asset-upload-status';
import { holdDaemonLinkLease } from '@/lib/daemon-link-lease';
import { daemonUploadRemovalPending, trackOwnDaemonLink } from '@/lib/daemon-upload-actions';
import { type DaemonWrite, writeThroughDaemon } from '@/lib/daemon-upload-path';
import { fileOpsWaitForSetup, getFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import { isPagePath } from '@/lib/listed-entry';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { storageLimitRefusingAny, uploadActionOf } from '@/lib/storage-limit-capability';
import { toast } from '@/lib/toast';
import {
  type StorageRefusedLimit,
  showWorkspaceStorageRefusal,
} from '@/lib/workspace-storage-refusal';
import { editorTeardownCause } from '../editor-teardown.ts';
import { getEditorDocName, getEditorPageId } from '../extensions/doc-context.ts';
import { getEditorSingleFileMode } from '../extensions/editor-mode-context.ts';
import { caretAfterBlock } from '../selection/place-caret.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import { isYSyncTransaction, ySyncPositions } from '../ysync-positions.ts';
import {
  type CloudUploadResult,
  type CloudUploadTarget,
  cloudUploadQueue,
  type PastedUploadIntake,
} from './cloud-upload-queue.ts';
import { daemonWriteRefusalCopy } from './daemon-upload-failure.ts';
import {
  EDITOR_UPLOAD_START,
  type EditorUploadEffect,
  type EditorUploadEvent,
  transitionEditorUpload,
} from './editor-upload-state.ts';
import { pageLinkedAssetPaths } from './page-linked-asset-paths.ts';
import {
  singleFileUploadMessage,
  uploadsUnavailableMessage,
  uploadsWhileSettingUpMessage,
} from './upload-admission.ts';
import {
  type EditorUploadEntry,
  noteCloudUploadSettled,
  noteDaemonUploadSettled,
  noteUploadAttempt,
  noteUploadFailed,
  type UploadAttempt,
} from './upload-breadcrumbs.ts';
import { uploadCancelledMessage } from './upload-failure.ts';
import { messageCopy, toastUploadFailure, type UploadFailureCopy } from './upload-refusal-copy.ts';

const uploadPluginKey = new PluginKey<UploadPluginState>('imageUpload');

interface OwnedUploadLink {
  readonly label: AnchoredRange;
  readonly wrapper: AnchoredRange | null;
  readonly insertedText: string;
}

interface PendingUpload {
  readonly pos: number;
  readonly widget: HTMLElement;
}

interface UploadPluginState {
  decorations: DecorationSet;
  uploads: Map<string, PendingUpload>;
  links: Map<string, OwnedUploadLink>;
}

const SKELETON_CLASS = 'image-upload-skeleton w-full h-40 rounded-md bg-foreground/10 my-2';

function showSkeletonLoading(el: HTMLElement, name: string | undefined): void {
  el.className = `${SKELETON_CLASS} animate-pulse motion-reduce:animate-none`;
  el.setAttribute('data-upload-widget', 'loading');
  const fileName = name ? escapeNameForDisplay(name) : undefined;
  el.setAttribute('aria-label', fileName ? t`Uploading ${fileName}` : t`Uploading file`);
  el.textContent = '';
}

function showSkeletonWaiting(el: HTMLElement): void {
  el.className = `${SKELETON_CLASS} flex items-center justify-center text-sm text-foreground/70`;
  el.setAttribute('data-upload-widget', 'waiting');
  updateSkeletonWaitingLabel(el);
}

function updateSkeletonWaitingLabel(el: HTMLElement): void {
  const label = i18n._(WAITING_TO_UPLOAD_MESSAGE);
  if (el.textContent === label) return;
  el.setAttribute('aria-label', label);
  el.textContent = label;
}

function createSkeletonWidget(file?: File): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  showSkeletonLoading(el, file?.name);
  return el;
}

type UploadMeta =
  | { type: 'add'; id: string; pos: number; widget: HTMLElement }
  | { type: 'remove'; id: string }
  | { type: 'link'; id: string; owned: OwnedUploadLink }
  | { type: 'unlink'; id: string };

function unanchored(from: number, to: number): AnchoredRange {
  return { from, to, relative: null };
}

function rangeAfter(
  range: AnchoredRange,
  tr: Transaction,
  oldState: EditorState,
): AnchoredRange | null {
  const anchorable =
    range.relative === null &&
    !isYSyncTransaction(tr) &&
    tr.getMeta('appendedTransaction') === undefined;
  return moveAnchoredRange(
    anchorable ? anchorRange(oldState, range.from, range.to) : range,
    tr,
    oldState,
  );
}

function droppedCopyOf(
  label: AnchoredRange,
  tr: Transaction,
  oldState: EditorState,
): AnchoredRange | null {
  if (tr.getMeta('uiEvent') !== 'drop') return null;
  const offset = offsetInDeletedRange(label, tr);
  if (offset === null) return null;
  const content = oldState.doc.slice(label.from, label.to).content;
  const size = label.to - label.from;
  let best: number | null = null;
  for (const inserted of insertedRanges(tr)) {
    const expected = inserted.from + offset;
    for (let at = inserted.from; at + size <= inserted.to; at++) {
      const closer = best === null || Math.abs(at - expected) < Math.abs(best - expected);
      if (closer && tr.doc.slice(at, at + size).content.eq(content)) best = at;
    }
  }
  return best === null ? null : unanchored(best, best + size);
}

function offsetInDeletedRange(label: AnchoredRange, tr: Transaction): number | null {
  let offset: number | null = null;
  tr.mapping.maps.forEach((stepMap, index) => {
    if (offset !== null) return;
    const before = tr.mapping.slice(0, index);
    const from = before.map(label.from, 1);
    const to = before.map(label.to, -1);
    stepMap.forEach((oldStart, oldEnd) => {
      if (offset === null && oldStart <= from && to <= oldEnd) offset = from - oldStart;
    });
  });
  return offset;
}

function ownedLinkAfter(
  owned: OwnedUploadLink,
  tr: Transaction,
  oldState: EditorState,
): OwnedUploadLink | null {
  const label = rangeAfter(owned.label, tr, oldState) ?? droppedCopyOf(owned.label, tr, oldState);
  if (label === null) return null;
  const wrapper = owned.wrapper === null ? null : rangeAfter(owned.wrapper, tr, oldState);
  return {
    label: withTextTypedAtItsEdges(label, tr, oldState),
    wrapper,
    insertedText: owned.insertedText,
  };
}

function linkMarkOf(node: ProseMirrorNode | null | undefined): Mark | undefined {
  return node?.marks.find((mark) => mark.type.name === 'link');
}

function isTextCarrying(doc: ProseMirrorNode, from: number, to: number, link: Mark): boolean {
  if (from >= to || !doc.resolve(from).sameParent(doc.resolve(to))) return false;
  let carries = true;
  doc.nodesBetween(from, to, (node) => {
    if (node.isBlock) return true;
    carries &&= node.isText && link.isInSet(node.marks);
    return false;
  });
  return carries;
}

function remotelyInsertedRange(
  tr: Transaction,
  oldState: EditorState,
): { from: number; to: number }[] {
  const from = oldState.doc.content.findDiffStart(tr.doc.content);
  const end = oldState.doc.content.findDiffEnd(tr.doc.content);
  if (from === null || end === null) return [];
  return [{ from, to: end.a < from ? from + end.b - end.a : end.b }];
}

function withTextTypedAtItsEdges(
  label: AnchoredRange,
  tr: Transaction,
  oldState: EditorState,
): AnchoredRange {
  if (!tr.docChanged || tr.getMeta(uploadPluginKey) !== undefined) return label;
  let { from, to } = label;
  const typedRanges = isYSyncTransaction(tr)
    ? remotelyInsertedRange(tr, oldState)
    : insertedRanges(tr);
  for (const typed of typedRanges) {
    const atEnd = typed.from === to ? linkMarkOf(tr.doc.resolve(to).nodeBefore) : undefined;
    const atStart = typed.to === from ? linkMarkOf(tr.doc.resolve(from).nodeAfter) : undefined;
    if (atEnd !== undefined && isTextCarrying(tr.doc, typed.from, typed.to, atEnd)) to = typed.to;
    else if (atStart !== undefined && isTextCarrying(tr.doc, typed.from, typed.to, atStart))
      from = typed.from;
  }
  return from === label.from && to === label.to ? label : unanchored(from, to);
}

function holdsUnanchoredLink(state: EditorState): boolean {
  const links = uploadPluginKey.getState(state)?.links.values() ?? [];
  for (const { label, wrapper } of links) {
    if (label.relative === null || wrapper?.relative === null) return true;
  }
  return false;
}

function landingUploadOf(meta: UploadMeta | undefined): string | undefined {
  switch (meta?.type) {
    case 'remove':
    case 'link':
      return meta.id;
    case 'add':
    case 'unlink':
    case undefined:
      return undefined;
    default:
      return meta satisfies never;
  }
}

function pendingUploadsAfter(
  uploadsInPageOrder: ReadonlyMap<string, PendingUpload>,
  tr: Transaction,
  landing: string | undefined,
): Map<string, PendingUpload> {
  const landingPos = landing === undefined ? undefined : uploadsInPageOrder.get(landing)?.pos;
  const [landed] = landingPos === undefined ? [] : insertedRanges(tr);
  const mapped = new Map<string, PendingUpload>();
  let shownBeforeLanding = true;
  for (const [id, { pos, widget }] of uploadsInPageOrder) {
    if (id === landing) shownBeforeLanding = false;
    const after =
      landed === undefined || pos !== landingPos
        ? tr.mapping.map(pos)
        : shownBeforeLanding
          ? landed.from
          : landed.to;
    mapped.set(id, { pos: after, widget });
  }
  return mapped;
}

function inPageOrder(uploads: ReadonlyMap<string, PendingUpload>): Map<string, PendingUpload> {
  return new Map([...uploads].sort(([, a], [, b]) => a.pos - b.pos));
}

function skeletonsAt(
  doc: ProseMirrorNode,
  uploads: ReadonlyMap<string, PendingUpload>,
): DecorationSet {
  return DecorationSet.create(
    doc,
    Array.from(uploads, ([id, { pos, widget }]) =>
      Decoration.widget(pos, widget, { key: id, stopEvent: () => true }),
    ),
  );
}

export const uploadDecorationPlugin = new Plugin<UploadPluginState>({
  key: uploadPluginKey,

  view: () => ({
    update(view) {
      if (ySyncPositions(view.state) !== null && holdsUnanchoredLink(view.state)) {
        view.dispatch(view.state.tr);
      }
    },
  }),

  state: {
    init() {
      return { decorations: DecorationSet.empty, uploads: new Map(), links: new Map() };
    },

    apply(tr, prev, oldState) {
      const meta = tr.getMeta(uploadPluginKey) as UploadMeta | undefined;
      const uploads = pendingUploadsAfter(prev.uploads, tr, landingUploadOf(meta));
      const links = new Map<string, OwnedUploadLink>();
      for (const [id, owned] of prev.links) {
        const moved = ownedLinkAfter(owned, tr, oldState);
        if (moved !== null) links.set(id, moved);
      }

      switch (meta?.type) {
        case 'add':
          uploads.set(meta.id, { pos: tr.mapping.map(meta.pos), widget: meta.widget });
          break;
        case 'link':
          links.set(meta.id, meta.owned);
          uploads.delete(meta.id);
          break;
        case 'remove':
          uploads.delete(meta.id);
          break;
        case 'unlink':
          links.delete(meta.id);
          break;
        case undefined:
          break;
        default:
          meta satisfies never;
      }

      const pending = inPageOrder(uploads);
      return { decorations: skeletonsAt(tr.doc, pending), uploads: pending, links };
    },
  },

  props: {
    decorations(state) {
      return uploadPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
    },
  },
});

function parentDir(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function basename(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

export function wikiEmbedHoldsPath(path: string): boolean {
  return wikiLinkHoldsTarget(path) && resolveAssetBrainPath(path, '', { literal: true }) === path;
}

export function fileCardHoldsPath(path: string, pagePath: string): boolean {
  return wikiEmbedHoldsPath(path) && !resolvesFromPageFolder(path, pagePath);
}

export type WikiEmbedFileKind = NonNullable<PropDefString['wikiEmbedPicker']>;

const WIKI_EMBED_TARGET_SHAPES = {
  image: 'jsx-img',
  video: 'jsx-video',
  audio: 'jsx-audio',
  file: 'jsx-file',
} as const satisfies Record<WikiEmbedFileKind, InsertShape['kind']>;

export function wikiEmbedTargetHolds(
  fileKind: WikiEmbedFileKind,
  path: string,
  pagePath: string,
): boolean {
  return (
    pickInsertShape(path).kind === WIKI_EMBED_TARGET_SHAPES[fileKind] &&
    fileCardHoldsPath(path, pagePath)
  );
}

function resolvesFromPageFolder(path: string, pagePath: string): boolean {
  return !path.includes('/') && pagePath.includes('/');
}

function uploadedFileHref(path: string, parentDocName: string): string {
  const relative = shortestImageRef(path, parentDocName);
  return resolveAssetBrainPath(relative, parentDocName, { literal: false }) === path
    ? relative
    : encodeHrefPath(relative);
}

function splitSegments(p: string): string[] {
  return p.split('/').filter((s) => s !== '');
}

export function shortestImageRef(assetPath: string, mdPath: string): string {
  const assetDir = parentDir(assetPath);
  const mdDir = parentDir(mdPath);
  const assetName = basename(assetPath);
  if (assetDir === mdDir) return assetName;

  const fromParts = splitSegments(mdDir);
  const toParts = splitSegments(assetDir);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const ups = fromParts.length - common;
  const downs = toParts.slice(common);
  if (ups === 0) {
    return `./${[...downs, assetName].join('/')}`;
  }
  return [...new Array(ups).fill('..'), ...downs, assetName].join('/');
}

function docNameFromEditor(editor: Editor): string | null {
  return getEditorDocName(editor);
}

interface InsertShape {
  kind:
    | 'wikiembed'
    | 'jsx-img'
    | 'jsx-video'
    | 'jsx-audio'
    | 'jsx-file'
    | 'markdown-link'
    | 'wiki-link';
  ext: string;
}

export function buildMediaJsxNodeData(
  kind: 'jsx-img' | 'jsx-video' | 'jsx-audio',
  resolvedSrc: string,
): {
  type: 'jsxComponent';
  attrs: {
    componentName: 'img' | 'video' | 'audio';
    kind: 'element';
    attributes: never[];
    sourceRaw: '';
    sourceDirty: true;
    props: Record<string, unknown>;
  };
} {
  const componentName = kind === 'jsx-img' ? 'img' : kind === 'jsx-video' ? 'video' : 'audio';
  const props: Record<string, unknown> =
    kind === 'jsx-img' ? { src: resolvedSrc } : { src: resolvedSrc, controls: true };
  return {
    type: 'jsxComponent',
    attrs: {
      componentName,
      kind: 'element',
      attributes: [],
      sourceRaw: '',
      sourceDirty: true,
      props,
    },
  };
}

export function pickInsertShape(filename: string): InsertShape {
  const ext = extensionOf(filename);
  if (ext === 'md' || ext === 'mdx') {
    return { kind: 'wiki-link', ext };
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-img', ext };
  }
  if (VIDEO_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-video', ext };
  }
  if (AUDIO_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-audio', ext };
  }
  if (FILE_ATTACHMENT_EXTENSIONS.has(ext)) {
    return { kind: 'jsx-file', ext };
  }
  if (WIKI_EMBED_EXTENSIONS.has(ext)) {
    if (DEFAULT_EMIT_FORMAT === 'wikiembed') return { kind: 'wikiembed', ext };
    return { kind: 'markdown-link', ext };
  }
  return { kind: 'markdown-link', ext };
}

export function insertShapeForUpload(assetContentPath: string, parentDocName: string): InsertShape {
  const slash = assetContentPath.lastIndexOf('/');
  const shape = pickInsertShape(slash < 0 ? assetContentPath : assetContentPath.slice(slash + 1));
  if (shape.kind === 'jsx-file' && !fileCardHoldsPath(assetContentPath, parentDocName))
    return { kind: 'markdown-link', ext: shape.ext };
  if (shape.kind === 'wikiembed' && !wikiEmbedHoldsPath(assetContentPath))
    return { kind: 'markdown-link', ext: shape.ext };
  return shape;
}

type AssetUploadRefusal =
  | { readonly kind: 'not-editable' }
  | { readonly kind: 'single-file' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'storage-limit'; readonly limit: StorageRefusedLimit };

function assetUploadRefusal(editor: Editor, files?: readonly File[]): AssetUploadRefusal | null {
  if (!editor.isEditable) return { kind: 'not-editable' };
  if (getEditorSingleFileMode(editor)) return { kind: 'single-file' };
  if (!getFileOpsCapabilities().upload) return { kind: 'unavailable' };
  const limit = files === undefined ? null : storageLimitRefusingAny(files.map(uploadActionOf));
  return limit === null ? null : { kind: 'storage-limit', limit };
}

export function assetUploadAdmissible(editor: Editor, files: readonly File[]): boolean {
  return assetUploadRefusal(editor, files) === null;
}

export function admitAssetUpload(editor: Editor, files?: readonly File[]): boolean {
  const refusal = assetUploadRefusal(editor, files);
  if (refusal === null) return true;
  switch (refusal.kind) {
    case 'not-editable':
      break;
    case 'single-file':
      toast.show({ title: singleFileUploadMessage(), tone: 'error' });
      break;
    case 'unavailable':
      toast.show({
        title: fileOpsWaitForSetup() ? uploadsWhileSettingUpMessage() : uploadsUnavailableMessage(),
        tone: 'error',
      });
      break;
    case 'storage-limit':
      showWorkspaceStorageRefusal(refusal.limit);
      break;
  }
  return false;
}

export async function uploadAndInsert(
  file: File,
  editor: Editor,
  insertPos: number,
  origin: { readonly entry?: EditorUploadEntry; readonly intake?: PastedUploadIntake } = {},
): Promise<void> {
  if (!admitAssetUpload(editor, [file])) return;
  const parentDocName = docNameFromEditor(editor);
  if (!parentDocName) {
    toast.show({ title: t`Cannot upload: no document is open`, tone: 'error' });
    return;
  }
  const attempt = noteUploadAttempt(file, origin.entry, { docName: parentDocName });
  const uploadId = attempt.id;

  const skeletonWidget = createSkeletonWidget(file);
  editor.view.dispatch(
    editor.state.tr.setMeta(uploadPluginKey, {
      type: 'add',
      id: uploadId,
      pos: insertPos,
      widget: skeletonWidget,
    }),
  );

  const pageId = getEditorPageId(editor);
  const written = await writeThroughDaemon(
    file,
    {
      parentDocName,
      linksPage: true,
      ...(pageId === null ? {} : { pageId }),
      ...(origin.intake === undefined ? {} : { intake: origin.intake }),
    },
    { linkedAssetPaths: () => pageLinkedAssetPaths(editor) },
  );
  if (written.kind === 'not-active') {
    await uploadCloudAndInsert(
      file,
      editor,
      insertPos,
      { parentDocName, ...(origin.intake === undefined ? {} : { intake: origin.intake }) },
      attempt,
      skeletonWidget,
    );
    return;
  }
  await insertDaemonWrite(editor, attempt, insertPos, file, parentDocName, written);
}

function announceDeduped(assetContentPath: string): void {
  if (DEFAULT_DEDUP_UI === 'silent') return;
  const path = renderFilePath(assetContentPath);
  toast.show({
    title: renderLocalizedMessage(msg({ message: 'Already at {assetContentPath} — reusing.' }), {
      assetContentPath: path,
    }),
    tone: 'info',
  });
}

interface EditorLifetime {
  readonly signal: AbortSignal;
  release(): void;
}

function editorLifetime(editor: Editor): EditorLifetime {
  const controller = new AbortController();
  const onDestroy = () => controller.abort();
  editor.on('destroy', onDestroy);
  return {
    signal: controller.signal,
    release: () => editor.off('destroy', onDestroy),
  };
}

function daemonFollowLifetime(
  editor: Editor,
  brainUrl: string,
  relPath: string,
  parentDocName: string,
): EditorLifetime {
  const lifetime = editorLifetime(editor);
  const releaseLease = holdDaemonLinkLease(brainUrl, relPath, parentDocName);
  return {
    signal: lifetime.signal,
    release: () => {
      lifetime.release();
      releaseLease();
    },
  };
}

async function insertDaemonWrite(
  editor: Editor,
  attempt: UploadAttempt,
  insertPos: number,
  file: File,
  parentDocName: string,
  written: Exclude<DaemonWrite, { readonly kind: 'not-active' }>,
): Promise<void> {
  const uploadId = attempt.id;
  noteDaemonUploadSettled(attempt, written);
  if (written.kind === 'refused') {
    const copy = daemonWriteRefusalCopy(written.refusal, file.name);
    if (editor.isDestroyed) toastUploadFailure(copy);
    else showError(editor, uploadId, copy);
    return;
  }
  if (editor.isDestroyed) return;
  const linkTo = (path: string, track: boolean): UploadedLink => ({
    fileName: file.name,
    fileSize: file.size,
    parentDocName,
    assetContentPath: path,
    pagePath: written.page ? pagePathOf(path) : undefined,
    shape: insertShapeForUpload(path, parentDocName),
    track,
  });
  if (written.page) {
    insertUploadedLink(editor, uploadId, insertPos, linkTo(written.path, false));
    return;
  }
  if (written.deduped) {
    announceDeduped(written.path);
    insertUploadedLink(editor, uploadId, insertPos, linkTo(written.path, false));
    recordAssetLinkInserted('existing');
    return;
  }
  const lifetime = daemonFollowLifetime(editor, written.projectUrl, written.path, parentDocName);
  const reserved = await waitForLinkTarget(written.path, CLOUD_ASSET_LINK_WAIT_MS, lifetime.signal);
  if (editor.isDestroyed) {
    lifetime.release();
    return;
  }
  if (reserved?.deduped === true) {
    lifetime.release();
    announceDeduped(reserved.path);
    insertUploadedLink(editor, uploadId, insertPos, linkTo(reserved.path, false));
    recordAssetLinkInserted('reserved');
    return;
  }
  const linked = reserved?.path ?? written.path;
  insertUploadedLink(editor, uploadId, insertPos, linkTo(linked, true));
  recordAssetLinkInserted(reserved === null ? 'local' : 'reserved');
  void followDaemonUpload(editor, uploadId, parentDocName, written.path, linked, lifetime);
}

async function followDaemonUpload(
  editor: Editor,
  uploadId: string,
  parentDocName: string,
  localPath: string,
  linkedPath: string,
  lifetime: EditorLifetime,
): Promise<void> {
  let linked = linkedPath;
  const untrack = trackOwnDaemonLink(localPath, {
    remove: () => {
      if (!editor.isDestroyed) removeOwnUploadLink(editor, uploadId, parentDocName, linked);
    },
  });
  const follow = (path: string | null): void => {
    if (path === null || path === linked || editor.isDestroyed) return;
    retargetOwnUploadLink(editor, uploadId, parentDocName, linked, path);
    linked = path;
  };
  try {
    const reserved = await waitForCreated(localPath, Number.POSITIVE_INFINITY, lifetime.signal);
    follow(reserved?.path ?? null);
    if (reserved === null || reserved.deduped) return;
    follow(await waitForSettled(localPath, lifetime.signal));
  } finally {
    untrack();
    lifetime.release();
    if (!editor.isDestroyed && !daemonUploadRemovalPending(localPath)) {
      forgetOwnUploadLink(editor, uploadId);
    }
  }
}

async function uploadCloudAndInsert(
  file: File,
  editor: Editor,
  insertPos: number,
  target: CloudUploadTarget,
  attempt: UploadAttempt,
  skeleton: HTMLElement,
): Promise<void> {
  const uploadId = attempt.id;
  const parentDocName = target.parentDocName;
  if (editor.isDestroyed) {
    noteUploadFailed(attempt, { route: 'cloud', reason: 'cancelled' });
    toast.show({
      title: uploadCancelledMessage(editorTeardownCause(editor), file.name),
      tone: 'warning',
    });
    return;
  }
  let upload = EDITOR_UPLOAD_START;
  const logFailure = (failed: Extract<CloudUploadResult, { readonly kind: 'failed' }>): void => {
    console.error('[uploadAndInsert] cloud upload failed', {
      uploadId,
      docName: parentDocName,
      failure: failed.failure,
    });
  };
  const perform = (effect: EditorUploadEffect): void => {
    switch (effect.kind) {
      case 'none':
        return;
      case 'show-skeleton':
        if (effect.waiting) showSkeletonWaiting(skeleton);
        else showSkeletonLoading(skeleton, file.name);
        return;
      case 'insert-link': {
        const link = effect.link;
        if (link.deduped) announceDeduped(link.path);
        insertUploadedLink(editor, uploadId, insertPos, {
          fileName: file.name,
          fileSize: file.size,
          parentDocName,
          assetContentPath: link.path,
          pagePath: link.docName,
          shape: insertShapeForUpload(link.path, parentDocName),
          track: !link.deduped,
        });
        return;
      }
      case 'retarget-link':
        retargetOwnUploadLink(editor, uploadId, parentDocName, effect.from, effect.to);
        return;
      case 'clear-page':
        clearSkeleton(editor, uploadId);
        if (effect.linkPath !== undefined)
          removeOwnUploadLink(editor, uploadId, parentDocName, effect.linkPath);
        return;
      case 'cancel-upload':
        handle.cancel();
        return;
      case 'release':
        forgetOwnUploadLink(editor, uploadId);
        clearSkeleton(editor, uploadId);
        return;
      case 'fail-in-page':
        logFailure(effect.failed);
        if (effect.linkPath !== undefined)
          removeOwnUploadLink(editor, uploadId, parentDocName, effect.linkPath, {
            undoable: false,
          });
        showError(editor, uploadId, () => effect.failed.copy);
        return;
      case 'fail-off-page':
        logFailure(effect.failed);
        toastUploadFailure(() => effect.failed.copy);
        return;
      case 'tell-cancelled':
        toast.show({ title: uploadCancelledMessage(effect.cause, file.name), tone: 'warning' });
        return;
      default:
        effect satisfies never;
    }
  };
  const on = (event: EditorUploadEvent): void => {
    const next = transitionEditorUpload(upload, event);
    upload = next.state;
    perform(next.effect);
  };
  const handle = cloudUploadQueue().enqueue(file, target, {
    onLinkReady: (link) => on({ kind: 'link-ready', link }),
    onLinkMoved: (_from, to) => on({ kind: 'link-moved', path: to.path }),
    onWaiting: (waiting) => on({ kind: 'waiting', waiting }),
    onCancel: () => on({ kind: 'cancelled' }),
  });
  const lifetime = editorLifetime(editor);
  lifetime.signal.addEventListener('abort', () =>
    on({ kind: 'editor-destroyed', cause: editorTeardownCause(editor) }),
  );
  const unsubscribeLocale = i18n.on('change', () => {
    if (upload.kind === 'skeleton' && upload.waiting) updateSkeletonWaitingLabel(skeleton);
  });
  const result = await handle.settled;
  unsubscribeLocale();
  lifetime.release();
  noteCloudUploadSettled(attempt, result);
  on({ kind: 'settled', result });
}

interface UploadedLink {
  readonly fileName: string;
  readonly fileSize: number;
  readonly parentDocName: string;
  readonly assetContentPath: string;
  readonly pagePath: string | undefined;
  readonly shape: InsertShape;
  readonly track: boolean;
}

function pagePathOf(path: string): string | undefined {
  return isPagePath(path) ? path : undefined;
}

function insertedRanges(tr: Transaction): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  tr.mapping.maps.forEach((stepMap, index) => {
    const later = tr.mapping.slice(index + 1);
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      ranges.push({ from: later.map(newStart, -1), to: later.map(newEnd, 1) });
    });
  });
  return ranges;
}

function insertedJsxNode(tr: Transaction, resolvedSrc: string): OwnedUploadLink | undefined {
  let found: OwnedUploadLink | undefined;
  for (const { from, to } of insertedRanges(tr)) {
    tr.doc.nodesBetween(from, to, (node, pos) => {
      if (found !== undefined) return false;
      if (pos < from || node.type.name !== 'jsxComponent') return true;
      const props = node.attrs.props as Record<string, unknown> | null | undefined;
      if (props?.src !== resolvedSrc) return true;
      found = { label: unanchored(pos, pos + node.nodeSize), wrapper: null, insertedText: '' };
      return false;
    });
  }
  return found;
}

function insertedContent(tr: Transaction): OwnedUploadLink | undefined {
  const [created] = insertedRanges(tr);
  if (created === undefined) return undefined;
  const { from, to } = created;
  const node = tr.doc.nodeAt(from);
  if (node?.isTextblock && node.content.size > 0 && from + node.nodeSize === to) {
    return {
      label: unanchored(from + 1, to - 1),
      wrapper: unanchored(from, to),
      insertedText: tr.doc.textBetween(from + 1, to - 1),
    };
  }
  return { label: unanchored(from, to), wrapper: null, insertedText: tr.doc.textBetween(from, to) };
}

function insertUploadedLink(
  editor: Editor,
  uploadId: string,
  insertPos: number,
  link: UploadedLink,
): void {
  const { fileName, fileSize, parentDocName, assetContentPath, shape } = link;
  noteUploadedAssetLinks([assetContentPath]);
  const { state } = editor;
  const pluginState = uploadPluginKey.getState(state);
  const mappedPos = pluginState?.uploads.get(uploadId)?.pos ?? insertPos;

  const tr = state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId });

  const relPath = uploadedFileHref(assetContentPath, parentDocName);

  const resolvedSrc = `/${assetContentPath}`;
  const mediaSrc = mediaSrcOfAssetPath(assetContentPath);

  const track = (target: Transaction, owned: OwnedUploadLink | undefined) => {
    if (link.track && owned !== undefined) {
      target.setMeta(uploadPluginKey, { type: 'link', id: uploadId, owned });
    }
  };

  if (shape.kind === 'jsx-file') {
    const jsxNode = state.schema.nodes.jsxComponent;
    if (!jsxNode) {
      console.error('[uploadAndInsert] jsxComponent node missing from schema');
      showError(editor, uploadId);
      return;
    }
    const fileNodeData = {
      type: 'jsxComponent' as const,
      attrs: {
        componentName: 'WikiEmbedFile',
        kind: 'element' as const,
        attributes: [],
        sourceRaw: '',
        sourceDirty: true,
        props: {
          src: resolvedSrc,
          target: assetContentPath,
          alias: null,
          anchor: null,
          size: formatFileSize(fileSize),
        },
      },
    };
    editor
      .chain()
      .command(({ tr: chainTr }) => {
        chainTr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId });
        return true;
      })
      .focus()
      .insertContentAt(mappedPos, fileNodeData)
      .command(({ tr: chainTr, dispatch }) => {
        if (!dispatch) return true;
        const owned = insertedJsxNode(chainTr, resolvedSrc);
        const caret = owned && caretAfterBlock(chainTr.doc.resolve(owned.label.to));
        if (caret) chainTr.setSelection(caret);
        track(chainTr, owned);
        return true;
      })
      .run();
    return;
  }

  if (shape.kind === 'jsx-img' || shape.kind === 'jsx-video' || shape.kind === 'jsx-audio') {
    const jsxNode = state.schema.nodes.jsxComponent;
    if (!jsxNode) {
      console.error('[uploadAndInsert] jsxComponent node missing from schema');
      showError(editor, uploadId);
      return;
    }
    const childData = buildMediaJsxNodeData(shape.kind, mediaSrc);

    editor
      .chain()
      .command(({ tr: chainTr }) => {
        chainTr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId });
        return true;
      })
      .focus()
      .insertContentAt(mappedPos, childData)
      .command(({ tr: chainTr, dispatch }) => {
        if (!dispatch) return true;
        const owned = insertedJsxNode(chainTr, mediaSrc);
        const caret = owned && caretAfterBlock(chainTr.doc.resolve(owned.label.to));
        if (caret) chainTr.setSelection(caret);
        track(chainTr, owned);
        return true;
      })
      .run();
    return;
  }

  if (shape.kind === 'wikiembed') {
    const node = state.schema.nodes.wikiLinkEmbed;
    if (!node) {
      console.error('[uploadAndInsert] wikiLinkEmbed node missing from schema');
      showError(editor, uploadId);
      return;
    }
    tr.insert(
      mappedPos,
      node.create({
        target: assetContentPath,
        alias: null,
        anchor: null,
        resolvedSrc,
      }),
    );
  } else if (shape.kind === 'wiki-link' && link.pagePath !== undefined) {
    const wikiLinkNode = state.schema.nodes.wikiLink;
    if (!wikiLinkNode) {
      console.error('[uploadAndInsert] wikiLink node missing from schema');
      showError(editor, uploadId);
      return;
    }
    tr.insert(
      mappedPos,
      wikiLinkNode.create({ target: wikiLinkStem(link.pagePath), alias: null, anchor: null }),
    );
  } else {
    const linkMark = state.schema.marks.link;
    if (linkMark) {
      const text = state.schema.text(escapeNameForDisplay(fileName), [
        linkMark.create({ href: relPath }),
      ]);
      tr.insert(mappedPos, text);
    } else {
      tr.insert(mappedPos, state.schema.text(escapeNameForDisplay(fileName)));
    }
  }
  track(tr, insertedContent(tr));

  editor.view.dispatch(tr);
}

type OwnUploadLinkHit =
  | { readonly kind: 'linkedText'; readonly mark: Mark }
  | {
      readonly kind: 'jsxComponent' | 'wikiLinkEmbed';
      readonly node: ProseMirrorNode;
      readonly pos: number;
    };

function ownUploadLinkAt(
  node: ProseMirrorNode,
  pos: number,
  path: string,
  relPath: string,
): OwnUploadLinkHit | undefined {
  if (node.type.name === 'jsxComponent') {
    const props = node.attrs.props as Record<string, unknown> | null | undefined;
    return props?.src === `/${path}` || props?.src === mediaSrcOfAssetPath(path)
      ? { kind: 'jsxComponent', node, pos }
      : undefined;
  }
  if (node.type.name === 'wikiLinkEmbed')
    return node.attrs.resolvedSrc === `/${path}` ? { kind: 'wikiLinkEmbed', node, pos } : undefined;
  if (!node.isText) return undefined;
  const mark = node.marks.find(
    (candidate) => candidate.type.name === 'link' && candidate.attrs.href === relPath,
  );
  return mark === undefined ? undefined : { kind: 'linkedText', mark };
}

function ownUploadLinkIn(
  doc: ProseMirrorNode,
  label: AnchoredRange,
  path: string,
  relPath: string,
): OwnUploadLinkHit | undefined {
  let hit: OwnUploadLinkHit | undefined;
  doc.nodesBetween(label.from, label.to, (node, pos) => {
    if (hit !== undefined) return false;
    hit = ownUploadLinkAt(node, pos, path, relPath);
    return hit === undefined;
  });
  return hit;
}

function onlyShortens(text: string, original: string): boolean {
  const kept = [...text];
  let next = 0;
  for (const char of original) if (kept[next] === char) next += 1;
  return next === kept.length;
}

function removeOwnLabel(tr: Transaction, owned: OwnedUploadLink, hit: OwnUploadLinkHit): void {
  if (hit.kind !== 'linkedText') {
    tr.delete(hit.pos, hit.pos + hit.node.nodeSize);
    return;
  }
  const { from, to } = owned.label;
  if (onlyShortens(tr.doc.textBetween(from, to), owned.insertedText)) tr.delete(from, to);
  else tr.removeMark(from, to, hit.mark);
}

function removeEmptyWrapper(tr: Transaction, wrapper: AnchoredRange | null): void {
  if (wrapper === null) return;
  const from = tr.mapping.map(wrapper.from, 1);
  const node = tr.doc.nodeAt(from);
  if (node?.isTextblock && node.content.size === 0) tr.delete(from, from + node.nodeSize);
}

function removeOwnUploadLink(
  editor: Editor,
  uploadId: string,
  parentDocName: string,
  path: string,
  { undoable = true }: { readonly undoable?: boolean } = {},
): void {
  const { state } = editor;
  const owned = uploadPluginKey.getState(state)?.links.get(uploadId);
  const tr = state.tr.setMeta(uploadPluginKey, { type: 'unlink', id: uploadId });
  const hit =
    owned === undefined
      ? undefined
      : ownUploadLinkIn(state.doc, owned.label, path, uploadedFileHref(path, parentDocName));
  if (owned !== undefined && hit !== undefined) {
    removeOwnLabel(tr, owned, hit);
    removeEmptyWrapper(tr, owned.wrapper);
  }
  if (!undoable) tr.setMeta('addToHistory', false);
  editor.view.dispatch(tr);
}

function retargetOwnUploadLink(
  editor: Editor,
  uploadId: string,
  parentDocName: string,
  fromPath: string,
  toPath: string,
): void {
  const { state } = editor;
  const owned = uploadPluginKey.getState(state)?.links.get(uploadId);
  if (owned === undefined) return;
  const hit = ownUploadLinkIn(
    state.doc,
    owned.label,
    fromPath,
    uploadedFileHref(fromPath, parentDocName),
  );
  if (hit === undefined) return;
  const tr = state.tr;
  switch (hit.kind) {
    case 'linkedText': {
      const { from, to } = owned.label;
      tr.removeMark(from, to, hit.mark).addMark(
        from,
        to,
        hit.mark.type.create({ ...hit.mark.attrs, href: uploadedFileHref(toPath, parentDocName) }),
      );
      break;
    }
    case 'jsxComponent': {
      const { node, pos } = hit;
      const props: Record<string, unknown> = {
        ...(node.attrs.props as Record<string, unknown>),
        src: mediaSrcOfAssetPath(toPath),
      };
      if (node.attrs.componentName === 'WikiEmbedFile') {
        props.src = `/${toPath}`;
        props.target = toPath;
      }
      tr.setNodeMarkup(pos, null, { ...node.attrs, props, sourceDirty: true });
      break;
    }
    case 'wikiLinkEmbed':
      tr.setNodeMarkup(hit.pos, null, {
        ...hit.node.attrs,
        target: toPath,
        resolvedSrc: `/${toPath}`,
      });
      break;
    default:
      hit satisfies never;
  }
  editor.view.dispatch(tr);
}

function forgetOwnUploadLink(editor: Editor, uploadId: string): void {
  if (!uploadPluginKey.getState(editor.state)?.links.has(uploadId)) return;
  editor.view.dispatch(editor.state.tr.setMeta(uploadPluginKey, { type: 'unlink', id: uploadId }));
}

function clearSkeleton(editor: Editor, uploadId: string): void {
  if (!uploadPluginKey.getState(editor.state)?.uploads.has(uploadId)) return;
  editor.view.dispatch(editor.state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId }));
}

function showError(
  editor: Editor,
  uploadId: string,
  copy?: UploadFailureCopy | (() => UploadFailureCopy),
): void {
  editor.view.dispatch(editor.state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId }));
  toastUploadFailure(copy ?? messageCopy(t`Upload failed`));
}
