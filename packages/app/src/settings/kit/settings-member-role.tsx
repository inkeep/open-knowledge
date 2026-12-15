import { ChevronDownIcon } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/base-dropdown-menu';
import { cn } from '@/lib/utils';
import { RaisedMark } from './raised-access';

const ROLE_APPEARANCE = { variant: 'ghost', size: 'sm', className: '-ms-2' } as const;

export function SettingsMemberRole({
  label,
  raisedBy,
  ref,
  menu,
}: {
  readonly label: string;
  readonly raisedBy?: string;
} & (
  | { readonly menu?: never; readonly ref?: never }
  | {
      readonly ref?: RefObject<HTMLButtonElement | null>;
      readonly menu: {
        readonly triggerLabel: string;
        readonly busy?: boolean;
        readonly content: ReactNode;
      };
    }
)) {
  if (menu === undefined) {
    return (
      <span className={cn(buttonVariants(ROLE_APPEARANCE), 'pointer-events-none')}>
        {raisedBy === undefined ? null : <RaisedMark workspaceName={raisedBy} />}
        {label}
      </span>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            {...ROLE_APPEARANCE}
            ref={ref}
            aria-label={menu.triggerLabel}
            aria-busy={menu.busy || undefined}
          />
        }
      >
        {raisedBy === undefined ? null : <RaisedMark workspaceName={raisedBy} />}
        {label}
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      {menu.content}
    </DropdownMenu>
  );
}
