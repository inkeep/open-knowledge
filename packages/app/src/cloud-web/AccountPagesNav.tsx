import { Link } from '@tanstack/react-router';
import { SidebarMenu } from '@/components/ui/base-sidebar';
import { type AccountReturn, accountReturnState } from './account-return';
import { isPlainActivation, requestArrivalFocus } from './brain-switch';
import { SettingsNavItem } from './SettingsNavItem';
import type { accountSettingsPages } from './settings-sections';

export function AccountPagesNav({
  origin,
  pages,
  label,
}: {
  readonly origin: AccountReturn | null;
  readonly pages: ReturnType<typeof accountSettingsPages>;
  readonly label: string;
}) {
  return (
    <SidebarMenu aria-label={label}>
      {pages.map((page) => (
        <SettingsNavItem
          key={page.id}
          section={page}
          render={
            <Link
              to={page.path}
              activeOptions={{ exact: true, includeSearch: false }}
              state={accountReturnState(origin)}
              onClick={(event) => {
                if (isPlainActivation(event)) requestArrivalFocus(page.path);
              }}
            />
          }
        />
      ))}
    </SidebarMenu>
  );
}
