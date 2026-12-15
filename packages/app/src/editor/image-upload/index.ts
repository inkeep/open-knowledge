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
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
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
import { getEditorDocName, getEditorPageId } from '../extensions/doc-context.ts';
import { getEditorSingleFileMode } from '../extensions/editor-mode-context.ts';
import { placeCaretAfterPastedImage } from '../selection/place-caret.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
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
import { uploadCancelledOnLeaveMessage } from './upload-failure.ts';
import { messageCopy, toastUploadFailure, type UploadFailureCopy } from './upload-refusal-copy.ts';

const uploadPluginKey = new PluginKey<UploadPluginState>('imageUpload');

interface UploadPluginState {
  decorations: DecorationSet;
  uploads: Map<string, number>;
  links: Map<string, number>;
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
  | { type: 'link'; id: string; pos: number }
  | { type: 'unlink'; id: string };

function linkPosAfter(tr: Transaction, pos: number): number {
  const mapped = tr.mapping.mapResult(pos);
  return mapped.deleted && tr.getMeta('uiEvent') === 'drop' ? tr.selection.from : mapped.pos;
}

export const uploadDecorationPlugin = new Plugin<UploadPluginState>({
  key: uploadPluginKey,

  state: {
    init() {
      return { decorations: DecorationSet.empty, uploads: new Map(), links: new Map() };
    },

    apply(tr, prev) {
      const mappedDecorations = prev.decorations.map(tr.mapping, tr.doc);
      const mappedUploads = new Map<string, number>();
      for (const [id, pos] of prev.uploads) {
        mappedUploads.set(id, tr.mapping.map(pos));
      }
      const mappedLinks = new Map<string, number>();
      for (const [id, pos] of prev.links) {
        mappedLinks.set(id, linkPosAfter(tr, pos));
      }

      const meta = tr.getMeta(uploadPluginKey) as UploadMeta | undefined;
      if (!meta) {
        return { decorations: mappedDecorations, uploads: mappedUploads, links: mappedLinks };
      }

      if (meta.type === 'link') {
        mappedLinks.set(meta.id, meta.pos);
        const skeleton = mappedDecorations.find(
          undefined,
          undefined,
          (spec) => spec.id === meta.id,
        );
        mappedUploads.delete(meta.id);
        return {
          decorations: mappedDecorations.remove(skeleton),
          uploads: mappedUploads,
          links: mappedLinks,
        };
      }

      if (meta.type === 'unlink') {
        mappedLinks.delete(meta.id);
        return { decorations: mappedDecorations, uploads: mappedUploads, links: mappedLinks };
      }

      if (meta.type === 'add') {
        const deco = Decoration.widget(meta.pos, meta.widget, {
          id: meta.id,
          stopEvent: () => true,
        });
        const newDecorations = mappedDecorations.add(tr.doc, [deco]);
        const newUploads = new Map(mappedUploads);
        newUploads.set(meta.id, tr.mapping.map(meta.pos));
        return { decorations: newDecorations, uploads: newUploads, links: mappedLinks };
      }

      if (meta.type === 'remove') {
        const toRemove = mappedDecorations.find(
          undefined,
          undefined,
          (spec) => spec.id === meta.id,
        );
        const newDecorations = mappedDecorations.remove(toRemove);
        const newUploads = new Map(mappedUploads);
        newUploads.delete(meta.id);
        return { decorations: newDecorations, uploads: newUploads, links: mappedLinks };
      }

      return { decorations: mappedDecorations, uploads: mappedUploads, links: mappedLinks };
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
  await insertDaemonWrite(editor, attempt, insertPos, file, parentDocName, written, origin.intake);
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
  intake: PastedUploadIntake | undefined,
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
    pasted: intake === 'clipboard_paste',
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
    toast.show({ title: uploadCancelledOnLeaveMessage(file.name), tone: 'warning' });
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
          pasted: target.intake === 'clipboard_paste',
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
      case 'tell-left-page':
        toast.show({ title: uploadCancelledOnLeaveMessage(file.name), tone: 'warning' });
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
  lifetime.signal.addEventListener('abort', () => on({ kind: 'editor-destroyed' }));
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
  readonly pasted: boolean;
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

function insertedJsxPos(tr: Transaction, resolvedSrc: string): number | undefined {
  let found: number | undefined;
  tr.mapping.maps.forEach((stepMap, index) => {
    const later = tr.mapping.slice(index + 1);
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const from = later.map(newStart, -1);
      const to = later.map(newEnd, 1);
      tr.doc.nodesBetween(from, to, (node, pos) => {
        if (found !== undefined) return false;
        if (pos < from || node.type.name !== 'jsxComponent') return true;
        const props = node.attrs.props as Record<string, unknown> | null | undefined;
        if (props?.src !== resolvedSrc) return true;
        found = pos;
        return false;
      });
    });
  });
  return found;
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
  const mappedPos = pluginState?.uploads.get(uploadId) ?? insertPos;

  const tr = state.tr.setMeta(uploadPluginKey, { type: 'remove', id: uploadId });

  const relPath = uploadedFileHref(assetContentPath, parentDocName);

  const resolvedSrc = `/${assetContentPath}`;
  const mediaSrc = mediaSrcOfAssetPath(assetContentPath);

  const trackAt = (target: Transaction, pos: number) => {
    if (link.track) target.setMeta(uploadPluginKey, { type: 'link', id: uploadId, pos });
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
        const realPos = chainTr.mapping.map(mappedPos);
        const inserted = chainTr.doc.nodeAt(realPos);
        if (inserted?.type.name === 'jsxComponent') {
          chainTr.setSelection(NodeSelection.create(chainTr.doc, realPos));
        }
        const insertedPos = insertedJsxPos(chainTr, resolvedSrc);
        if (insertedPos !== undefined) trackAt(chainTr, insertedPos);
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
        const realPos = chainTr.mapping.map(mappedPos);
        const inserted = chainTr.doc.nodeAt(realPos);
        if (inserted?.type.name === 'jsxComponent') {
          chainTr.setSelection(NodeSelection.create(chainTr.doc, realPos));
        }
        if (link.pasted) placeCaretAfterPastedImage(chainTr);
        const insertedPos = insertedJsxPos(chainTr, mediaSrc);
        if (insertedPos !== undefined) trackAt(chainTr, insertedPos);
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
  trackAt(tr, mappedPos);

  editor.view.dispatch(tr);
}

function isOwnUploadLink(node: ProseMirrorNode, path: string, relPath: string): boolean {
  if (node.type.name === 'jsxComponent') {
    const props = node.attrs.props as Record<string, unknown> | null | undefined;
    return props?.src === `/${path}` || props?.src === mediaSrcOfAssetPath(path);
  }
  if (node.type.name === 'wikiLinkEmbed') return node.attrs.resolvedSrc === `/${path}`;
  if (node.isText)
    return node.marks.some((mark) => mark.type.name === 'link' && mark.attrs.href === relPath);
  return false;
}

function findOwnUploadLink(
  doc: ProseMirrorNode,
  trackedPos: number | undefined,
  path: string,
  relPath: string,
): { from: number; to: number } | undefined {
  if (trackedPos !== undefined && trackedPos >= 0 && trackedPos < doc.content.size) {
    const node = doc.nodeAt(trackedPos);
    if (node && isOwnUploadLink(node, path, relPath))
      return { from: trackedPos, to: trackedPos + node.nodeSize };
  }
  let found: { from: number; to: number } | undefined;
  doc.descendants((node, pos) => {
    if (found !== undefined) return false;
    if (isOwnUploadLink(node, path, relPath)) {
      found = { from: pos, to: pos + node.nodeSize };
      return false;
    }
    return true;
  });
  return found;
}

function removeOwnUploadLink(
  editor: Editor,
  uploadId: string,
  parentDocName: string,
  path: string,
  { undoable = true }: { readonly undoable?: boolean } = {},
): void {
  const { state } = editor;
  const trackedPos = uploadPluginKey.getState(state)?.links.get(uploadId);
  const range = findOwnUploadLink(
    state.doc,
    trackedPos,
    path,
    uploadedFileHref(path, parentDocName),
  );
  const tr = state.tr.setMeta(uploadPluginKey, { type: 'unlink', id: uploadId });
  if (range !== undefined) tr.delete(range.from, range.to);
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
  const trackedPos = uploadPluginKey.getState(state)?.links.get(uploadId);
  if (trackedPos === undefined || trackedPos < 0 || trackedPos >= state.doc.content.size) return;
  const node = state.doc.nodeAt(trackedPos);
  if (!node || !isOwnUploadLink(node, fromPath, uploadedFileHref(fromPath, parentDocName))) return;
  const tr = state.tr;
  if (node.type.name === 'jsxComponent') {
    const props: Record<string, unknown> = {
      ...(node.attrs.props as Record<string, unknown>),
      src: mediaSrcOfAssetPath(toPath),
    };
    if (node.attrs.componentName === 'WikiEmbedFile') {
      props.src = `/${toPath}`;
      props.target = toPath;
    }
    tr.setNodeMarkup(trackedPos, null, { ...node.attrs, props, sourceDirty: true });
  } else if (node.type.name === 'wikiLinkEmbed') {
    tr.setNodeMarkup(trackedPos, null, {
      ...node.attrs,
      target: toPath,
      resolvedSrc: `/${toPath}`,
    });
  } else {
    const linkMark = node.marks.find((mark) => mark.type.name === 'link');
    if (linkMark === undefined) return;
    const end = trackedPos + node.nodeSize;
    tr.removeMark(trackedPos, end, linkMark.type).addMark(
      trackedPos,
      end,
      linkMark.type.create({ ...linkMark.attrs, href: uploadedFileHref(toPath, parentDocName) }),
    );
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
