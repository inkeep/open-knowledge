import { useLingui } from '@lingui/react/macro';
import { TextSearch } from 'lucide-react';
import { useId, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import {
  getFullPageCmEntryForDoc,
  subscribeFullPageCmViewRegistry,
} from '@/editor/full-page-cm-views';
import type { FindEditorKind } from './find-editor-kind';

function subscribeEditingSurfaces(listener: () => void): () => void {
  const unsubscribeEditors = subscribeEditorRegistry(listener);
  const unsubscribeSources = subscribeFullPageCmViewRegistry(listener);
  return () => {
    unsubscribeEditors();
    unsubscribeSources();
  };
}

export function FindAction({
  documentPath,
  editorKind,
  isSourceMode,
  menu,
  menuOpening,
  offered,
  onFind,
}: {
  documentPath: string;
  editorKind: FindEditorKind;
  isSourceMode: boolean;
  menu: boolean;
  menuOpening: number | null;
  offered: boolean;
  onFind: () => void;
}) {
  const { t } = useLingui();
  const canOpen = useSyncExternalStore(
    subscribeEditingSurfaces,
    () =>
      isSourceMode || editorKind === 'text'
        ? getFullPageCmEntryForDoc(documentPath)?.commands != null
        : getEditorForDoc(documentPath) !== null,
    () => false,
  );
  const [choice, setChoice] = useState<{ opening: number; offered: boolean } | null>(null);
  const openingChoice =
    menuOpening === null
      ? null
      : choice?.opening === menuOpening
        ? choice
        : { opening: menuOpening, offered };
  if (openingChoice !== choice) setChoice(openingChoice);
  const reasonId = useId();
  if (!(openingChoice?.offered ?? offered)) return null;
  const label = t`Find and replace`;
  const reason = canOpen ? null : t`Loading editor`;
  if (menu)
    return (
      <DropdownMenuItem
        aria-label={label}
        aria-describedby={reason === null ? undefined : reasonId}
        label={label}
        disabled={!canOpen}
        className="[-webkit-app-region:no-drag]"
        onClick={() => queueMicrotask(onFind)}
      >
        <TextSearch aria-hidden="true" />
        <span className="flex flex-col">
          {label}
          {reason !== null && (
            <span id={reasonId} className="text-muted-foreground text-xs">
              {reason}
            </span>
          )}
        </span>
      </DropdownMenuItem>
    );
  return (
    <>
      <Tooltip disabled={canOpen}>
        <TooltipTrigger
          aria-describedby={reason === null ? undefined : reasonId}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={label}
              className="shrink-0 text-muted-foreground data-disabled:pointer-events-auto"
              disabled={!canOpen}
              focusableWhenDisabled
              onClick={onFind}
            />
          }
        >
          <TextSearch aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        {reason !== null && <TooltipContent side="bottom">{reason}</TooltipContent>}
      </Tooltip>
      {reason !== null && (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </>
  );
}
