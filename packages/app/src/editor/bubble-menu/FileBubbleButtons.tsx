import { storedPathOfRetiredFileLink } from '@inkeep/openknowledge-core/utils/asset-href';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import { Download, FolderOpen } from 'lucide-react';
import { useOptionalPageList } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { assetClickHandsOffToOs } from '@/editor/asset-dispatch/dispatcher';
import { assetPathOfSrc } from '@/editor/components/asset-upload-view';
import { basenameFromUrl, useFileTargetState } from '@/editor/components/File';
import { getEditorDocName } from '@/editor/extensions/doc-context';
import { syncedFileAt } from '@/editor/listed-file-targets';
import { getPageListCache } from '@/editor/page-list-cache';
import { revealLinkedFile } from '@/editor/single-file-link-click';
import { effectiveWikiEmbedSrc } from '@/editor/wiki-embed-target';
import {
  type WikiEmbedFileTargetState,
  wikiEmbedFileTargetState,
} from '@/editor/wiki-file-target-state';
import { displayedNameDownloadName, fileDownloadHref, triggerDownload } from '@/lib/asset-download';
import { assetFileName } from '@/lib/asset-file-name';
import { type LocalSingleFileHost, useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';

type FileComponentName = 'File' | 'WikiEmbedFile';
type FileReveal = 'device' | 'synced';

function readSelectedFile(
  editor: Editor,
): { componentName: FileComponentName; props: Record<string, unknown> } | null {
  const sel = editor.state.selection;
  const node = (sel as { node?: { type: { name: string }; attrs: Record<string, unknown> } }).node;
  if (!node) return null;
  if (node.type.name !== 'jsxComponent') return null;
  const componentName = node.attrs.componentName;
  if (componentName !== 'File' && componentName !== 'WikiEmbedFile') return null;
  return { componentName, props: (node.attrs.props ?? {}) as Record<string, unknown> };
}

function usableSrc(src: unknown): string | null {
  return typeof src === 'string' && src.length > 0 ? src : null;
}

function readActiveFileSrc(editor: Editor): string | null {
  return usableSrc(readSelectedFile(editor)?.props.src);
}

function fileDownloadName(
  props: Record<string, unknown>,
  storedName: string,
  assetPath: string | null,
): string {
  const alias = typeof props.alias === 'string' ? props.alias : '';
  const name = typeof props.name === 'string' ? props.name : '';
  const displayedName = alias.length > 0 ? alias : name;
  return displayedName.length > 0
    ? displayedNameDownloadName(displayedName, storedName, assetPath)
    : storedName;
}

function fileRevealPath(
  src: string,
  docName: string,
  componentName: FileComponentName,
): string | null {
  return resolveAssetBrainPath(src, docName, { literal: componentName === 'WikiEmbedFile' });
}

function bubbleReveal(
  src: unknown,
  docName: string,
  componentName: FileComponentName,
  syncedFolder: boolean,
): FileReveal | null {
  if (!assetClickHandsOffToOs({ syncedFolder }) || typeof src !== 'string') return null;
  if (fileRevealPath(src, docName, componentName) === null) return null;
  return syncedFolder ? 'synced' : 'device';
}

type FileBubbleOffer = 'enabled' | 'disabled' | 'hidden';

function fileBubbleOffer(
  targetState: WikiEmbedFileTargetState | undefined,
  reveal: FileReveal | null,
  singleFileHost: LocalSingleFileHost | null,
): FileBubbleOffer {
  if (singleFileHost !== null && targetState === 'missing') {
    return reveal === null ? 'hidden' : 'enabled';
  }
  return targetState === undefined ? 'enabled' : 'disabled';
}

function activateSelectedFile(
  editor: Editor,
  reveal: FileReveal | null,
  singleFileHost: LocalSingleFileHost | null,
): void {
  const file = readSelectedFile(editor);
  if (file === null) return;
  const docName = getEditorDocName(editor) ?? '';
  const src = effectiveWikiEmbedSrc(file.componentName, file.props, docName, getPageListCache());
  if (typeof src !== 'string' || src.length === 0) return;
  if (reveal !== null) {
    const path = fileRevealPath(src, docName, file.componentName);
    if (path === null) return;
    if (reveal === 'synced') void revealSyncedItem(syncedFileAt(path));
    else if (singleFileHost === 'desktop') void revealLinkedFile(path);
    else void window.okDesktop?.shell.revealAsset(path);
    return;
  }
  const address = fileDownloadHref(src);
  const retiredPath = storedPathOfRetiredFileLink(src);
  const assetPath = assetPathOfSrc(src) ?? retiredPath;
  const storedName = retiredPath === null ? basenameFromUrl(src) : assetFileName(retiredPath);
  const name = fileDownloadName(file.props, storedName, assetPath);
  if (assetPath === null) triggerDownload(address, name);
  else triggerDownload(address, name, assetPath);
}

interface FileBubbleButtonsProps {
  editor: Editor;
}

export function FileBubbleButtons({ editor }: FileBubbleButtonsProps) {
  const { t } = useLingui();
  const pageList = useOptionalPageList();
  const syncedFolder = useSyncedFolderActive();
  const singleFileHost = useLocalSingleFileHost();
  const file = useEditorState({
    editor,
    selector: (ctx) => {
      const selected = readSelectedFile(ctx.editor);
      return selected === null
        ? null
        : { ...selected, docName: getEditorDocName(ctx.editor) ?? '' };
    },
  });
  const effectiveSrc =
    file === null
      ? undefined
      : effectiveWikiEmbedSrc(file.componentName, file.props, file.docName, pageList);
  const targetState = useFileTargetState(
    typeof effectiveSrc === 'string' ? effectiveSrc : undefined,
    file === null
      ? undefined
      : wikiEmbedFileTargetState(file.componentName, file.props, effectiveSrc, pageList),
  );

  if (file === null || usableSrc(file.props.src) === null) return null;

  const reveal = bubbleReveal(effectiveSrc, file.docName, file.componentName, syncedFolder);
  const offer = fileBubbleOffer(targetState, reveal, singleFileHost);
  if (offer === 'hidden') return null;
  const label =
    reveal !== null ? revealInFileManagerLabel(window.okDesktop?.platform) : t`Download file`;
  const Icon = reveal !== null ? FolderOpen : Download;

  return (
    <div className="flex items-center gap-0.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={label}
              className="text-accent-foreground focus-visible:outline-hidden"
              disabled={offer === 'disabled'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => activateSelectedFile(editor, reveal, singleFileHost)}
            />
          }
        >
          <Icon className="size-3.5" aria-hidden />
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          {label}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

export function isFileNodeSelected(editor: Editor): boolean {
  return readActiveFileSrc(editor) !== null;
}
