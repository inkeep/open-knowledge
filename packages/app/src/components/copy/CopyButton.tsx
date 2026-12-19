import { CopyStatus, CopyTrigger, type CopyTriggerLook } from './copy-trigger';
import { type CopyAction, type CopyText, useCopyAction } from './use-copy';

type CopyButtonFace =
  | {
      readonly face?: 'icon';
      readonly size?: 'icon-xs' | 'icon-sm';
      readonly glyph?: 'copy' | 'link';
    }
  | { readonly face: 'code-block' };

type CopyButtonSource =
  | { readonly text: CopyText; readonly action?: never }
  | { readonly action: CopyAction; readonly text?: never };

export type CopyButtonProps = {
  readonly label: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
} & CopyButtonFace &
  CopyButtonSource;

interface ButtonShape {
  readonly label: string;
  readonly look: CopyTriggerLook;
  readonly disabled: boolean | undefined;
  readonly disabledReason: string | undefined;
}

export function CopyButton(props: CopyButtonProps) {
  const shape: ButtonShape = {
    label: props.label,
    disabled: props.disabled,
    disabledReason: props.disabledReason,
    look:
      props.face === 'code-block'
        ? { kind: 'code-block' }
        : { kind: 'icon', size: props.size ?? 'icon-xs', glyph: props.glyph ?? 'copy' },
  };
  return props.action === undefined ? (
    <CopyTextButton text={props.text} shape={shape} />
  ) : (
    <CopyActionButton action={props.action} shape={shape} />
  );
}

function CopyTextButton({ text, shape }: { readonly text: CopyText; readonly shape: ButtonShape }) {
  const action = useCopyAction(text);
  return <CopyActionButton action={action} shape={shape} />;
}

function CopyActionButton({
  action,
  shape,
}: {
  readonly action: CopyAction;
  readonly shape: ButtonShape;
}) {
  return (
    <>
      <CopyTrigger
        label={shape.label}
        state={action.state}
        look={shape.look}
        onCopy={action.copy}
        disabled={shape.disabled}
        disabledReason={shape.disabledReason}
      />
      <CopyStatus state={action.state} note={action.selects ? 'spoken' : 'none'} />
    </>
  );
}
