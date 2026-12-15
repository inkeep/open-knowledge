import {
  BASE16_SLOT_ROLES,
  BASE16_SLOTS,
  type Base16Scheme,
  type Base16Slot,
} from '@inkeep/openknowledge-core/theme/base16';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { useCopyAction } from '@/components/copy/use-copy';
import { Button } from '@/components/ui/base-button';
import { Label } from '@/components/ui/base-label';
import { FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { isHexColor } from '@/lib/color-themes';
import { cn } from '@/lib/utils';

export function ColorWorkbench({
  idPrefix = 'custom-theme',
  scheme,
  selectedSlot,
  onSelectSlot,
  onPick,
  commit,
  colorsLabel,
  selectLabel,
  colorLabel,
  hexLabel,
  copyLabel,
  invalidHint,
  onSlotFocus,
}: {
  idPrefix?: string;
  scheme: Base16Scheme;
  selectedSlot: Base16Slot;
  onSelectSlot: (slot: Base16Slot) => void;
  onPick: (slot: Base16Slot, value: string) => void;
  commit: (slot: Base16Slot, value: string) => void;
  colorsLabel: string;
  selectLabel: (slot: Base16Slot) => string;
  colorLabel: (slot: Base16Slot) => string;
  hexLabel: (slot: Base16Slot) => string;
  copyLabel: string;
  invalidHint: string;
  onSlotFocus: (slot: Base16Slot | null) => void;
}) {
  const value = scheme.palette[selectedSlot];
  const valid = isHexColor(value);
  const spotlight = {
    onMouseEnter: () => onSlotFocus(selectedSlot),
    onMouseLeave: () => onSlotFocus(null),
    onFocus: () => onSlotFocus(selectedSlot),
  };

  return (
    <div className="space-y-3">
      <fieldset
        aria-label={colorsLabel}
        className="grid min-w-0 grid-cols-4 gap-2 border-0 p-0 md:grid-cols-8"
      >
        {BASE16_SLOTS.map((slot) => {
          const slotValue = scheme.palette[slot];
          const slotValid = isHexColor(slotValue);
          const selected = slot === selectedSlot;
          return (
            <Button
              key={slot}
              type="button"
              variant="ghost"
              aria-label={selectLabel(slot)}
              aria-pressed={selected}
              onClick={() => onSelectSlot(slot)}
              onMouseEnter={() => onSlotFocus(slot)}
              onMouseLeave={() => onSlotFocus(null)}
              onFocus={() => onSlotFocus(slot)}
              onBlur={() => onSlotFocus(null)}
              className="h-auto min-w-0 flex-col gap-1.5 rounded-md p-1 text-muted-foreground hover:bg-transparent hover:text-foreground"
            >
              <span
                aria-hidden
                className={cn(
                  'aspect-[4/3] w-full rounded-lg border border-border/70 shadow-sm transition-[box-shadow,border-color,transform]',
                  selected &&
                    'border-foreground ring-2 ring-foreground ring-offset-2 ring-offset-background',
                  !slotValid && 'border-destructive bg-destructive/10',
                )}
                style={{ backgroundColor: slotValid ? slotValue : undefined }}
              />
              <span aria-hidden className="font-mono text-xs uppercase">
                {slot.slice(4)}
              </span>
              <span className="sr-only">{BASE16_SLOT_ROLES[slot]}</span>
            </Button>
          );
        })}
      </fieldset>

      <div className="flex flex-col gap-3 rounded-lg border bg-card p-3 sm:flex-row sm:items-center">
        <Input
          type="color"
          aria-label={colorLabel(selectedSlot)}
          value={valid ? value : '#000000'}
          onChange={(event) => onPick(selectedSlot, event.target.value)}
          onBlur={(event) => {
            onSlotFocus(null);
            commit(selectedSlot, event.target.value);
          }}
          {...spotlight}
          className="h-16 w-24 shrink-0 cursor-pointer rounded-lg p-1"
        />
        <div className="min-w-0 flex-1">
          <Label htmlFor={`${idPrefix}-hex-${selectedSlot}`} className="block">
            <span className="font-mono text-base">{selectedSlot}</span>
            <span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">
              {BASE16_SLOT_ROLES[selectedSlot]}
            </span>
          </Label>
        </div>
        <div className="relative flex shrink-0 items-center gap-2">
          <Input
            id={`${idPrefix}-hex-${selectedSlot}`}
            value={value}
            spellCheck={false}
            aria-label={hexLabel(selectedSlot)}
            aria-invalid={!valid}
            aria-describedby={!valid ? `${idPrefix}-hex-error-${selectedSlot}` : undefined}
            onChange={(event) => onPick(selectedSlot, event.target.value)}
            onBlur={(event) => {
              onSlotFocus(null);
              commit(selectedSlot, event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commit(selectedSlot, (event.target as HTMLInputElement).value);
              }
            }}
            {...spotlight}
            className="w-28 font-mono uppercase"
          />
          <ColorCopyButton
            key={selectedSlot}
            value={value}
            valueId={`${idPrefix}-hex-${selectedSlot}`}
            label={copyLabel}
            disabled={!valid}
          />
          {!valid ? (
            <FieldError
              id={`${idPrefix}-hex-error-${selectedSlot}`}
              className="absolute top-full end-0 mt-1 whitespace-nowrap text-xs leading-tight"
              data-testid={`${idPrefix}-hex-error-${selectedSlot}`}
            >
              {invalidHint}
            </FieldError>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ColorCopyButton({
  value,
  valueId,
  label,
  disabled,
}: {
  value: string;
  valueId: string;
  label: string;
  disabled: boolean;
}) {
  const action = useCopyAction(value, { valueId });
  return (
    <>
      <CopyLabelButton action={action} label={label} size="default" disabled={disabled} />
      {disabled ? null : (
        <div className="absolute top-full end-0 mt-1 whitespace-nowrap">
          <CopyFailureLine action={action} />
        </div>
      )}
    </>
  );
}
