import { Trans } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { DropdownMenuGroup, DropdownMenuLabel } from '@/components/ui/base-dropdown-menu';
import { ThisComputerAvatar } from './ShellAvatar';
import { SwitcherLinkItem } from './SwitcherLinkItem';

export interface ThisComputerPlace {
  readonly label: string;
  readonly current: boolean;
  readonly open: () => void;
}

export function ThisComputerGroup({
  place,
  onChoose,
}: {
  place: ThisComputerPlace;
  onChoose: () => void;
}) {
  const router = useRouter();
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel variant="section">
        <Trans>Local only</Trans>
      </DropdownMenuLabel>
      <SwitcherLinkItem
        href={router.buildLocation({ to: '/this-device/' }).href}
        isCurrent={place.current}
        onChoose={() => {
          onChoose();
          if (!place.current) place.open();
        }}
      >
        <ThisComputerAvatar />
        <span className="min-w-0 truncate font-medium">{place.label}</span>
        {place.current ? (
          <span className="sr-only">
            <Trans>Current place</Trans>
          </span>
        ) : null}
      </SwitcherLinkItem>
    </DropdownMenuGroup>
  );
}
