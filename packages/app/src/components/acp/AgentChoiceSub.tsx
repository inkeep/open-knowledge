import type { ThreadAgentInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { Trans, useLingui } from '@lingui/react/macro';
import { SlidersHorizontal } from 'lucide-react';
import { createContext, type ReactNode, use, useId, useRef } from 'react';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/base-dropdown-menu';
import { agentDisplayName } from '@/lib/acp/agent-display';
import { useAgentCatalogQuery } from '@/lib/acp/catalog';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';

export interface ThreadAgentChoice {
  readonly agents: readonly RegisteredAgent[];
  readonly liveThreadCount: number;
  readonly switchingThreads: ReadonlySet<string>;
  readonly onSwitch: (threadId: string, agent: RegisteredAgent) => void;
  readonly onOpenChat: (agent: RegisteredAgent) => void;
  readonly onPrepare: (agent: RegisteredAgent) => (() => void) | null;
  readonly onConfigure: (() => void) | undefined;
}

export const ThreadAgentChoiceContext = createContext<ThreadAgentChoice | null>(null);

const agentKey = (agent: Pick<RegisteredAgent, 'source' | 'id'>): string =>
  `${agent.source}:${agent.id}`;

export function AgentChoiceSub({
  threadId,
  agent,
  inPlace,
  uploading,
}: {
  threadId: string;
  agent: ThreadAgentInfo;
  inPlace: boolean;
  uploading: boolean;
}): ReactNode {
  const { t } = useLingui();
  const choice = use(ThreadAgentChoiceContext);
  const catalog = useAgentCatalogQuery();
  const capNoteId = useId();
  const releasePress = useRef<(() => void) | null>(null);
  if (choice === null) return null;
  const waitReason = choice.switchingThreads.has(threadId)
    ? t`Starting…`
    : inPlace && uploading
      ? t`Reading file…`
      : null;
  const busy = waitReason !== null;
  const atCap = choice.liveThreadCount >= (catalog.data?.maxThreads ?? 8);
  const currentKey = agentKey(agent);
  const pick = (key: string): void => {
    if (key === currentKey) return;
    const picked = choice.agents.find((candidate) => agentKey(candidate) === key);
    if (picked === undefined) return;
    if (inPlace) choice.onSwitch(threadId, picked);
    else choice.onOpenChat(picked);
  };

  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger
          className="gap-2"
          disabled={busy}
          aria-busy={busy || undefined}
          data-testid="agent-thread-agent-picker"
        >
          <span className="min-w-0 truncate">{t`Agent`}</span>
          <span className="flex min-w-16 flex-1 items-center justify-end gap-1.5 text-1sm text-muted-foreground">
            {waitReason === null ? (
              <>
                <RegisteredAgentIcon
                  agentId={agent.id}
                  iconUrl={agent.iconUrl}
                  className="size-3.5"
                />
                <span className="truncate">{agentDisplayName(agent.name)}</span>
              </>
            ) : (
              <span className="truncate">{waitReason}</span>
            )}
          </span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent
          className="max-h-[min(22rem,var(--available-height))] min-w-48 max-w-72 overscroll-contain"
          data-testid="agent-thread-agent-menu"
        >
          <DropdownMenuRadioGroup value={currentKey} onValueChange={pick}>
            <DropdownMenuLabel>{inPlace ? t`Agent` : t`New chat`}</DropdownMenuLabel>
            {choice.agents.map((candidate) => {
              const key = agentKey(candidate);
              const blocked = atCap && key !== currentKey;
              return (
                <DropdownMenuRadioItem
                  key={key}
                  value={key}
                  closeOnClick
                  disabled={blocked}
                  onPointerDown={(event) => {
                    releasePress.current =
                      event.button === 0 && !blocked && key !== currentKey
                        ? choice.onPrepare(candidate)
                        : null;
                  }}
                  onPointerCancel={() => {
                    releasePress.current?.();
                    releasePress.current = null;
                  }}
                  aria-describedby={blocked ? capNoteId : undefined}
                  data-testid={`agent-thread-agent-option-${candidate.id}`}
                >
                  <RegisteredAgentIcon
                    agentId={candidate.id}
                    iconUrl={candidate.iconUrl}
                    className="size-4"
                  />
                  <span className="truncate">{candidate.name}</span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
          {atCap ? (
            <DropdownMenuGroup>
              <DropdownMenuLabel
                id={capNoteId}
                className="py-1 font-normal text-muted-foreground text-xs"
                data-testid="agent-thread-agent-cap"
              >
                <Trans>Maximum agents already running</Trans>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
          ) : null}
          {choice.onConfigure !== undefined ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={choice.onConfigure}
                data-testid="agent-thread-agent-configure"
              >
                <SlidersHorizontal aria-hidden="true" className="size-4 text-muted-foreground" />
                <Trans>Configure agents</Trans>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
    </>
  );
}
