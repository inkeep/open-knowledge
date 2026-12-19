import { useLingui } from '@lingui/react/macro';
import { Ellipsis } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { nameInitial } from '@/lib/name-initial';
import { cn } from '@/lib/utils';
import { BRAIN_CARD_GRID_CLASS } from './brain-card-grid';
import { brainCoverStyle } from './brain-cover-tint';

export interface BrainCardMenuItem {
  readonly label: string;
  readonly icon: ReactNode;
  readonly destructive?: boolean;
  readonly onSelect: () => void;
}

export type BrainCardMenu = readonly (readonly BrainCardMenuItem[])[];

const CARD_CLASS =
  "relative isolate rounded-xl before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-xl before:opacity-0 before:shadow-card-hover before:transition-opacity before:duration-200 before:ease-out-strong before:content-[''] has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring has-[a:hover]:before:opacity-100 forced-colors:has-[a:focus-visible]:outline-2 forced-colors:has-[a:focus-visible]:outline-solid";

const CARD_BODY_CLASS =
  'flex h-full flex-col overflow-hidden rounded-xl border border-transparent bg-card';

export function BrainCardList({ children }: { children: ReactNode }) {
  return <ul className={BRAIN_CARD_GRID_CLASS}>{children}</ul>;
}

export function BrainCard({
  name,
  seed,
  icon,
  title,
  badge,
  preview,
  menu,
  children,
  className,
  ...props
}: Omit<ComponentProps<'li'>, 'children' | 'title'> & {
  name: string;
  seed: string;
  icon?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  preview?: ReactNode;
  menu?: BrainCardMenu;
  children?: ReactNode;
}) {
  const groups = menu?.filter((group) => group.length > 0) ?? [];
  const content = (
    <>
      <span
        aria-hidden="true"
        style={brainCoverStyle(seed)}
        className="flex h-37.5 items-end bg-[linear-gradient(to_bottom,transparent,var(--color-card)_60%,var(--color-card)),linear-gradient(135deg,var(--cover-from),var(--cover-to))] bg-position-[bottom,center] bg-size-[100%_3rem,100%_100%] bg-no-repeat px-3.5 pb-8 text-(--brain-ink) [--cover-from:color-mix(in_oklab,var(--brain-cover)_25%,var(--color-card))] [--cover-to:color-mix(in_oklab,var(--brain-cover)_70%,var(--color-card))] dark:text-(--brain-cover) dark:[--cover-from:color-mix(in_oklab,var(--brain-cover)_8%,var(--color-card))] dark:[--cover-to:color-mix(in_oklab,var(--brain-cover)_24%,var(--color-card))]"
      >
        {preview ? null : (
          <span className="font-medium text-[38px] leading-none opacity-55">
            {nameInitial(name)}
          </span>
        )}
      </span>
      {preview}
      <div className="-mt-5 flex min-w-0 grow flex-col gap-1 px-3.5 pb-3.5">
        <div className="flex min-w-0 items-center gap-2 text-sm [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">
          {icon}
          <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
          {badge}
        </div>
        {children}
      </div>
    </>
  );
  return (
    <li
      {...props}
      data-blob-perch={name}
      className={cn(
        CARD_CLASS,
        groups.length > 0 && 'group/card hover:before:opacity-100',
        className,
      )}
    >
      {groups.length === 0 ? (
        <div className={CARD_BODY_CLASS}>{content}</div>
      ) : (
        <>
          <ContextMenu>
            <ContextMenuTrigger className={CARD_BODY_CLASS}>{content}</ContextMenuTrigger>
            <ContextMenuContent>
              <BrainCardMenuItems
                groups={groups}
                Item={ContextMenuItem}
                Separator={ContextMenuSeparator}
              />
            </ContextMenuContent>
          </ContextMenu>
          <BrainCardMoreMenu name={name} groups={groups} />
        </>
      )}
    </li>
  );
}

function BrainCardMoreMenu({ name, groups }: { name: string; groups: BrainCardMenu }) {
  const { t } = useLingui();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`More actions for ${name}`}
            className="absolute end-2.5 top-2.5 z-10 bg-card/90 opacity-0 shadow-sm group-hover/card:opacity-100 [:where([class~='group/card']):has(:focus-visible)_&]:opacity-100 [:where([class~='group/card']):has([data-popup-open])_&]:opacity-100 pointer-coarse:opacity-100 hover:bg-card forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          />
        }
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <BrainCardMenuItems
          groups={groups}
          Item={DropdownMenuItem}
          Separator={DropdownMenuSeparator}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function BrainCardMenuItems({
  groups,
  Item,
  Separator,
}: {
  groups: BrainCardMenu;
  Item: typeof ContextMenuItem | typeof DropdownMenuItem;
  Separator: typeof ContextMenuSeparator | typeof DropdownMenuSeparator;
}) {
  return groups.map((group, index) => (
    <BrainCardMenuGroup
      key={group.map((item) => item.label).join('\n')}
      group={group}
      separated={index > 0}
      Item={Item}
      Separator={Separator}
    />
  ));
}

function BrainCardMenuGroup({
  group,
  separated,
  Item,
  Separator,
}: {
  group: readonly BrainCardMenuItem[];
  separated: boolean;
  Item: typeof ContextMenuItem | typeof DropdownMenuItem;
  Separator: typeof ContextMenuSeparator | typeof DropdownMenuSeparator;
}) {
  return (
    <>
      {separated ? <Separator /> : null}
      {group.map((item) => (
        <Item
          key={item.label}
          variant={item.destructive ? 'destructive' : 'default'}
          onClick={item.onSelect}
        >
          {item.icon}
          {item.label}
        </Item>
      ))}
    </>
  );
}
