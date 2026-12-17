import { APP_DOWNLOAD_PAGE_URL, cloudMcpUrl } from '@inkeep/openknowledge-core/cloud-constants';
import { Trans, useLingui } from '@lingui/react/macro';
import { Download, Monitor, Plug, Smartphone } from 'lucide-react';
import { type ComponentType, type ReactNode, type Ref, useEffect } from 'react';
import { AgentBrandIcon } from '@/components/AgentIconCluster';
import { AGENT_TILE_CLASS, COPY_FIELD_CLASS } from '@/components/agent-surface-classes';
import { buttonVariants } from '@/components/ui/base-button';
import { TextLink } from '@/components/ui/text-link';
import { claudeConnectorInstallUrl } from '@/lib/claude-connector-link';
import { CONNECT_MCP_DOCS_URL } from '@/lib/connect-mcp-docs';
import { clients } from '@/lib/data/clients/installed-clients';
import { isMobileBrowser } from '@/lib/mobile-browser';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { cn } from '@/lib/utils';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';

const TILES = [
  { host: 'claude', tilt: 'translate-y-2 -rotate-9' },
  { host: 'codex', tilt: '-ms-1 translate-y-0.5 rotate-4' },
  { host: 'cursor', tilt: '-ms-0.5 translate-y-2.25 -rotate-3' },
  { host: 'copilot', tilt: '-ms-0.5 translate-y-0.75 rotate-10' },
] as const;

function AgentTiles() {
  return (
    <div aria-hidden="true" className="flex h-13 justify-center">
      {TILES.map(({ host, tilt }) => (
        <span key={host} className={cn(AGENT_TILE_CLASS, 'size-10', tilt)}>
          <AgentBrandIcon host={host} className="size-5.25" />
        </span>
      ))}
    </div>
  );
}

function SetupOption({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: 'true' }>;
  title: ReactNode;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="flex items-center gap-2 font-medium text-[13.5px]">
        <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        {title}
      </h3>
      <p className="text-[12.5px] text-muted-foreground leading-[1.45]">{description}</p>
      {children}
    </section>
  );
}

function AddToClaudeOption({ mcpUrl }: { mcpUrl: string }) {
  return (
    <SetupOption
      icon={Smartphone}
      title={<Trans>Add to Claude</Trans>}
      description={
        <Trans>
          Opens Claude in your browser or the Claude app, with OpenKnowledge filled in. Sign in to
          Claude if it asks, then:
        </Trans>
      }
    >
      <ol className="list-decimal ps-4 text-[12.5px] text-muted-foreground leading-[1.45]">
        <li>
          <Trans>Check the name and address, then tap Add.</Trans>
        </li>
        <li>
          <Trans>Tap Connect and sign in to OpenKnowledge.</Trans>
        </li>
      </ol>
      <a
        href={claudeConnectorInstallUrl(mcpUrl)}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(buttonVariants(), 'mt-2 self-start')}
      >
        <AgentBrandIcon host="claude" aria-hidden="true" className="size-3.5" />
        <Trans>Add to Claude</Trans>
      </a>
      <p className="text-[12px] text-muted-foreground leading-[1.45]">
        <Trans>
          No form? Tap Add to Claude again. If Claude says you already have this connector, find
          OpenKnowledge in Claude's connectors and turn it on or tap Connect.
        </Trans>
      </p>
      <p className="text-[12px] text-muted-foreground leading-[1.45]">
        <Trans>On a Claude Team or Enterprise plan, an Owner adds it first.</Trans>
      </p>
    </SetupOption>
  );
}

export function AgentSetupCard({ headingRef }: { headingRef?: Ref<HTMLHeadingElement> }) {
  const { t } = useLingui();
  const server = clients().cloudServer;
  useEffect(() => {
    if (server !== null) recordOnboardingUsedAgents();
  }, [server]);
  if (server === null) return null;
  return (
    <div className="subtle-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto my-auto flex w-full max-w-90 flex-col gap-11 px-6 py-8">
        <div className="flex flex-col gap-3">
          <AgentTiles />
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="text-center font-medium text-base tracking-tight outline-none"
          >
            <Trans>Use agents with OpenKnowledge</Trans>
          </h2>
        </div>
        <SetupOption
          icon={Plug}
          title={<Trans>Connect your AI tool</Trans>}
          description={
            <Trans>
              Paste this address into your tool's MCP or connector settings.{' '}
              <TextLink href={CONNECT_MCP_DOCS_URL} external className="whitespace-nowrap">
                Setup steps
              </TextLink>
            </Trans>
          }
        >
          <div className={COPY_FIELD_CLASS}>
            <SettingsUrlValue path="mcp" origin={server} copyLabel={t`Copy MCP address`} />
          </div>
        </SetupOption>
        {isMobileBrowser(navigator) ? (
          <AddToClaudeOption mcpUrl={cloudMcpUrl(server)} />
        ) : (
          <SetupOption
            icon={Monitor}
            title={<Trans>Get the desktop app</Trans>}
            description={<Trans>Chat with Claude Code or Codex next to your files.</Trans>}
          >
            <a
              href={APP_DOWNLOAD_PAGE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(buttonVariants(), 'mt-2 self-start')}
            >
              <Download aria-hidden="true" className="size-3.5" />
              <Trans>Download the app</Trans>
            </a>
          </SetupOption>
        )}
      </div>
    </div>
  );
}
