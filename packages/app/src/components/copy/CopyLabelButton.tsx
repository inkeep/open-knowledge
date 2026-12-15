import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { useLingui } from '@lingui/react/macro';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { CopyGlyph, CopyStatus } from './copy-trigger';
import type { CopyAction } from './use-copy';

type CopyLabelButtonFace =
  | {
      readonly face?: 'button';
      readonly variant?: 'outline' | 'ghost' | 'outline-mono' | 'ghost-mono';
      readonly size?: 'xs' | 'sm' | 'default';
      readonly glyph?: 'copy' | 'link';
    }
  | { readonly face: 'inline-link' };

export type CopyLabelButtonProps = {
  readonly action: CopyAction;
  readonly label: string;
  readonly 'aria-label'?: string;
  readonly disabled?: boolean;
} & CopyLabelButtonFace;

export function CopyLabelWords({
  action,
  label,
}: {
  readonly action: CopyAction;
  readonly label: string;
}) {
  const { t } = useLingui();
  const { phase } = action.state;
  if (phase === 'failed') return <span>{t`Couldn't copy`}</span>;
  return (
    <span className="grid">
      <span className={cn('col-start-1 row-start-1', phase === 'copied' && 'invisible')}>
        {label}
      </span>
      <span className={cn('col-start-1 row-start-1', phase !== 'copied' && 'invisible')}>
        {t`Copied`}
      </span>
    </span>
  );
}

export function CopyLabelButton(props: CopyLabelButtonProps) {
  const { action, label } = props;
  const trigger = {
    'aria-label': props['aria-label'] ?? label,
    'data-copy-state': action.state.phase === 'idle' ? undefined : action.state.phase,
    disabled: props.disabled,
    onClick: action.copy,
  };
  return (
    <>
      {props.face === 'inline-link' ? (
        <ButtonPrimitive
          {...trigger}
          className="inline-flex items-center gap-1 text-xs underline hover:no-underline"
        >
          <CopyGlyph state={action.state} rest="none" />
          <CopyLabelWords action={action} label={label} />
        </ButtonPrimitive>
      ) : (
        <Button {...trigger} variant={props.variant ?? 'outline'} size={props.size ?? 'sm'}>
          <CopyGlyph state={action.state} rest={props.glyph ?? 'copy'} />
          <CopyLabelWords action={action} label={label} />
        </Button>
      )}
      <CopyStatus state={action.state} note={action.selects ? 'spoken' : 'none'} />
    </>
  );
}
