import { Trans } from '@lingui/react/macro';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import type { PageSharingActions } from './DocumentShare';

export function shareMenu({ menu }: PageSharingActions) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button>
            <Trans>More actions</Trans>
          </Button>
        }
      />
      <DropdownMenuContent>{menu}</DropdownMenuContent>
    </DropdownMenu>
  );
}
