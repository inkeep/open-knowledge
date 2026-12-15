import { Trans, useLingui } from '@lingui/react/macro';
import { renderEntityName } from '@/components/entity-name';
import { cn } from '@/lib/utils';

export function RaisedMark({ workspaceName }: { readonly workspaceName: string }) {
  const { t } = useLingui();
  return (
    <span
      role="img"
      aria-label={t`Everyone in ${workspaceName} can edit this brain`}
      className="size-1.5 shrink-0 rounded-full bg-warning"
    />
  );
}

export function ViewerHasNoEffectNote({
  id,
  workspaceName,
  marked,
  className,
}: {
  readonly id?: string;
  readonly workspaceName: string;
  readonly marked: boolean;
  readonly className?: string;
}) {
  return (
    <p id={id} className={cn('flex items-baseline gap-2 text-xs text-muted-foreground', className)}>
      {marked ? (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
      ) : null}
      <span>
        <Trans>
          Everyone in {renderEntityName(workspaceName)} can edit this brain, so Viewer has no effect
          right now.
        </Trans>
      </span>
    </p>
  );
}
