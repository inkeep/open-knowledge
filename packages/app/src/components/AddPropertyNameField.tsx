import { useLingui } from '@lingui/react/macro';
import type { KeyboardEvent, RefObject } from 'react';
import { Input } from '@/components/ui/input';

export function AddPropertyNameField({
  rowId,
  value,
  inputRef,
  autoFocus,
  error,
  errorId,
  onChange,
  onCommit,
  onCancel,
}: {
  rowId: string;
  value: string;
  inputRef: RefObject<HTMLInputElement | null>;
  autoFocus: boolean;
  error: boolean;
  errorId?: string;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      onCommit();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
    }
  }

  return (
    <Input
      ref={inputRef}
      data-testid="add-property-name-input"
      data-key={rowId}
      type="text"
      value={value}
      autoFocus={autoFocus}
      placeholder={t`Property name`}
      aria-label={t`New property name`}
      aria-invalid={error ? true : undefined}
      aria-describedby={errorId}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={handleKeyDown}
      className="h-7 w-32 border-transparent bg-transparent px-2 text-sm shadow-none placeholder:text-muted-foreground/60 focus-visible:border-transparent focus-visible:bg-muted focus-visible:ring-0 rounded-sm @max-[26rem]/prow:w-auto @max-[26rem]/prow:flex-1"
    />
  );
}
