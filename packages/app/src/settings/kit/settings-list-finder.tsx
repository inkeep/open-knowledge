import { useLingui } from '@lingui/react/macro';
import { SearchIcon } from 'lucide-react';
import { createContext, type ReactNode, type Ref, use, useState } from 'react';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { SettingsEmpty } from './settings-empty';

interface ListFinder {
  readonly query: string;
  readonly search: (query: string) => void;
}

const ListFinderContext = createContext<ListFinder | null>(null);

function useListFinder(): ListFinder {
  const finder = use(ListFinderContext);
  if (finder === null) throw new Error('A list finder part renders inside a SettingsListFinder.');
  return finder;
}

export function SettingsListFinder({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const [query, search] = useState('');
  return (
    <ListFinderContext value={{ query, search }}>
      <div className={cn('flex flex-col gap-6', className)}>{children}</div>
    </ListFinderContext>
  );
}

export function SettingsListFinderBar({ children }: { readonly children: ReactNode }) {
  return <div className="flex items-center justify-between gap-3">{children}</div>;
}

export function SettingsListFinderSearch({
  label,
  className,
  ref,
}: {
  readonly label: string;
  readonly className?: string;
  readonly ref?: Ref<HTMLInputElement>;
}) {
  const { query, search } = useListFinder();
  return (
    <InputGroup className={className}>
      <InputGroupInput
        ref={ref}
        type="search"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => search(event.target.value)}
      />
      <InputGroupAddon>
        <SearchIcon aria-hidden="true" />
      </InputGroupAddon>
    </InputGroup>
  );
}

export function useSettingsListFinderQuery(): string {
  return useListFinder().query;
}

export function useSettingsListFinderMatch(): (...fields: readonly string[]) => boolean {
  const needle = useSettingsListFinderQuery().trim().toLowerCase();
  return (...fields) =>
    needle === '' || fields.some((field) => field.toLowerCase().includes(needle));
}

export function SettingsListFinderResults({
  found,
  emptyLabel,
  children,
}: {
  readonly found: boolean;
  readonly emptyLabel: string;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <>
      <p role="status" className="sr-only">
        {found ? '' : emptyLabel}
      </p>
      {found ? (
        children
      ) : (
        <SettingsEmpty
          aria-hidden
          icon={SearchIcon}
          title={emptyLabel}
          description={t`Try a different search.`}
        />
      )}
    </>
  );
}
