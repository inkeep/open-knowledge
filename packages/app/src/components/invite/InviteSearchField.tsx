import type { ComboboxRootActions } from '@base-ui/react/combobox';
import { type ReactNode, type Ref, useLayoutEffect, useRef } from 'react';
import { handleChipsInputKey, handleChipsInputPaste } from '@/components/chips-input-keys';
import {
  Combobox,
  ComboboxChipsFrame,
  ComboboxChipsInput,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxStatus,
  useComboboxAnchor,
} from '@/components/ui/combobox';

export interface InviteSearchGroup<Item> {
  readonly value: string;
  readonly label: string | null;
  readonly items: readonly Item[];
}

export function InviteSearchField<Item>({
  id,
  inputRef,
  placeholder,
  groups,
  query,
  onQueryChange,
  open,
  onOpenChange,
  pick,
  commitTyped,
  keepsTyped,
  submit,
  keyOf,
  labelOf,
  disabledOf,
  renderItem,
  topNote,
  footer,
  empty,
  disabled,
}: {
  readonly id: string;
  readonly inputRef: Ref<HTMLInputElement>;
  readonly placeholder: string;
  readonly groups: readonly InviteSearchGroup<Item>[];
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly pick: (item: Item) => void;
  readonly commitTyped: (text: string) => boolean;
  readonly keepsTyped: (text: string) => boolean;
  readonly submit: () => void;
  readonly keyOf: (item: Item) => string;
  readonly labelOf: (item: Item) => string;
  readonly disabledOf: (item: Item) => boolean;
  readonly renderItem: (item: Item) => ReactNode;
  readonly topNote: ReactNode;
  readonly footer: ReactNode;
  readonly empty: ReactNode;
  readonly disabled: boolean;
}) {
  const anchor = useComboboxAnchor();
  const highlighted = useRef<Item | undefined>(undefined);
  const comboboxActions = useRef<ComboboxRootActions>(null);

  useLayoutEffect(() => {
    if (!open) {
      comboboxActions.current?.unmount();
    }
  }, [open]);

  return (
    <Combobox<Item, true>
      multiple
      autoHighlight
      filter={null}
      items={groups.map((group) => ({ ...group, items: [...group.items] }))}
      value={[]}
      inputValue={query}
      itemToStringLabel={labelOf}
      isItemEqualToValue={(item: Item, value: Item) => keyOf(item) === keyOf(value)}
      onValueChange={(next: Item[]) => {
        for (const item of next) pick(item);
      }}
      onInputValueChange={(next, details) => {
        if (details.reason === 'input-clear' && keepsTyped(query)) return;
        onQueryChange(next);
      }}
      onItemHighlighted={(item: Item | undefined) => {
        highlighted.current = item;
      }}
      open={open}
      onOpenChange={onOpenChange}
      actionsRef={comboboxActions}
      disabled={disabled}
    >
      <ComboboxChipsFrame ref={anchor} className="flex h-9 items-center px-2.5">
        <ComboboxChipsInput
          ref={inputRef}
          data-bug-report-draft=""
          id={id}
          placeholder={placeholder}
          className="h-full bg-transparent text-sm"
          onFocus={() => onOpenChange(true)}
          onKeyDown={(event) =>
            handleChipsInputKey(event, query, commitTyped, () => {
              if (open && highlighted.current !== undefined) return;
              if (query.includes('@')) {
                commitTyped(query);
                return;
              }
              if (query.trim() === '' && !open) submit();
            })
          }
          onPaste={(event) => handleChipsInputPaste(event, query, commitTyped)}
        />
      </ComboboxChipsFrame>
      <ComboboxContent anchor={anchor} hidden={!open}>
        <ComboboxStatus className="border-b px-3 py-2 text-1sm text-muted-foreground empty:border-0 empty:p-0">
          {topNote}
        </ComboboxStatus>
        {empty === null ? null : <ComboboxEmpty>{empty}</ComboboxEmpty>}
        <ComboboxList>
          {(group: InviteSearchGroup<Item>) => (
            <ComboboxGroup key={group.value} items={[...group.items]}>
              {group.label === null ? null : <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>}
              <ComboboxCollection>
                {(item: Item) => (
                  <ComboboxItem
                    key={keyOf(item)}
                    value={item}
                    disabled={disabledOf(item)}
                    className="min-h-11 gap-2.5 px-2"
                  >
                    {renderItem(item)}
                  </ComboboxItem>
                )}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
        <ComboboxStatus className="border-t px-3 py-2 text-1sm text-muted-foreground empty:border-0 empty:p-0">
          {footer}
        </ComboboxStatus>
      </ComboboxContent>
    </Combobox>
  );
}
