import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { CommandGroup } from '@/components/ui/command';
import { CommandLinkItem } from './CommandLinkItem';
import { ThisComputerAvatar } from './ShellAvatar';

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
  const { t } = useLingui();
  const router = useRouter();
  return (
    <CommandGroup heading={t`Local only`}>
      <CommandLinkItem
        value="this-computer"
        href={router.buildLocation({ to: '/this-device/' }).href}
        isCurrent={place.current}
        onSelect={() => {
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
      </CommandLinkItem>
    </CommandGroup>
  );
}
