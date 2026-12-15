import { Trans, useLingui } from '@lingui/react/macro';
import { Settings } from 'lucide-react';
import { rankRows } from '@/components/command-palette-search';
import type {
  PaletteSearchableBrain,
  PaletteSettingsEntry,
} from '@/components/palette-brain-switch';
import { UserText } from '@/components/UserText';
import { CommandEmpty, CommandGroup, CommandItem } from '@/components/ui/command';

const SETTINGS_ROWS_SHOWN = 8;

export function rankPaletteSettings(entries: readonly PaletteSettingsEntry[], query: string) {
  if (query.trim() === '') return [];
  return rankRows(entries, query, (row) => ({ label: row.label, keywords: row.keywords })).slice(
    0,
    SETTINGS_ROWS_SHOWN,
  );
}

export function CommandPaletteSettingsGroup({
  rows,
  onOpen,
}: {
  rows: readonly PaletteSettingsEntry[];
  onOpen: (row: PaletteSettingsEntry) => void;
}) {
  const { t } = useLingui();
  if (rows.length === 0) return null;
  return (
    <CommandGroup heading={t`Settings`}>
      {rows.map((row) => (
        <CommandItem
          key={row.key}
          value={`setting ${row.key}`}
          onSelect={() => onOpen(row)}
          data-testid={`command-palette-setting-${row.key}`}
        >
          <Settings />
          <span className="truncate">{row.label}</span>
          <UserText className="ms-auto max-w-64 truncate text-muted-foreground text-xs">
            {row.place}
          </UserText>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

export function CommandPaletteBrainPickGroup({
  brains,
  query,
  onPick,
}: {
  brains: readonly PaletteSearchableBrain[];
  query: string;
  onPick: (brain: PaletteSearchableBrain) => void;
}) {
  const { t } = useLingui();
  const ranked = rankRows(brains, query, (row) => ({ label: row.name, keywords: [] }));
  return (
    <CommandGroup heading={t`Brains`}>
      {ranked.length === 0 ? (
        <CommandEmpty>
          <Trans>No brains match</Trans>
        </CommandEmpty>
      ) : null}
      {ranked.map(({ row }) => (
        <CommandItem
          key={row.key}
          value={`pick-brain ${row.key}`}
          onSelect={() => onPick(row)}
          data-testid={`command-palette-pick-brain-${row.key}`}
        >
          {row.icon}
          <UserText className="truncate">{row.name}</UserText>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}
