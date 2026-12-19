import { useLingui } from '@lingui/react/macro';
import { MoveHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { CHAT_WIDTHS, isChatWidth, saveChatWidth, useChatWidth } from './chat-width';

export function ChatWidthMenu(): ReactNode {
  const { t } = useLingui();
  const width = useChatWidth();
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
                  aria-label={t`Chat width`}
                  data-testid="agent-thread-width-menu"
                />
              }
            />
          }
        >
          <MoveHorizontal aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          {t`Chat width`}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuRadioGroup
          value={width}
          onValueChange={(next) => {
            if (isChatWidth(next)) saveChatWidth(next);
          }}
        >
          <DropdownMenuLabel>{t`Width`}</DropdownMenuLabel>
          {Object.entries(CHAT_WIDTHS).map(([value, { label }]) => (
            <DropdownMenuRadioItem key={value} value={value} closeOnClick>
              {t(label)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
