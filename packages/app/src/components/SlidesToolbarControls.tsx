import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Trans, useLingui } from '@lingui/react/macro';
import { Presentation } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { useCommentDocumentId } from '@/comments/document-id';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import type { OkSlidesOpenResult } from '@/lib/desktop-bridge-types';
import { recordSlidesOpened } from '@/lib/slides-telemetry';
import { toast } from '@/lib/toast';
import { useBooleanFrontmatterField } from '@/lib/use-boolean-frontmatter-field';
import { useSlidePreviewCopy } from './use-slide-preview-copy';

interface SlidesOpenCopy {
  readonly opening: string;
  readonly openFailed: string;
  readonly retry: string;
}

async function openSlidesDeck(
  open: () => Promise<OkSlidesOpenResult>,
  copy: SlidesOpenCopy,
  retry: () => void,
): Promise<void> {
  const scope = getBrainScopeSignal();
  const id = toast.show({ scope: 'brain', title: copy.opening, lifetime: { kind: 'loading' } });
  let retryable: boolean;
  try {
    const result = await open();
    if (result.ok || result.reason === 'cancelled') {
      toast.clear(id);
      return;
    }
    retryable = result.reason === 'load-failed';
  } catch (err) {
    console.warn('[slides] open dispatch failed:', err instanceof Error ? err : String(err));
    retryable = true;
  }
  if (scope.aborted) return;
  toast.show({
    id,
    scope: 'brain',
    title: copy.openFailed,
    tone: 'error',
    lifetime: { kind: 'until-closed' },
    actions: retryable
      ? {
          main: {
            kind: 'retry',
            label: copy.retry,
            onSelect: retry,
          },
        }
      : undefined,
  });
}

async function runOpenAttempt(
  open: () => Promise<OkSlidesOpenResult>,
  documentId: string,
  copy: SlidesOpenCopy,
  openingDocsRef: { current: Set<string> },
  setOpeningDocs: (documentIds: ReadonlySet<string>) => void,
  recordActivation: boolean,
): Promise<void> {
  if (openingDocsRef.current.has(documentId)) return;
  openingDocsRef.current.add(documentId);
  try {
    setOpeningDocs(new Set(openingDocsRef.current));
    if (recordActivation) recordSlidesOpened();
    await openSlidesDeck(open, copy, () => {
      void runOpenAttempt(open, documentId, copy, openingDocsRef, setOpeningDocs, false);
    });
  } finally {
    openingDocsRef.current.delete(documentId);
    setOpeningDocs(new Set(openingDocsRef.current));
  }
}

function useSlidesToolbarControls({ provider }: { provider: HocuspocusProvider }) {
  const documentId = useCommentDocumentId(provider);
  const { t } = useLingui();
  const previewCopy = useSlidePreviewCopy(provider);
  const visible = useBooleanFrontmatterField(provider, 'slides');
  const openingDocsRef = useRef(new Set<string>());
  const [openingDocs, setOpeningDocs] = useState<ReadonlySet<string>>(() => new Set());

  async function openAsSlides() {
    if (documentId === null) return;
    const slides = window.okDesktop?.slides;
    if (!slides?.openCloud) {
      if (window.okDesktop)
        toast.show({
          title: t`Update OpenKnowledge Desktop to keep working with this brain`,
          tone: 'error',
        });
      return;
    }
    await runOpenAttempt(
      () => slides.openCloud(documentId, previewCopy),
      documentId,
      {
        opening: t`Opening...`,
        openFailed: t`Couldn't open this document in Slidev.`,
        retry: t`Try again`,
      },
      openingDocsRef,
      setOpeningDocs,
      true,
    );
  }

  const renderControls = (menu: boolean) => {
    if (!visible || documentId === null) return null;
    if (menu)
      return (
        <DropdownMenuItem
          onClick={openAsSlides}
          aria-busy={openingDocs.has(documentId)}
          data-testid="slides-toolbar-action"
        >
          <Presentation aria-hidden="true" />
          <Trans>Open in Slidev</Trans>
        </DropdownMenuItem>
      );
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={openAsSlides}
              aria-label={t`Open in Slidev`}
              aria-busy={openingDocs.has(documentId)}
              data-testid="slides-toolbar-action"
            />
          }
        >
          <Presentation aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <Trans>Open in Slidev</Trans>
        </TooltipContent>
      </Tooltip>
    );
  };
  return { renderControls };
}

export interface SlidesToolbarState {
  renderControls: (menu: boolean) => ReactNode;
}

export function SlidesToolbarController({
  children,
  ...props
}: Parameters<typeof useSlidesToolbarControls>[0] & {
  children: (state: SlidesToolbarState) => ReactNode;
}) {
  return children(useSlidesToolbarControls(props));
}

export function SlidesToolbarControls({
  menu = false,
  ...props
}: Parameters<typeof useSlidesToolbarControls>[0] & { menu?: boolean }) {
  return useSlidesToolbarControls(props).renderControls(menu);
}
