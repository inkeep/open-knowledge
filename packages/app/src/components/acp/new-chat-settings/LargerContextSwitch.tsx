import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { DropdownMenuCheckboxItem } from '@/components/ui/base-dropdown-menu';
import { Switch } from '@/components/ui/base-switch';
import { formatCompactTokens } from '@/lib/acp/format-compact-tokens';
import { largerContextWindow, useModelCandidates } from '@/lib/acp/model-candidates';
import { DescribedMenuItem } from '../config-menu-items';
import type { NewChatSettingsHandle } from './use-new-chat-settings';

export function useLargerContextWindow(
  info: Pick<ThreadInfo, 'agent' | 'configOptions'>,
): { normal: number; largest: number } | null {
  const candidates = useModelCandidates(info.agent.id);
  const model = (info.configOptions ?? []).find((option) => option.category === 'model');
  return largerContextWindow(
    candidates,
    typeof model?.currentValue === 'string' ? model.currentValue : null,
  );
}

export function LargerContextSwitch({
  window,
  settings,
}: {
  window: { normal: number; largest: number } | null;
  settings: NewChatSettingsHandle;
}): ReactNode {
  const { t } = useLingui();
  const on = settings.resolved.contextWindow !== undefined;
  let description: string | null = null;
  if (window !== null) {
    const largest = formatCompactTokens(window.largest);
    const normal = formatCompactTokens(window.normal);
    description = t`${largest} instead of ${normal}, for new chats`;
  }
  return (
    <DescribedMenuItem
      description={description}
      item={
        <DropdownMenuCheckboxItem
          checked={on}
          disabled={window === null || !settings.canChange}
          onCheckedChange={(next) => settings.setLargestContextWindow(next)}
          className="justify-between gap-4 pe-2 [&_[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden"
          data-testid="agent-thread-larger-context"
        />
      }
    >
      <span className="min-w-0 truncate">{t`Larger context window`}</span>
      <Switch
        checked={on}
        size="sm"
        aria-hidden="true"
        tabIndex={-1}
        className="pointer-events-none"
      />
    </DescribedMenuItem>
  );
}
