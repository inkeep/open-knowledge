import type { ListedBrain } from '@inkeep/openknowledge-core/public-api';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQueries } from '@tanstack/react-query';
import { ChevronDownIcon, PlusIcon, SearchIcon } from 'lucide-react';
import { useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { TextLinkButton } from '@/components/ui/text-link';
import { brainMembersReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { INVITED_BRAIN_ROLES, type InvitedBrainRole } from '@/lib/data/workspace-actions';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';

function useInviteRoleLabel(): (role: InvitedBrainRole | null) => string {
  const { t } = useLingui();
  const roleLabel = useBrainRoleLabel();
  return (role) => (role === null ? t`No access` : roleLabel(role));
}

const NO_ACCESS = 'none';
type BrainAccessChoice = InvitedBrainRole | typeof NO_ACCESS;

const PEOPLE_COUNT_FRESH_MS = 60_000;

export type BrainChoices =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly retry: () => void }
  | {
      readonly kind: 'ready';
      readonly shareable: readonly ListedBrain[];
      readonly openToEveryone: readonly ListedBrain[];
    };

export function BrainAccessPicker({
  email,
  workspaceName,
  describedBy,
  chosen,
  choices,
  host,
  accountId,
  disabled,
  choose,
}: {
  readonly email: string;
  readonly workspaceName: string;
  readonly describedBy: string;
  readonly chosen: ReadonlyMap<string, InvitedBrainRole>;
  readonly choices: BrainChoices;
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly disabled: boolean;
  readonly choose: (brainId: string, role: InvitedBrainRole | null) => void;
}) {
  const { t } = useLingui();
  const roleLabel = useInviteRoleLabel();
  const [open, setOpen] = useState(false);
  const shareable = choices.kind === 'ready' ? choices.shareable : [];
  const count = [...chosen.keys()].filter((brainId) =>
    shareable.some((brain) => brain.id === brainId),
  ).length;
  const chosenBrains = shareable.flatMap((brain) => {
    const role = chosen.get(brain.id);
    return role === undefined ? [] : [{ name: brain.name, role }];
  });
  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="-ms-2"
      aria-describedby={describedBy}
      disabled={disabled}
    />
  );
  const label =
    count === 0 ? (
      <>
        <PlusIcon aria-hidden="true" />
        <Trans>Add to brains</Trans>
      </>
    ) : (
      <>
        <Plural value={count} one="Added to # brain" other="Added to # brains" />
        <ChevronDownIcon aria-hidden="true" />
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger disabled={count === 0} render={<PopoverTrigger render={trigger} />}>
          {label}
        </TooltipTrigger>
        {count === 0 ? null : (
          <TooltipContent>
            <span className="flex flex-col items-start gap-0.5">
              {chosenBrains.map((brain) => (
                <span key={brain.name}>
                  <span translate="no">{brain.name}</span> · {roleLabel(brain.role)}
                </span>
              ))}
            </span>
          </TooltipContent>
        )}
      </Tooltip>
      <PopoverContent aria-label={t`Brains for ${email}`} align="start" className="w-96 gap-0 p-0">
        {open ? (
          choices.kind === 'ready' ? (
            <BrainAccessList
              workspaceName={workspaceName}
              chosen={chosen}
              shareable={choices.shareable}
              openToEveryone={choices.openToEveryone}
              host={host}
              accountId={accountId}
              count={count}
              choose={choose}
              done={() => setOpen(false)}
            />
          ) : (
            <BrainListUnavailable choices={choices} done={() => setOpen(false)} />
          )
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function BrainAccessList({
  workspaceName,
  chosen,
  shareable,
  openToEveryone,
  host,
  accountId,
  count,
  choose,
  done,
}: {
  readonly workspaceName: string;
  readonly chosen: ReadonlyMap<string, InvitedBrainRole>;
  readonly shareable: readonly ListedBrain[];
  readonly openToEveryone: readonly ListedBrain[];
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly count: number;
  readonly choose: (brainId: string, role: InvitedBrainRole | null) => void;
  readonly done: () => void;
}) {
  const { t } = useLingui();
  const roleLabel = useInviteRoleLabel();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = (brain: ListedBrain) => brain.name.toLowerCase().includes(needle);
  const shown = shareable.filter(matches);
  const shownOpen = openToEveryone.filter(matches);
  const rosters = useQueries({
    queries: shown.map((brain) => ({
      ...brainMembersReadOptions(async () => host, { accountId, brainId: brain.id }),
      staleTime: PEOPLE_COUNT_FRESH_MS,
    })),
  });
  return (
    <>
      <InputGroup variant="popup-search">
        <InputGroupInput
          type="search"
          aria-label={t`Search brains`}
          placeholder={t`Search brains`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <InputGroupAddon>
          <SearchIcon aria-hidden="true" />
        </InputGroupAddon>
      </InputGroup>
      <div className="subtle-scrollbar max-h-80 overflow-y-auto p-1">
        {shown.length > 0 ? (
          <fieldset>
            <legend className="px-2 pt-2 pb-1 text-1sm text-muted-foreground">
              <Trans>Pick a role to add them</Trans>
            </legend>
            {shown.map((brain, index) => {
              const people = rosters[index]?.data?.items.length;
              const role = chosen.get(brain.id) ?? null;
              return (
                <div key={brain.id} className="flex items-center gap-3 rounded-md px-2 py-1.5">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm" translate="no">
                      {brain.name}
                    </span>
                    <span className="min-h-[1lh] text-1sm text-muted-foreground">
                      {people === undefined ? null : (
                        <span>
                          <Plural value={people} one="# person" other="# people" />
                        </span>
                      )}
                    </span>
                  </span>
                  <Select<BrainAccessChoice>
                    value={role ?? NO_ACCESS}
                    onValueChange={(next) => {
                      if (next === null) return;
                      choose(brain.id, next === NO_ACCESS ? null : next);
                    }}
                  >
                    <SelectTrigger
                      aria-label={t`Access to ${brain.name}`}
                      className="h-7 w-auto min-w-24"
                    >
                      <SelectValue>
                        <span className={role === null ? 'text-muted-foreground' : undefined}>
                          {roleLabel(role)}
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="end">
                      <SelectItem value={NO_ACCESS}>{roleLabel(null)}</SelectItem>
                      {INVITED_BRAIN_ROLES.map((choice) => (
                        <SelectItem key={choice} value={choice}>
                          {roleLabel(choice)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              );
            })}
          </fieldset>
        ) : null}
        {shownOpen.length > 0 ? (
          <fieldset className="border-t first:border-t-0">
            <legend className="float-left w-full px-2 pt-2 pb-1 text-1sm text-muted-foreground">
              <Trans>Open to everyone in {renderEntityName(workspaceName)}</Trans>
            </legend>
            {shownOpen.map((brain) => (
              <div key={brain.id} className="flex flex-col px-2 py-1.5">
                <span className="truncate text-sm" translate="no">
                  {brain.name}
                </span>
                <span className="text-1sm text-muted-foreground">
                  <Trans>They'll have access when they join</Trans>
                </span>
              </div>
            ))}
          </fieldset>
        ) : null}
        {shown.length === 0 && shownOpen.length === 0 ? (
          <p className="px-2 py-3 text-center text-sm text-muted-foreground">
            {needle === '' ? (
              <Trans>There are no brains you can add people to.</Trans>
            ) : (
              <Trans>No brains match.</Trans>
            )}
          </p>
        ) : null}
      </div>
      <div className="flex items-center justify-end gap-3 border-t p-2">
        {count > 0 ? (
          <span className="text-1sm text-muted-foreground">
            <Plural value={count} one="Added to # brain" other="Added to # brains" />
          </span>
        ) : null}
        <Button type="button" variant="outline" size="sm" onClick={done}>
          <Trans>Done</Trans>
        </Button>
      </div>
    </>
  );
}

function BrainListUnavailable({
  choices,
  done,
}: {
  readonly choices: Exclude<BrainChoices, { readonly kind: 'ready' }>;
  readonly done: () => void;
}) {
  return (
    <>
      <div className="p-3">
        {choices.kind === 'failed' ? (
          <div role="alert" className="flex items-center gap-3 text-sm text-muted-foreground">
            <Trans>Couldn't load the brains.</Trans>
            <Button type="button" variant="outline" size="sm" onClick={choices.retry}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner aria-hidden="true" className="size-4" />
            <Trans>Loading</Trans>
          </p>
        )}
      </div>
      <div className="flex items-center justify-end border-t p-2">
        <Button type="button" variant="outline" size="sm" onClick={done}>
          <Trans>Done</Trans>
        </Button>
      </div>
    </>
  );
}

export function OpenToEveryoneNote({
  brains,
  workspaceName,
}: {
  readonly brains: readonly ListedBrain[];
  readonly workspaceName: string;
}) {
  const [only] = brains;
  if (only === undefined) return null;
  if (brains.length === 1) {
    const brainName = only.name;
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>
          Everyone you invite also gets {renderEntityName(brainName)}, which everyone in{' '}
          {renderEntityName(workspaceName)} can open.
        </Trans>
      </p>
    );
  }
  const count = brains.length;
  const counted = plural(count, { one: '# brain', other: '# brains' });
  const brainCount = (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<TextLinkButton underline="dotted" className="font-medium text-foreground" />}
      >
        {counted}
      </PopoverTrigger>
      <PopoverContent
        aria-label={counted}
        side="top"
        className="w-auto max-w-72 gap-0.5 p-2 text-sm"
      >
        {brains.map((brain) => (
          <span key={brain.id} translate="no">
            {brain.name}
          </span>
        ))}
      </PopoverContent>
    </Popover>
  );
  return (
    <p className="text-sm text-muted-foreground">
      <Trans>
        Everyone you invite also gets the {brainCount} everyone in {renderEntityName(workspaceName)}{' '}
        can open.
      </Trans>
    </p>
  );
}
