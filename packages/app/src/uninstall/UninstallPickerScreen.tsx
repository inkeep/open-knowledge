import type { UninstallBrainRow } from '@inkeep/openknowledge-core/uninstall-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useState } from 'react';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import { Label } from '@/components/ui/base-label';

type BrainStatus = 'active' | 'recent';

interface UninstallPickerScreenProps {
  brains: readonly UninstallBrainRow[];
  onConfirm: (selectedIndexes: number[]) => void;
  onCancel: () => void;
}

function brainStatus(brain: UninstallBrainRow): BrainStatus | null {
  if (brain.open || brain.running) return 'active';
  if (brain.recent) return 'recent';
  return null;
}

function brainDisplayName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}

function BrainStatusBadge({ status }: { status: BrainStatus }) {
  const { t } = useLingui();
  const labels: Record<BrainStatus, string> = {
    active: t`active`,
    recent: t`recent`,
  };
  return (
    <Badge variant="secondary" className="text-muted-foreground">
      {labels[status]}
    </Badge>
  );
}

function BrainRow({
  brain,
  checked,
  onCheckedChange,
}: {
  brain: UninstallBrainRow;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useLingui();
  const checkboxId = useId();
  const status = brainStatus(brain);

  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5 border-border/60 border-b px-3 py-2.5 last:border-b-0 hover:bg-accent/40 max-sm:grid-cols-[auto_minmax(0,1fr)]">
      <Checkbox
        id={checkboxId}
        className="mt-0.5"
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-label={t`Remove OpenKnowledge from ${brain.path}`}
      />
      <Label htmlFor={checkboxId} className="min-w-0 flex-col items-start gap-0.5 font-normal">
        <span className="w-full truncate font-medium text-sm">{brainDisplayName(brain.path)}</span>
        <span className="w-full select-text break-words text-muted-foreground text-xs">
          {brain.path}
        </span>
      </Label>
      {status !== null && (
        <div className="flex justify-end max-sm:col-start-2 max-sm:justify-start">
          <BrainStatusBadge status={status} />
        </div>
      )}
    </div>
  );
}

export function UninstallPickerScreen({ brains, onConfirm, onCancel }: UninstallPickerScreenProps) {
  const { t } = useLingui();
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set());
  const titleId = useId();
  const descriptionId = useId();
  const selectAllId = useId();

  const allSelected = brains.length > 0 && selected.size === brains.length;
  const selectAllState: boolean | 'indeterminate' = allSelected
    ? true
    : selected.size > 0
      ? 'indeterminate'
      : false;
  const setAllSelected = (next: boolean) =>
    setSelected(next ? new Set(brains.map((_, index) => index)) : new Set());

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCancel();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        setSelected(new Set(brains.map((_, index) => index)));
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onCancel, brains]);

  return (
    <div
      role="dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      className="flex h-dvh flex-col overflow-hidden bg-background text-foreground"
    >
      <header className="shrink-0 px-6 pt-5 pb-3.5 space-y-4">
        <h1 id={titleId} className="font-medium leading-none text-base">
          <Trans>Uninstall OpenKnowledge?</Trans>
        </h1>
        <p id={descriptionId} className="text-sm text-muted-foreground">
          <Trans>
            This removes OpenKnowledge’s settings and integrations from your Mac and any brains you
            select below, but keeps your markdown content, SQLite brains and authored skills.
          </Trans>
        </p>
      </header>

      <section
        aria-label={t`Detected OpenKnowledge brains`}
        className="flex min-h-0 flex-1 flex-col px-6 py-3.5"
      >
        {brains.length === 0 ? (
          <div className="rounded-lg border border-border p-4">
            <p className="text-muted-foreground text-sm">
              <Trans>No active or recent OpenKnowledge brains were found.</Trans>
            </p>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
            <div className="flex shrink-0 items-center gap-2.5 border-border border-b px-3 py-2.5 bg-muted/30">
              <Checkbox
                id={selectAllId}
                checked={selectAllState === true}
                indeterminate={selectAllState === 'indeterminate'}
                onCheckedChange={(next) => setAllSelected(next)}
              />
              <Label htmlFor={selectAllId} className="flex-1 font-medium text-sm">
                <Trans>Select all</Trans>
              </Label>
              <span
                role="status"
                aria-label={t`${selected.size} of ${brains.length} brains selected`}
                className="text-muted-foreground text-xs tabular-nums"
              >
                {selected.size} / {brains.length}
              </span>
            </div>
            <div className="subtle-scrollbar min-h-0 flex-1 overflow-y-scroll [scrollbar-gutter:stable]">
              {brains.map((brain, index) => (
                <BrainRow
                  key={brain.path}
                  brain={brain}
                  checked={selected.has(index)}
                  onCheckedChange={(next) => {
                    setSelected((prev) => {
                      const updated = new Set(prev);
                      if (next) updated.add(index);
                      else updated.delete(index);
                      return updated;
                    });
                  }}
                />
              ))}
            </div>
          </div>
        )}
      </section>

      <footer className="flex items-center justify-end gap-2.5 border-border border-t bg-muted/50 px-6 pt-3.5 pb-4">
        <Button type="button" variant="outline-mono" autoFocus onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          type="button"
          variant="destructive"
          onClick={() => onConfirm([...selected].sort((left, right) => left - right))}
        >
          <Trans>Uninstall OpenKnowledge</Trans>
        </Button>
      </footer>
    </div>
  );
}
