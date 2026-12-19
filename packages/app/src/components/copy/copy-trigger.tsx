import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { Trans, useLingui } from '@lingui/react/macro';
import { CheckIcon, CircleAlertIcon, CopyIcon, LinkIcon } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { formatShortcutBinding } from '@/lib/keyboard-shortcuts';
import { cn } from '@/lib/utils';
import type { CopyState } from './use-copy';

export type ManualCopyNote = 'none' | 'spoken' | 'line';

export type CopyTriggerLook =
  | {
      readonly kind: 'icon';
      readonly size: 'icon-xs' | 'icon-sm';
      readonly glyph: 'copy' | 'link';
      readonly glyphSize?: 'size-3.5' | 'size-4';
    }
  | { readonly kind: 'code-block' }
  | { readonly kind: 'content'; readonly content: ReactNode; readonly contentId: string };

const SYSTEM_COPY_SHORTCUT = { mac: '⌘ C', windowsLinux: 'Ctrl C' };
const GLYPH_ENTER = 'animate-in fade-in-0 zoom-in-75 motion-reduce:animate-none';

export function ManualCopyInstruction() {
  const shortcut = formatShortcutBinding(SYSTEM_COPY_SHORTCUT);
  return (
    <Trans>
      Couldn't copy. Select the text and press <Kbd>{shortcut}</Kbd> to copy it.
    </Trans>
  );
}

export function CopyGlyph({
  state,
  rest,
  size = 'size-3.5',
}: {
  readonly state: CopyState;
  readonly rest: 'copy' | 'link' | 'none';
  readonly size?: 'size-3.5' | 'size-4';
}) {
  switch (state.phase) {
    case 'idle':
      if (rest === 'none') return null;
      return rest === 'link' ? (
        <LinkIcon aria-hidden="true" className={size} />
      ) : (
        <CopyIcon aria-hidden="true" className={size} />
      );
    case 'copied':
      return (
        <CheckIcon
          key={state.attempt}
          aria-hidden="true"
          className={cn(size, 'text-success', GLYPH_ENTER)}
        />
      );
    case 'failed':
      return (
        <CircleAlertIcon
          key={state.attempt}
          aria-hidden="true"
          className={cn(size, 'text-destructive', GLYPH_ENTER)}
        />
      );
  }
}

export function TooltipWords({
  label,
  state,
}: {
  readonly label: string;
  readonly state: CopyState;
}) {
  const { t } = useLingui();
  switch (state.phase) {
    case 'idle':
      return label;
    case 'copied':
      return t`Copied`;
    case 'failed':
      return t`Couldn't copy`;
  }
}

export function CopyTrigger({
  label,
  state,
  look,
  onCopy,
  disabled,
  disabledReason,
  className,
}: {
  readonly label: string;
  readonly state: CopyState;
  readonly look: CopyTriggerLook;
  readonly onCopy: () => void;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly className?: string;
}) {
  const reasonId = useId();
  const explained = disabledReason !== undefined;
  const trigger = {
    'aria-label': label,
    'data-copy-state': state.phase === 'idle' ? undefined : state.phase,
    disabled: disabled || explained,
    focusableWhenDisabled: explained,
    onClick: onCopy,
  };
  return (
    <Tooltip>
      <TooltipTrigger
        aria-describedby={explained ? reasonId : undefined}
        delay={0}
        closeOnClick={false}
        render={
          look.kind === 'code-block' ? (
            <ButtonPrimitive {...trigger} className={cn('ok-codeblock-chrome-btn', className)} />
          ) : look.kind === 'content' ? (
            <Button {...trigger} variant="outline" className={className} />
          ) : (
            <Button
              {...trigger}
              variant="ghost"
              size={look.size}
              className={cn(
                'focus-visible:outline-hidden',
                explained && 'data-disabled:pointer-events-auto',
                className,
              )}
            />
          )
        }
      >
        <CopyGlyph
          state={state}
          rest={look.kind === 'icon' ? look.glyph : 'copy'}
          size={look.kind === 'icon' ? look.glyphSize : undefined}
        />
        {look.kind === 'content' ? <span id={look.contentId}>{look.content}</span> : null}
        {explained && (
          <span id={reasonId} hidden>
            {disabledReason}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent>
        {disabledReason ?? <TooltipWords label={label} state={state} />}
      </TooltipContent>
    </Tooltip>
  );
}

export function CopyStatus({
  state,
  note,
  showCopied = false,
}: {
  readonly state: CopyState;
  readonly note: ManualCopyNote;
  readonly showCopied?: boolean;
}) {
  const { t } = useLingui();
  const failureShown = state.phase === 'failed' && note === 'line';
  const successShown = state.phase === 'copied' && showCopied;
  return (
    <span
      role="status"
      className={
        failureShown || successShown
          ? cn('text-1sm leading-snug', failureShown ? 'text-destructive' : 'text-muted-foreground')
          : 'sr-only'
      }
    >
      {state.phase === 'idle' ? null : (
        <span key={state.attempt}>
          {state.phase === 'copied' ? (
            t`Copied`
          ) : note === 'none' ? (
            t`Couldn't copy`
          ) : (
            <ManualCopyInstruction />
          )}
        </span>
      )}
    </span>
  );
}
