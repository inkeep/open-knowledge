import type {
  SessionConfigOption,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import { cloneElement, Fragment, type ReactElement, type ReactNode } from 'react';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Switch } from '@/components/ui/base-switch';
import {
  configValueHint,
  resolveDefaultModelName,
  resolveDefaultOptionLabel,
} from '@/lib/acp/config-value-hints';

export type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>;

export function DescribedMenuItem({
  description,
  item,
  children,
}: {
  description: string | null | undefined;
  item: ReactElement<{ title?: string }>;
  children: ReactNode;
}): ReactNode {
  return cloneElement(item, description ? { title: description } : {}, children);
}

function currentSelectEntry(
  option: SelectConfigOption,
): { value: string; name: string } | undefined {
  for (const entry of option.options) {
    if ('value' in entry) {
      if (entry.value === option.currentValue) return entry;
      continue;
    }
    const current = entry.options.find((candidate) => candidate.value === option.currentValue);
    if (current !== undefined) return current;
  }
  return undefined;
}

function humanizeValueId(id: string): string {
  const spaced = id
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function selectOptionName(option: SelectConfigOption): string {
  return currentSelectEntry(option)?.name ?? humanizeValueId(option.currentValue);
}

export function selectOptionHeaderText(agentId: string, option: SelectConfigOption): string {
  const entry = currentSelectEntry(option);
  if (entry === undefined) return humanizeValueId(option.currentValue);
  return resolveDefaultModelName(agentId, option) ?? entry.name;
}

function selectOptionSummary(agentId: string, option: SelectConfigOption): string {
  const entry = currentSelectEntry(option);
  if (entry === undefined) return humanizeValueId(option.currentValue);
  return (
    configValueHint(agentId, option.id, entry.value) ??
    resolveDefaultOptionLabel(agentId, option) ??
    entry.name
  );
}

export function hasSelectValues(option: SelectConfigOption): boolean {
  return option.options.some((entry) => ('value' in entry ? true : entry.options.length > 0));
}

export function isShowableConfigOption(option: SessionConfigOption): boolean {
  return option.type === 'boolean' || hasSelectValues(option);
}

export function flattenSelectValues(
  option: Pick<SelectConfigOption, 'options'>,
): Array<{ id: string; name: string }> {
  const flat: Array<{ id: string; name: string }> = [];
  for (const entry of option.options) {
    if ('value' in entry) flat.push({ id: entry.value, name: entry.name });
    else for (const grouped of entry.options) flat.push({ id: grouped.value, name: grouped.name });
  }
  return flat;
}

interface ModeSurface {
  configId: string | null;
  currentId: string;
  currentName: string;
  values: ReadonlyArray<{ id: string; name: string }>;
}

export function deriveModeSurface(
  info: Pick<ThreadInfo, 'configOptions' | 'modes'>,
): ModeSurface | null {
  const modeOption = (info.configOptions ?? []).find(
    (option): option is SelectConfigOption =>
      option.type === 'select' && option.category === 'mode' && hasSelectValues(option),
  );
  if (modeOption !== undefined) {
    return {
      configId: modeOption.id,
      currentId: modeOption.currentValue,
      currentName: selectOptionName(modeOption),
      values: flattenSelectValues(modeOption),
    };
  }
  const modes = info.modes;
  if (modes != null && modes.availableModes.length > 1) {
    return {
      configId: null,
      currentId: modes.currentModeId,
      currentName:
        modes.availableModes.find((mode) => mode.id === modes.currentModeId)?.name ??
        humanizeValueId(modes.currentModeId),
      values: modes.availableModes.map((mode) => ({ id: mode.id, name: mode.name })),
    };
  }
  return null;
}

export function ConfigSelectSub({
  agentId,
  option,
  onSelect,
  disabled,
}: {
  agentId: string;
  option: SelectConfigOption;
  onSelect: (valueId: string) => void;
  disabled?: boolean;
}): ReactNode {
  const withHint = <E extends { value: string; name: string; description?: string | null }>(
    entry: E,
  ): E =>
    entry.description
      ? entry
      : { ...entry, description: configValueHint(agentId, option.id, entry.value) ?? undefined };
  const entries: ReadonlyArray<(typeof option.options)[number]> = option.options;
  const flat = entries.filter(
    (entry): entry is Extract<(typeof entries)[number], { value: string }> => 'value' in entry,
  );
  const groups = entries.filter(
    (entry): entry is Extract<(typeof entries)[number], { group: string }> => 'group' in entry,
  );
  return (
    <DropdownMenuSub>
      <DescribedMenuItem
        description={option.description}
        item={
          <DropdownMenuSubTrigger
            className="gap-2"
            disabled={disabled}
            data-testid={`agent-thread-config-${option.id}`}
          />
        }
      >
        <span className="min-w-0 truncate" title={option.description ? undefined : option.name}>
          {option.name}
        </span>
        <span
          className="min-w-16 flex-1 truncate text-end text-1sm text-muted-foreground"
          title={option.description ? undefined : selectOptionSummary(agentId, option)}
        >
          {selectOptionSummary(agentId, option)}
        </span>
      </DescribedMenuItem>
      <DropdownMenuSubContent className="max-h-[min(22rem,var(--available-height))] max-w-72 overscroll-contain">
        <DropdownMenuRadioGroup
          value={option.currentValue}
          onValueChange={onSelect}
          disabled={disabled}
        >
          <DropdownMenuLabel>{option.name}</DropdownMenuLabel>
          {flat.map((entry) => (
            <ConfigRadioItem key={entry.value} entry={withHint(entry)} />
          ))}
          {groups.map((group) =>
            group.name !== option.name ? (
              <DropdownMenuGroup key={group.group}>
                <DropdownMenuLabel className="font-normal text-muted-foreground">
                  {group.name}
                </DropdownMenuLabel>
                {group.options.map((entry) => (
                  <ConfigRadioItem key={entry.value} entry={withHint(entry)} />
                ))}
              </DropdownMenuGroup>
            ) : (
              <Fragment key={group.group}>
                {group.options.map((entry) => (
                  <ConfigRadioItem key={entry.value} entry={withHint(entry)} />
                ))}
              </Fragment>
            ),
          )}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function ConfigRadioItem({
  entry,
}: {
  entry: { value: string; name: string; description?: string | null };
}): ReactNode {
  return (
    <DescribedMenuItem
      description={entry.description}
      item={
        <DropdownMenuRadioItem
          value={entry.value}
          closeOnClick
          data-testid={`agent-thread-config-option-${entry.value}`}
        />
      }
    >
      <span className="min-w-0 wrap-anywhere">{entry.name}</span>
    </DescribedMenuItem>
  );
}

export function ConfigBooleanItem({
  option,
  onCheckedChange,
  disabled,
}: {
  option: Extract<SessionConfigOption, { type: 'boolean' }>;
  onCheckedChange: (value: boolean) => void;
  disabled?: boolean;
}): ReactNode {
  return (
    <DescribedMenuItem
      description={option.description}
      item={
        <DropdownMenuCheckboxItem
          checked={option.currentValue}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
          className="justify-between gap-4 pe-2 [&_[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden"
          data-testid={`agent-thread-config-${option.id}`}
        />
      }
    >
      <span className="min-w-0 truncate">{option.name}</span>
      <Switch
        checked={option.currentValue}
        size="sm"
        aria-hidden="true"
        tabIndex={-1}
        className="pointer-events-none"
      />
    </DescribedMenuItem>
  );
}

export function ConfigOptionRows({
  agentId,
  options,
  legacyModes,
  onSelectOption,
  onSelectMode,
  disabled,
}: {
  agentId: string;
  options: readonly SessionConfigOption[];
  legacyModes: Pick<ModeSurface, 'currentId' | 'values'> | null;
  onSelectOption: (option: SessionConfigOption, value: string | boolean) => void;
  onSelectMode: (modeId: string) => void;
  disabled?: boolean;
}): ReactNode {
  const { t } = useLingui();
  return (
    <>
      {options.map((option) =>
        option.type === 'select' ? (
          <ConfigSelectSub
            key={option.id}
            agentId={agentId}
            option={option}
            onSelect={(value) => onSelectOption(option, value)}
            disabled={disabled}
          />
        ) : (
          <ConfigBooleanItem
            key={option.id}
            option={option}
            onCheckedChange={(value) => onSelectOption(option, value)}
            disabled={disabled}
          />
        ),
      )}
      {legacyModes !== null ? (
        <ConfigSelectSub
          agentId={agentId}
          option={{
            id: 'legacy-mode',
            name: t`Agent mode`,
            category: 'mode',
            type: 'select',
            currentValue: legacyModes.currentId,
            options: legacyModes.values.map((mode) => ({ value: mode.id, name: mode.name })),
          }}
          onSelect={onSelectMode}
          disabled={disabled}
        />
      ) : null}
    </>
  );
}
