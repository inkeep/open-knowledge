import { isCloudBrainRoot } from '@inkeep/openknowledge-core/cloud-brain-url';
import { Trans, useLingui } from '@lingui/react/macro';
import { Info, MessageSquareText, Plug, WandSparkles } from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';
import { AgentBrandIcon } from '@/components/AgentIconCluster';
import { AGENT_TILE_CLASS, COPY_FIELD_CLASS } from '@/components/agent-surface-classes';
import { CopyValue } from '@/components/copy/CopyValue';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { TextLink, TextLinkButton } from '@/components/ui/text-link';
import { isCloudHost, isDesktopPage } from '@/lib/brain-capabilities';
import { getBrainScope } from '@/lib/brain-scope';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import { CONNECT_MCP_DOCS_URL } from '@/lib/connect-mcp-docs';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { machineSkillsHidden } from '@/lib/device-skills';
import { DOCS_URL } from '@/lib/social-links';
import { cn } from '@/lib/utils';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';

const CLOUD_CLI_DOCS_URL = `${DOCS_URL}/ai-tools/cli`;

const TILE = cn(AGENT_TILE_CLASS, 'relative overflow-hidden');

const AGENTS_BEFORE = [
  { host: 'claude', tilt: 'z-0 translate-y-2.5 -rotate-9' },
  { host: 'codex', tilt: 'z-1 -ms-1 translate-y-1 rotate-4' },
] as const;

const AGENTS_AFTER = [
  { host: 'cursor', tilt: 'z-1 -ms-1 translate-y-1 -rotate-3' },
  { host: 'copilot', tilt: 'z-0 -ms-1 translate-y-2.5 rotate-10' },
] as const;

const VALUE_BOX = cn(COPY_FIELD_CLASS, 'flex min-h-9 items-center *:data-[slot=copy-value]:w-full');

const PROMPT_BUBBLE = 'rounded-xl rounded-es-sm bg-muted px-3 py-1.5 text-1sm text-foreground';

function AgentTile({ host, tilt }: { readonly host: string; readonly tilt: string }) {
  return (
    <span className={cn(TILE, 'size-9', tilt)}>
      <AgentBrandIcon host={host} className="size-4.5" />
    </span>
  );
}

function SkillTiles() {
  return (
    <div aria-hidden="true" className="flex h-13 items-start justify-center">
      {AGENTS_BEFORE.map((agent) => (
        <AgentTile key={agent.host} {...agent} />
      ))}
      <span className={cn(TILE, 'z-10 -ms-1 size-11 -translate-y-0.5 ring-decorative-accent/25')}>
        <span className="absolute inset-0 bg-gradient-to-br from-decorative-accent/15 to-decorative-accent/5" />
        <WandSparkles className="relative size-5.5 text-decorative-accent" />
      </span>
      {AGENTS_AFTER.map((agent) => (
        <AgentTile key={agent.host} {...agent} />
      ))}
    </div>
  );
}

function skillsListCommand(cliCommand: string, cloudBrainPath: string | null): string {
  const brain =
    cloudBrainPath === null || isCloudBrainRoot(cloudBrainPath.split('/')[1])
      ? '<name>'
      : cloudBrainPath.slice(1);
  return `${cliCommand} skills list --brain ${brain}`;
}

export function SkillsHowToUseDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const desktop = isDesktopPage();
  const cloudBrainPath = isCloudHost() ? getBrainScope().brainPath : null;
  const cliCommand = okCliCommandName();
  const command = skillsListCommand(cliCommand, cloudBrainPath);
  const globalSkillsShown = !machineSkillsHidden();
  const openAgentSettings = useAgentSettingsOpener();
  const openAgentConnections = () => {
    onOpenChange(false);
    openAgentSettings?.();
  };
  const mcpDocsLink = (
    <TextLink href={CONNECT_MCP_DOCS_URL} external aria-label={t`Setup guide for MCP`}>
      <Trans>Setup guide</Trans>
    </TextLink>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 sm:max-w-2xl">
        <DialogHeader className="items-center gap-3 pb-7 text-center">
          <SkillTiles />
          <DialogTitle multiline className="text-balance tracking-tight">
            <Trans>Use this brain's skills from any agent</Trans>
          </DialogTitle>
          <p className="max-w-md text-balance text-1sm text-muted-foreground">
            <DialogDescription render={<span />} className="text-1sm">
              <Trans>
                Agents connected to this brain, such as Claude, ChatGPT, Codex and Cursor, reach its
                skills over MCP or the{' '}
                <code translate="no" className="whitespace-nowrap">
                  {cliCommand}
                </code>{' '}
                command.
              </Trans>
            </DialogDescription>{' '}
            <SkillFoldersInfo cloud={cloudBrainPath !== null} global={globalSkillsShown} />
          </p>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-7 pb-1">
          <Step icon={Plug} title={t`Connect your agent`}>
            {cloudBrainPath === null ? null : (
              <>
                <p className="text-1sm text-muted-foreground">
                  <Trans>
                    Paste this MCP address into your AI tool's MCP or connector settings and sign
                    in.
                  </Trans>{' '}
                  {mcpDocsLink}
                </p>
                <div className={VALUE_BOX}>
                  <SettingsUrlValue
                    path="mcp"
                    origin={configuredClients().cloudServer}
                    copyLabel={t`Copy MCP address`}
                  />
                </div>
              </>
            )}
            {desktop && openAgentSettings ? (
              <p className="text-1sm text-muted-foreground">
                {cloudBrainPath === null ? (
                  <Trans>OpenKnowledge sets up your AI tools to reach brains on this device.</Trans>
                ) : (
                  <Trans>
                    OpenKnowledge can also set up Claude Code, Codex and Cursor for you.
                  </Trans>
                )}{' '}
                <TextLinkButton onClick={openAgentConnections}>
                  <Trans>Open Agent connections</Trans>
                </TextLinkButton>
              </p>
            ) : null}
            {cloudBrainPath === null ? (
              <p className="text-1sm text-muted-foreground">{mcpDocsLink}</p>
            ) : null}
            <div className="flex items-center gap-3 font-mono text-2xs text-muted-foreground uppercase before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
              <Trans>or</Trans>
            </div>
            <p className="text-1sm text-muted-foreground">
              <Trans>
                Install the{' '}
                <code translate="no" className="whitespace-nowrap">
                  {cliCommand}
                </code>{' '}
                command so agents that work in your terminal, such as Claude Code, can run it.
              </Trans>{' '}
              <TextLink
                href={CLOUD_CLI_DOCS_URL}
                external
                aria-label={t`Setup guide for the ${cliCommand} command`}
              >
                <Trans>Setup guide</Trans>
              </TextLink>
            </p>
            <div className={VALUE_BOX}>
              {command.includes('<name>') ? (
                <code translate="no" className="block truncate py-1.5 font-mono text-1sm">
                  {command}
                </code>
              ) : (
                <CopyValue text={command} label={t`Copy command`} size="icon-sm">
                  <code translate="no" className="block truncate font-mono text-1sm">
                    {command}
                  </code>
                </CopyValue>
              )}
            </div>
          </Step>
          <Step icon={MessageSquareText} title={t`Ask for a skill by name`}>
            <ul className="flex flex-col items-start gap-1.5">
              <li className={PROMPT_BUBBLE}>
                <Trans>“What skills does this brain have?”</Trans>
              </li>
              <li className={PROMPT_BUBBLE}>
                <Trans>“Use the code-review skill on this change.”</Trans>
              </li>
              <li className={PROMPT_BUBBLE}>
                <Trans>“Read the onboarding skill and follow it.”</Trans>
              </li>
            </ul>
          </Step>
          {desktop ? (
            <p className="border-t pt-4 text-1sm text-muted-foreground">
              <Trans>Chats inside OpenKnowledge already have this brain's skills.</Trans>
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="mt-6">
          <DialogCancel>
            <Trans>Close</Trans>
          </DialogCancel>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Step({
  icon: Icon,
  title,
  children,
}: {
  readonly icon: ComponentType<{ className?: string; 'aria-hidden'?: 'true' }>;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3 gap-y-3">
      <span data-slot="step-marker" className="flex size-5 items-center justify-center">
        <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
      </span>
      <h3 className="flex min-h-5 items-center font-heading font-medium text-sm">{title}</h3>
      <div className="col-start-2 flex flex-col gap-3">{children}</div>
    </section>
  );
}

function SkillFoldersInfo({
  cloud,
  global,
}: {
  readonly cloud: boolean;
  readonly global: boolean;
}) {
  const { t } = useLingui();
  const title = t`About skill folders`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={title}
            className="-my-1 align-middle text-muted-foreground"
          />
        }
      >
        <Info aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent aria-label={title} className="text-1sm text-muted-foreground">
        <p>
          <Trans>
            Some tools, such as Claude Code, also load skills from their own folder, like{' '}
            <code translate="no">.claude/skills</code>. OpenKnowledge doesn't add skills there; you
            or your agent can link one.
          </Trans>
        </p>
        {global ? (
          <p>
            {cloud ? (
              <Trans>
                Global skills stay on this computer: agents connected to a Cloud brain don't get
                them over MCP. Claude Code doesn't read <code translate="no">~/.agents/skills</code>
                , so link a Global skill into <code translate="no">~/.claude/skills</code> for
                Claude Code to use it.
              </Trans>
            ) : (
              <Trans>
                Agents connected to a brain on this device get Global skills over MCP too. Claude
                Code doesn't read <code translate="no">~/.agents/skills</code>, so link a Global
                skill into <code translate="no">~/.claude/skills</code> for Claude Code to use it.
              </Trans>
            )}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
