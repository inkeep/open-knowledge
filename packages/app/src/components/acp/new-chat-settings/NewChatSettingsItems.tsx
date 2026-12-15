import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/base-dropdown-menu';
import { formatCompactTokens } from '@/lib/acp/format-compact-tokens';
import { DescribedMenuItem } from '../config-menu-items';
import { LargerContextSwitch, useLargerContextWindow } from './LargerContextSwitch';
import { type NamedChatSettings, newChatSummaryParts } from './summary';
import type { NewChatSettingsHandle } from './use-new-chat-settings';

type NewChatSettingsInfo = Pick<ThreadInfo, 'agent'> & NamedChatSettings;

function useNewChatSettingsFooter(info: NewChatSettingsInfo, settings: NewChatSettingsHandle) {
  const { i18n, t } = useLingui();
  const agentName = info.agent.name;
  const window = useLargerContextWindow(info);
  const parts = newChatSummaryParts(
    settings.resolved,
    info,
    window === null ? null : formatCompactTokens(window.largest),
  );
  const summary = new Intl.ListFormat(i18n.locale, { type: 'unit', style: 'short' }).format(parts);
  const offersReset = parts.length > 0 && settings.canChange;
  return {
    window,
    resetDescription: offersReset ? t`New ${agentName} chats start with ${summary}.` : null,
  };
}

type ChatSettingsFooter = ReturnType<typeof useNewChatSettingsFooter>;

function NewChatSettingsFooter({
  agentName,
  footer,
  layout = footer,
  settings,
}: {
  agentName: string;
  footer: ChatSettingsFooter;
  layout?: ChatSettingsFooter;
  settings: NewChatSettingsHandle;
}): ReactNode {
  const { t } = useLingui();
  if (layout.window === null && layout.resetDescription === null) return null;
  return (
    <>
      <DropdownMenuSeparator />
      {layout.window !== null ? (
        <LargerContextSwitch window={footer.window} settings={settings} />
      ) : null}
      {layout.resetDescription !== null ? (
        <DescribedMenuItem
          description={footer.resetDescription}
          item={
            <DropdownMenuItem
              onClick={settings.reset}
              disabled={footer.resetDescription === null}
              data-testid="agent-thread-new-chats-reset"
            />
          }
        >
          {t`Reset to ${agentName}'s defaults`}
        </DescribedMenuItem>
      ) : null}
    </>
  );
}

export function NewChatSettingsItems({
  info,
  settings,
}: {
  info: NewChatSettingsInfo;
  settings: NewChatSettingsHandle;
}): ReactNode {
  const footer = useNewChatSettingsFooter(info, settings);
  return <NewChatSettingsFooter agentName={info.agent.name} footer={footer} settings={settings} />;
}

export function ComposerChatSettingsItems({
  info,
  settings,
  children,
}: {
  info: NewChatSettingsInfo;
  settings: NewChatSettingsHandle;
  children: ReactNode;
}): ReactNode {
  const footer = useNewChatSettingsFooter(info, settings);
  const [footerHold, setFooterHold] = useState<{
    layout: ChatSettingsFooter;
    popup: Element;
    pointerId: number;
  } | null>(null);
  const menuPointerEvent = useRef<PointerEvent | null>(null);

  useLayoutEffect(() => {
    if (footerHold === null) return;
    const { popup, pointerId } = footerHold;
    const document = popup.ownerDocument;
    const releaseOutside = (event: PointerEvent) => {
      if (
        event.pointerId !== pointerId ||
        event.buttons !== 0 ||
        event === menuPointerEvent.current
      )
        return;
      const { left, top, right, bottom } = popup.getBoundingClientRect();
      if (
        event.clientX >= left &&
        event.clientX <= right &&
        event.clientY >= top &&
        event.clientY <= bottom
      )
        return;
      flushSync(() => setFooterHold(null));
    };
    document.addEventListener('pointermove', releaseOutside);
    document.addEventListener('pointerup', releaseOutside);
    return () => {
      document.removeEventListener('pointermove', releaseOutside);
      document.removeEventListener('pointerup', releaseOutside);
    };
  }, [footerHold]);

  const rememberMenuPointerEvent = ({ nativeEvent }: ReactPointerEvent) => {
    menuPointerEvent.current = nativeEvent;
  };
  return (
    <DropdownMenuGroup
      onPointerEnter={({ currentTarget, pointerId }) => {
        if (footerHold !== null) return;
        const popup = currentTarget.closest('[role="menu"]') ?? currentTarget;
        flushSync(() => setFooterHold({ layout: footer, popup, pointerId }));
      }}
      onPointerMoveCapture={rememberMenuPointerEvent}
      onPointerUpCapture={rememberMenuPointerEvent}
    >
      {children}
      <NewChatSettingsFooter
        agentName={info.agent.name}
        footer={footer}
        layout={footerHold?.layout ?? footer}
        settings={settings}
      />
    </DropdownMenuGroup>
  );
}
