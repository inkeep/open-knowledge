import { Plural, useLingui } from '@lingui/react/macro';
import type { ComponentProps } from 'react';
import { SidebarMenuItem } from '@/components/ui/base-sidebar';
import { ShellSidebarMenuButton, ShellSidebarMenuIcon } from '@/components/ui/shell-sidebar';
import { cn } from '@/lib/utils';
import {
  settingsSearchPageKey,
  useSettingsSearch,
  useSettingsSearchPageCount,
  useSettingsSearchPagePending,
  useSettingsSearchValue,
} from '@/settings/search/settings-search';
import { isPlainActivation } from './brain-switch';
import type { SettingsSection } from './settings-sections';

export function SettingsNavItem({
  section,
  render,
}: {
  readonly section: SettingsSection;
  readonly render: ComponentProps<typeof ShellSidebarMenuButton>['render'];
}) {
  const { t } = useLingui();
  const store = useSettingsSearch();
  const count = useSettingsSearchPageCount(section);
  const pending = useSettingsSearchPagePending(section);
  const failed = useSettingsSearchValue(
    (search) => search.pageFailed(settingsSearchPageKey(section)),
    false,
  );
  const Icon = section.icon;
  return (
    <SidebarMenuItem>
      <ShellSidebarMenuButton
        render={render}
        // oxlint-disable-next-line shadcn/no-restyle -- Pages with no search match are dimmed to muted text, which keeps 4.5:1. No dimmed menu button variant yet.
        className={cn(count === 0 && !pending && !failed && 'text-muted-foreground')}
        onClick={(event) => {
          if (count !== null && isPlainActivation(event)) store?.closeField();
        }}
      >
        <ShellSidebarMenuIcon>
          <Icon aria-hidden="true" />
        </ShellSidebarMenuIcon>
        <span>{t(section.label)}</span>
        {count !== null && count > 0 ? (
          <span className="ms-auto text-muted-foreground text-xs tabular-nums">
            <span aria-hidden="true">{count}</span>
            <span className="sr-only">
              {' '}
              <Plural value={count} one="# match" other="# matches" />
            </span>
          </span>
        ) : null}
      </ShellSidebarMenuButton>
    </SidebarMenuItem>
  );
}
