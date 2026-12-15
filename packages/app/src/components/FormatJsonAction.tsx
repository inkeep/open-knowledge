import type { HocuspocusProvider } from '@hocuspocus/provider';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { Trans, useLingui } from '@lingui/react/macro';
import { Braces } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useDocumentAccess } from '@/editor/document-access';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { toast } from '@/lib/toast';
import { useDocumentEditorKind } from './use-document-editor-kind';

export function FormatJsonAction({
  docName,
  provider,
  menu,
  onFormatted,
}: {
  docName: string;
  provider: HocuspocusProvider;
  menu: boolean;
  onFormatted?: (editor: HTMLElement) => void;
}) {
  const { t } = useLingui();
  const editorKind = useDocumentEditorKind(docName);
  const { canEdit } = useDocumentAccess(provider);
  if (editorKind !== 'text' || extensionOf(docName) !== 'json' || !canEdit) return null;
  const format = () => {
    const entry = getFullPageCmEntryForDoc(docName);
    if (!entry?.commands) return;
    if (entry.commands.formatJson(entry.view) === 'invalid') {
      toast.show({
        title: t`This file isn't valid JSON, so it can't be formatted.`,
        tone: 'error',
      });
    } else {
      onFormatted?.(entry.view.contentDOM);
    }
  };
  if (menu)
    return (
      <DropdownMenuItem onClick={format}>
        <Braces aria-hidden="true" />
        <Trans>Format JSON</Trans>
      </DropdownMenuItem>
    );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t`Format JSON`}
            className="shrink-0 text-muted-foreground"
            onClick={format}
          />
        }
      >
        <Braces aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipContent>
        <Trans>Format JSON</Trans>
      </TooltipContent>
    </Tooltip>
  );
}
