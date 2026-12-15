import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox';
import { Trans, useLingui } from '@lingui/react/macro';
import { Search } from 'lucide-react';
import { useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { PeopleOption } from '@/components/PeopleChipsField';
import { PersonAvatar } from '@/components/PersonAvatar';
import { PersonRowAvatar } from '@/components/PersonRow';
import {
  Combobox,
  ComboboxContent,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from '@/components/ui/combobox';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';

export interface OwnerCandidate {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role?: string;
}

export interface OwnerGroup {
  readonly key: string;
  readonly label?: string;
  readonly people: readonly OwnerCandidate[];
}

export type OwnerChoice =
  | { readonly kind: 'owner'; readonly userId: string }
  | { readonly kind: 'delete' };

const DELETE_VALUE = 'delete';
const ownerValue = (userId: string) => `owner:${userId}`;

interface OwnerPickerSharedProps {
  readonly label: string;
  readonly workspaceName: string;
  readonly placeholder: string;
  readonly disabled: boolean;
}

type OwnerPickerProps = OwnerPickerSharedProps &
  (
    | {
        readonly inline: true;
        readonly autoFocus?: boolean;
        readonly people: readonly OwnerCandidate[];
        readonly onPick: (person: OwnerCandidate) => void;
      }
    | {
        readonly inline?: false;
        readonly describedBy: string | undefined;
        readonly groups: readonly OwnerGroup[];
        readonly choice: OwnerChoice | null;
        readonly deleteMuted: boolean;
        readonly deleteDisabled: boolean;
        readonly onPick: (choice: OwnerChoice) => void;
      }
  );

export function OwnerPicker(props: OwnerPickerProps) {
  const { label, placeholder, disabled } = props;
  const workspaceName = renderEntityName(props.workspaceName);
  const groups: readonly OwnerGroup[] = props.inline
    ? [{ key: 'members', people: props.people }]
    : props.groups;
  const choice = props.inline ? null : props.choice;
  const { t } = useLingui();
  const { contains } = ComboboxPrimitive.useFilter();
  const [query, setQuery] = useState('');
  const pickerActions = useRef<ComboboxPrimitive.Root.Actions>(null);
  const deleteReachedOnPurpose = useRef(false);
  const people = new Map(groups.flatMap((group) => group.people.map((p) => [p.userId, p])));
  const shown = groups.flatMap((group) => {
    const matched = group.people.filter(
      (person) => contains(person.name, query) || contains(person.email, query),
    );
    return matched.length > 0 ? [{ ...group, people: matched }] : [];
  });
  const itemsOf = (listed: readonly OwnerGroup[]) => [
    ...listed.map((group) => ({
      value: group.key,
      items: group.people.map((person) => ownerValue(person.userId)),
    })),
    ...(props.inline ? [] : [{ value: DELETE_VALUE, items: [DELETE_VALUE] }]),
  ];
  const value = choice?.kind === 'owner' ? ownerValue(choice.userId) : null;
  const picked = choice?.kind === 'owner' ? people.get(choice.userId) : undefined;
  const typed = query.trim();
  const deleteLabel = t`Delete with my account`;
  return (
    <Combobox<string>
      items={itemsOf(groups)}
      filteredItems={itemsOf(shown)}
      value={value}
      inputValue={query}
      actionsRef={pickerActions}
      onInputValueChange={setQuery}
      onOpenChange={(open) => {
        if (!open) setQuery('');
      }}
      itemToStringLabel={(item) =>
        item === DELETE_VALUE
          ? deleteLabel
          : (people.get(item.slice(ownerValue('').length))?.name ?? '')
      }
      onItemHighlighted={(item, { reason }) => {
        deleteReachedOnPurpose.current = item === DELETE_VALUE && reason !== 'none';
      }}
      onValueChange={(next, { event }) => {
        if (next === null) return;
        if (props.inline) {
          const person = people.get(next.slice(ownerValue('').length));
          if (person !== undefined) props.onPick(person);
          return;
        }
        if (next === DELETE_VALUE) {
          if (event instanceof KeyboardEvent && !deleteReachedOnPurpose.current) return;
          props.onPick({ kind: 'delete' });
        } else props.onPick({ kind: 'owner', userId: next.slice(ownerValue('').length) });
      }}
      autoHighlight
      disabled={disabled}
    >
      {props.inline ? (
        <ComboboxInput
          aria-label={label}
          placeholder={placeholder}
          autoFocus={props.autoFocus}
          className="min-w-0 flex-1"
        />
      ) : (
        <ComboboxTrigger
          aria-label={label}
          aria-describedby={props.describedBy}
          onKeyDown={(event) => {
            const actions = pickerActions.current;
            if (event.key !== 'Escape' || event.currentTarget.ariaExpanded !== 'true' || !actions) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            actions.close();
          }}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 text-start">
            {picked !== undefined ? (
              <>
                <PersonAvatar
                  seed={picked.email}
                  name={picked.name}
                  image={picked.image}
                  className="size-5"
                />
                <bdi translate="no" className="truncate">
                  {picked.name}
                </bdi>
              </>
            ) : choice?.kind === 'delete' ? (
              <span className={props.deleteMuted ? 'truncate text-muted-foreground' : 'truncate'}>
                {deleteLabel}
              </span>
            ) : (
              <span className="truncate text-muted-foreground">{placeholder}</span>
            )}
          </span>
        </ComboboxTrigger>
      )}
      <ComboboxContent
        align="end"
        aria-label={label}
        data-ok-layer-spawned=""
        className={props.inline ? 'flex min-w-0 flex-col' : 'flex w-90 min-w-0 flex-col'}
      >
        {props.inline ? null : (
          <InputGroup variant="popup-search">
            <ComboboxPrimitive.Input
              render={<InputGroupInput />}
              aria-label={t`Search by name or email`}
              placeholder={t`Search by name or email`}
            />
            <InputGroupAddon>
              <Search aria-hidden="true" className="size-4" />
            </InputGroupAddon>
          </InputGroup>
        )}
        <div
          role="status"
          aria-live="polite"
          aria-atomic
          className="py-6 text-center text-sm text-muted-foreground empty:py-0"
        >
          {shown.length > 0 ? null : typed === '' ? (
            <span>
              <Trans>No one else is in {workspaceName}</Trans>
            </span>
          ) : (
            <span>
              <Trans>
                No one in {workspaceName} matches “{typed}”
              </Trans>
            </span>
          )}
        </div>
        <ComboboxList className="flex max-h-none min-h-0 flex-1 flex-col overflow-hidden">
          <div className="subtle-scrollbar max-h-72 min-h-0 flex-1 scroll-py-1 overflow-y-auto overscroll-contain empty:hidden">
            {shown.map((group) => (
              <ComboboxGroup
                key={group.key}
                items={group.people.map((person) => ownerValue(person.userId))}
              >
                {group.label === undefined ? null : (
                  <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>
                )}
                {group.people.map((person) => (
                  <ComboboxItem
                    key={person.userId}
                    value={ownerValue(person.userId)}
                    className="min-h-11"
                  >
                    <PeopleOption
                      avatar={
                        <PersonRowAvatar
                          seed={person.email}
                          name={person.name}
                          image={person.image}
                        />
                      }
                      name={person.name}
                      detail={person.email}
                      status={person.role}
                    />
                  </ComboboxItem>
                ))}
              </ComboboxGroup>
            ))}
          </div>
          {props.inline ? null : (
            <div className="-mx-1 -mb-1 mt-1 shrink-0 border-t p-1">
              <ComboboxItem
                value={DELETE_VALUE}
                disabled={props.deleteDisabled}
                className="min-h-10"
              >
                {deleteLabel}
              </ComboboxItem>
            </div>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
