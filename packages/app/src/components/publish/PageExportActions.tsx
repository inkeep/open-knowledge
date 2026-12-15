import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Trans, useLingui } from '@lingui/react/macro';
import { Copy, FileText, Link, Printer } from 'lucide-react';
import { use, useId, useRef } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { useAnchoredPageActionPopup } from '@/components/page-action-interaction';
import { ToolbarFocusContext } from '@/components/toolbar-focus-context';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import { getEditorForDoc } from '@/editor/active-editor';
import { showsSkillChrome } from '@/editor/editor-tabs';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { useMentionName } from '@/hooks/use-mention-name';
import { useControlPlane } from '@/lib/brain-capabilities';
import { docNameToComposerRelativePath } from '@/lib/brain-paths';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';
import { copyRelativePathWithToast, copyTextWithToast } from '@/lib/copy-text-with-toast';
import { hashFromListedDoc } from '@/lib/doc-hash';
import { copyLinkForHash } from '@/lib/document-link';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import type { printPageContent } from '@/lib/print-page';
import { summaryOnDemand } from '@/lib/publish/page-summary-loader';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import { useStudioDocNames } from '@/lib/studio-doc-views';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

async function printOnDemand(...args: Parameters<typeof printPageContent>): Promise<void> {
  const printing = await import('@/lib/print-page');
  await printing.printPageContent(...args);
}

function usePageExport(docName: string, provider: HocuspocusProvider) {
  const { t } = useLingui();

  const reportFailure = (action: string, error: unknown, message: string) => {
    console.warn(
      `[export] ${action} did not complete`,
      error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
    );
    if (!isChunkLoadError(error)) {
      toast.show({ title: message, tone: 'error' });
      return;
    }
    const stale = chunkLoadCopy();
    showStaleChunkToast({
      id: 'export-stale-chunk',
      title: stale.title,
      description: stale.summary,
      reloadLabel: t`Reload`,
    });
  };

  const copyMarkdown = () => {
    copyTextWithToast(
      provider.document.getText('source').toString(),
      t`Markdown copied`,
      t`Couldn't copy the Markdown`,
      { showText: false },
    );
  };

  const printPage = (
    nameOf: (userId: string) => string,
    fallbackFocus: () => HTMLElement | null,
  ) => {
    const editor = getEditorForDoc(docName);
    const view = editor === null || editor.isDestroyed ? undefined : getEditorView(editor);
    if (editor === null || view === undefined) {
      toast.show({
        title: t`Switch to the visual editor to export this page as a PDF.`,
        tone: 'error',
      });
      return;
    }
    const content = view.dom;
    summaryOnDemand(provider, editor, docName, t`Untitled`, nameOf)
      .then(({ title }) => printOnDemand(content, title, fallbackFocus))
      .catch((error: unknown) =>
        reportFailure('the print', error, t`Could not open the print dialog.`),
      );
  };

  return { copyMarkdown, printPage };
}

interface DocumentExportProps {
  docName: string;
  provider: HocuspocusProvider;
  printable: boolean;
  menu?: boolean;
}

export function DocumentExport(props: DocumentExportProps) {
  const editorKind = useDocumentEditorKind(props.docName);
  const studio = useStudioDocNames().has(props.docName);
  if (editorKind !== 'markdown' || showsSkillChrome(props.docName, studio)) return null;
  return <PageExportMenu {...props} />;
}

function PageExportMenu({ docName, provider, printable, menu = false }: DocumentExportProps) {
  const { t } = useLingui();
  const exporter = usePageExport(docName, provider);
  const popup = useAnchoredPageActionPopup();
  const { open } = popup;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const toolbarFocus = use(ToolbarFocusContext);
  const nameOf = useMentionName(open, { showLoading: false });
  const sourceHeld = usePresentedPendingBrain() !== null;
  const heldReasonId = useId();
  const cloud = useControlPlane().kind === 'cloud';
  const pageList = useOptionalPageList();
  const docExt = pageList?.pageMeta.get(docName)?.docExt;
  const linkHash = pageList === null ? null : hashFromListedDoc(pageList.documentIndex, docName);
  const items = (
    <>
      {cloud && linkHash !== null ? (
        <DropdownMenuItem
          onClick={() => copyLinkForHash(linkHash)}
          data-testid="page-export-copy-link"
        >
          <Link aria-hidden="true" />
          <Trans>Copy link</Trans>
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        onClick={() => copyRelativePathWithToast(docNameToComposerRelativePath(docName, docExt))}
        data-testid="page-export-copy-relative-path"
      >
        <Copy aria-hidden="true" />
        <Trans>Copy relative path</Trans>
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => {
          if (!sourceHeld) exporter.copyMarkdown();
        }}
        closeOnClick={!sourceHeld}
        aria-label={sourceHeld ? t`Copy as Markdown` : undefined}
        aria-disabled={sourceHeld ? true : undefined}
        aria-describedby={sourceHeld ? heldReasonId : undefined}
        className={cn(sourceHeld && 'items-start')}
        data-testid="page-export-markdown"
      >
        <FileText aria-hidden="true" className={cn(sourceHeld && 'opacity-50')} />
        <span className="flex flex-col gap-0.5">
          <span className={cn(sourceHeld && 'opacity-50')}>
            <Trans>Copy as Markdown</Trans>
          </span>
          {sourceHeld ? (
            <span id={heldReasonId} className="text-muted-foreground text-xs">
              {t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)}
            </span>
          ) : null}
        </span>
      </DropdownMenuItem>
      {printable ? (
        <DropdownMenuItem
          onClick={() => exporter.printPage(nameOf, () => toolbarFocus?.() ?? triggerRef.current)}
          data-testid="page-export-print"
        >
          <Printer aria-hidden="true" />
          <Trans>Export as PDF</Trans>
        </DropdownMenuItem>
      ) : null}
    </>
  );
  if (menu)
    return (
      <DropdownMenuSub
        open={open}
        onOpenChange={popup.onOpenChange}
        onOpenChangeComplete={popup.onOpenChangeComplete}
      >
        <DropdownMenuSubTrigger data-testid="page-export">
          <Copy aria-hidden="true" />
          <Trans>Copy page</Trans>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">{items}</DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  return (
    <Tooltip>
      <DropdownMenu
        open={open}
        onOpenChange={popup.onOpenChange}
        onOpenChangeComplete={popup.onOpenChangeComplete}
      >
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  ref={triggerRef}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Copy page`}
                  data-testid="page-export"
                  className="shrink-0 text-muted-foreground"
                />
              }
            />
          }
        >
          <Copy aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {items}
        </DropdownMenuContent>
      </DropdownMenu>
      <TooltipContent hidden={open}>
        <Trans>Copy page</Trans>
      </TooltipContent>
    </Tooltip>
  );
}
