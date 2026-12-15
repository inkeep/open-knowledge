import { useLingui } from '@lingui/react/macro';
import { AtSign, Paperclip, Plus, SquareSlash } from 'lucide-react';
import { createContext, type ReactNode, type RefObject, use, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/base-tooltip';
import { openFilePicker } from '@/lib/file-picker';

const ComposerFocusActionContext = createContext<((action: () => void) => void) | null>(null);

function useComposerFocusAction(): (action: () => void) => void {
  const scheduleComposerFocusAction = use(ComposerFocusActionContext);
  if (scheduleComposerFocusAction === null) {
    throw new Error('Composer picker menu items must be rendered inside ComposerAddMenu');
  }
  return scheduleComposerFocusAction;
}

export function ComposerTooltipProvider({ children }: { children: ReactNode }): ReactNode {
  return (
    <TooltipProvider delay={400} timeout={300} disableHoverablePopup>
      {children}
    </TooltipProvider>
  );
}

export type ComposerAddMenuProps = {
  children: ReactNode;
  composerRef: RefObject<{ focus: () => void } | null>;
  testId: string;
} & (
  | {
      disabled?: never;
      disabledFocusTargetRef?: never;
    }
  | {
      disabled: boolean;
      disabledFocusTargetRef: RefObject<HTMLElement | null>;
    }
);

export function ComposerAddMenu({
  children,
  composerRef,
  disabled = false,
  disabledFocusTargetRef,
  testId,
}: ComposerAddMenuProps): ReactNode {
  const { t } = useLingui();
  const label = t`Add to prompt`;
  const composerFocusActionRef = useRef<(() => void) | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <ComposerFocusActionContext
      value={(action) => {
        composerFocusActionRef.current = action;
      }}
    >
      <DropdownMenu
        open={!disabled && open}
        onOpenChange={(nextOpen) => {
          if (disabled) return;
          if (nextOpen) composerFocusActionRef.current = null;
          setOpen(nextOpen);
        }}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="rounded-lg"
                    disabled={disabled}
                    aria-label={label}
                    data-testid={testId}
                  />
                }
              />
            }
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="top">{label}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          side="top"
          align="start"
          className="w-(--anchor-width) min-w-52"
          data-composer-portal=""
          finalFocus={() => {
            if (disabled) {
              composerFocusActionRef.current = null;
              setOpen(false);
              disabledFocusTargetRef?.current?.focus();
              return false;
            }
            const action = composerFocusActionRef.current;
            if (action === null) return true;
            composerFocusActionRef.current = null;
            composerRef.current?.focus();
            action();
            return false;
          }}
        >
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </ComposerFocusActionContext>
  );
}

export function ComposerFilesMenuItem({
  onFiles,
  attachmentMode = 'embedded',
}: {
  onFiles: (files: readonly File[]) => Promise<void> | void;
  attachmentMode?: 'embedded' | 'reference';
}): ReactNode {
  const { t } = useLingui();
  const scheduleComposerFocusAction = useComposerFocusAction();
  return (
    <DropdownMenuItem
      onClick={() => scheduleComposerFocusAction(() => openFilePicker({ multiple: true, onFiles }))}
    >
      <Paperclip className="size-3.5 text-muted-foreground" aria-hidden="true" />
      {attachmentMode === 'reference' ? (
        <span key="reference">
          {t`Attach files`}
          {t` · brain files as references`}
        </span>
      ) : (
        <span key="upload">{t`Attach files`}</span>
      )}
    </DropdownMenuItem>
  );
}

export function ComposerMentionMenuItem({ onSelect }: { onSelect: () => void }): ReactNode {
  const { t } = useLingui();
  const scheduleComposerFocusAction = useComposerFocusAction();
  return (
    <DropdownMenuItem onClick={() => scheduleComposerFocusAction(onSelect)}>
      <AtSign className="size-3.5 text-muted-foreground" aria-hidden="true" />
      <span>{t`Mention a page`}</span>
      <DropdownMenuShortcut aria-hidden="true">@</DropdownMenuShortcut>
    </DropdownMenuItem>
  );
}

export function ComposerCommandsMenuItem({ onSelect }: { onSelect: () => void }): ReactNode {
  const { t } = useLingui();
  const scheduleComposerFocusAction = useComposerFocusAction();
  return (
    <DropdownMenuItem onClick={() => scheduleComposerFocusAction(onSelect)}>
      <SquareSlash className="size-3.5 text-muted-foreground" aria-hidden="true" />
      <span>{t`Commands`}</span>
      <DropdownMenuShortcut aria-hidden="true">/</DropdownMenuShortcut>
    </DropdownMenuItem>
  );
}
