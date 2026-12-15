import {
  AGENT_REGISTRY,
  type AgentId,
  agentIdForTerminalCli,
  CONNECTION_ROW_AGENT_IDS,
} from '@inkeep/openknowledge-core/agent-registry';
import {
  type HandoffTarget,
  type InstallState,
  TERMINAL_CLI_IDS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { useLingui } from '@lingui/react/macro';
import { Check, SearchX, TriangleAlert } from 'lucide-react';
import { useEffect, useReducer, useRef, useState } from 'react';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import {
  type ApplyConnections,
  ConnectionAgentIcon,
  connectionName,
  connectionsFromSnapshot,
  hasConfigurableCell,
  intentsForParts,
} from '@/components/settings/AgentConnectionDialogs';
import {
  configuringAgent,
  NO_CONNECTION_DIALOG,
  transitionConnectionDialog,
} from '@/components/settings/agent-connection-dialog-state';
import {
  connectedRoutes,
  deriveRowConnectionStatus,
  projectMcpNeedsTurningOn,
  resolvePresence,
} from '@/components/settings/agent-connection-status';
import {
  CONNECTIONS_READ_DEADLINE_MS,
  connectionsReadAwaiting,
  connectionsReadFailure,
  connectionsReadNotice,
  FIRST_CONNECTIONS_READ,
  transitionConnectionsRead,
} from '@/components/settings/agent-connections-read-state';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import { applyAgentConnectionIntents } from '@/lib/agent-connections';
import { useShownBrain } from '@/lib/brain-scope';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { ConnectToolDialog } from './ConnectToolDialog';

export interface InstalledTools {
  readonly apps: Readonly<Partial<Record<HandoffTarget, InstallState>>>;
  readonly clis: Readonly<Partial<Record<TerminalCli, boolean>>>;
}

export interface AgentToolsSectionProps {
  readonly applyConnections?: ApplyConnections;
  readonly installed?: InstalledTools;
  readonly refreshKey?: number;
}

export function AgentToolsSection({ installed, ...props }: AgentToolsSectionProps = {}) {
  return installed === undefined ? (
    <DefaultTools {...props} />
  ) : (
    <ToolsContent {...props} installed={installed} />
  );
}

function DefaultTools(props: Omit<AgentToolsSectionProps, 'installed'>) {
  const { states } = useInstalledAgents();
  const clis = useInstalledClis();
  return <ToolsContent {...props} installed={{ apps: states, clis }} />;
}

function ToolsContent({
  applyConnections = applyAgentConnectionIntents,
  installed,
  refreshKey = 0,
}: Omit<AgentToolsSectionProps, 'installed'> & { readonly installed: InstalledTools }) {
  const { t } = useLingui();
  const shown = useShownBrain();
  const promptScope = JSON.stringify(shown);
  const states = installed.apps;
  const installedClis = installed.clis;
  const title = useRef<HTMLHeadingElement>(null);
  const [read, sendRead] = useReducer(transitionConnectionsRead, FIRST_CONNECTIONS_READ);
  const lastRefresh = useRef(refreshKey);
  useEffect(() => {
    if (lastRefresh.current === refreshKey) return;
    lastRefresh.current = refreshKey;
    sendRead({ kind: 'invalidated' });
  }, [refreshKey]);
  const lastScope = useRef(promptScope);
  useEffect(() => {
    if (lastScope.current === promptScope) return;
    lastScope.current = promptScope;
    sendRead({ kind: 'invalidated' });
  }, [promptScope]);
  const [dialog, sendDialog] = useReducer(transitionConnectionDialog, NO_CONNECTION_DIALOG);
  const [dialogShown, setDialogShown] = useState<{
    readonly agentId: AgentId;
    readonly attempt: number;
  } | null>(null);
  function chooseConfigure(agentId: AgentId) {
    setDialogShown((current) => ({ agentId, attempt: (current?.attempt ?? 0) + 1 }));
    sendDialog({ kind: 'configure-chosen', agentId });
  }
  const rowNodes = useRef(new Map<AgentId, HTMLElement>());
  const configureId = configuringAgent(dialog);
  const attempt = connectionsReadAwaiting(read.read);
  const snapshot = read.read.snapshot;
  const notice = connectionsReadNotice(read.read);
  useEffect(() => {
    if (attempt === null) return;
    const abandoned = new AbortController();
    const deadline = setTimeout(
      () => sendRead({ kind: 'deadline-passed', attempt }),
      CONNECTIONS_READ_DEADLINE_MS,
    );
    applyConnections([], { webSignal: abandoned.signal }).then(
      (answer) => {
        if (!abandoned.signal.aborted) sendRead({ kind: 'read-answered', attempt, answer });
      },
      () => {
        if (!abandoned.signal.aborted) sendRead({ kind: 'read-threw', attempt });
      },
    );
    return () => {
      clearTimeout(deadline);
      abandoned.abort();
    };
  }, [applyConnections, attempt]);
  const connections = snapshot === null ? [] : connectionsFromSnapshot(snapshot);
  const configured = connections.find((connection) => connection.id === dialogShown?.agentId);
  function detectedOnDevice(agentId: AgentId): true | null {
    const cli = TERMINAL_CLI_IDS.find((id) => agentIdForTerminalCli(id) === agentId);
    const target = AGENT_REGISTRY[agentId].external?.targetId;
    return (cli !== undefined && installedClis[cli] === true) ||
      (target !== undefined && states[target]?.installed === true)
      ? true
      : null;
  }
  const [restoreRetryFocus] = useState(() => (button: HTMLButtonElement | null) => {
    if (button === null) return;
    return () => {
      if (button.ownerDocument.activeElement === button) title.current?.focus();
    };
  });
  const rows = CONNECTION_ROW_AGENT_IDS.filter((id) => id !== 'lm-studio').flatMap((agentId) => {
    const detected = detectedOnDevice(agentId);
    const status =
      snapshot === null || notice !== null
        ? 'no-status'
        : deriveRowConnectionStatus({ agentId, mode: 'external', snapshot, detected });
    if (status === 'not-installed' || status === 'no-status') return [];
    const connection = connections.find((candidate) => candidate.id === agentId);
    const configurable = connection !== undefined && hasConfigurableCell(connection);
    const outdated =
      connection !== undefined &&
      Object.values(connection.cells).some((cell) => cell.state === 'drifted');
    const turnOn =
      status === 'connected' &&
      connection !== undefined &&
      projectMcpNeedsTurningOn({
        agentId,
        mode: 'external',
        snapshot,
        detected,
        projectMcp: connection.cells.projectMcp,
      });
    const action =
      read.access !== 'manage'
        ? null
        : outdated
          ? 'update'
          : status === 'connected' && configurable
            ? 'manage'
            : status === 'not-connected' && configurable
              ? 'connect'
              : null;
    const connected = status === 'connected' && !outdated && !turnOn;
    return [{ agentId, outdated, turnOn, connected, action }];
  });
  return (
    <div
      data-read-state={read.read.kind}
      data-read-failure={connectionsReadFailure(read.read) ?? undefined}
    >
      <SettingsSectionLayout
        entry="deviceAgents.tools"
        searchUnit="whole"
        titleRef={title}
        description={t`Add the OpenKnowledge MCP and skill to any agent on your computer.`}
      >
        {read.access === 'manage' ? null : (
          <Alert role="status" className="text-start">
            <TriangleAlert aria-hidden />
            <p>
              {read.access === 'dev-build'
                ? t`This development build can't connect agents, so it won't change the agent setup of your installed OpenKnowledge app.`
                : t`Managing agent connections is unavailable in this build.`}
            </p>
          </Alert>
        )}
        {notice !== null ? (
          <Alert role="presentation" className="text-start">
            <div className="flex w-full items-center justify-between gap-3">
              <span role="status">
                {notice === 'retrying'
                  ? t`Checking your AI tools…`
                  : t`Couldn't check which tools are connected.`}
              </span>
              <Button
                ref={restoreRetryFocus}
                variant="outline-mono"
                size="sm"
                disabled={notice === 'retrying'}
                focusableWhenDisabled
                onClick={() => sendRead({ kind: 'retry-requested' })}
              >{t`Try again`}</Button>
            </div>
          </Alert>
        ) : snapshot === null ? (
          <div className="flex flex-col gap-2">
            <p
              role="status"
              className="text-1sm text-muted-foreground"
            >{t`Checking your AI tools…`}</p>
            <div aria-busy="true">
              <SettingsActionGroup>
                <SettingsActionRowSkeleton />
                <SettingsActionRowSkeleton />
              </SettingsActionGroup>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <SettingsEmpty
            icon={SearchX}
            title={t`No AI tools found on this device.`}
            description={null}
          />
        ) : (
          <SettingsActionGroup>
            {rows.map(({ agentId, outdated, turnOn, connected, action }) => {
              const name = connectionName(agentId);
              const turnOnStep = turnOn && !outdated;
              const statusId = `agent-tool-${agentId}-status`;
              const coverage =
                agentId === 'claude'
                  ? t`Terminal and Claude app Code tab`
                  : agentId === 'codex'
                    ? t`Terminal, IDE and ChatGPT app`
                    : agentId === 'cursor'
                      ? t`Editor and cursor-agent`
                      : null;
              return (
                <fieldset
                  key={agentId}
                  ref={(element) => {
                    if (element === null) rowNodes.current.delete(agentId);
                    else rowNodes.current.set(agentId, element);
                  }}
                  aria-label={name}
                  aria-describedby={statusId}
                  tabIndex={-1}
                  className="min-w-0 focus-visible:outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <SettingsActionRow
                    entry={null}
                    action={
                      <div className="ms-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1">
                        <div
                          id={statusId}
                          aria-live="polite"
                          className="flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground"
                        >
                          {connected ? (
                            <Check aria-hidden className="size-3.5 shrink-0" />
                          ) : (
                            <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
                          )}
                          <span className="min-w-0 wrap-anywhere">
                            {outdated ? t`Outdated` : connected ? t`Connected` : t`Not connected`}
                          </span>
                          {turnOnStep ? (
                            <>
                              {' '}
                              <span className="sr-only">
                                {t`Turn it on in ${name} › Customize › MCPs`}
                              </span>
                            </>
                          ) : null}
                        </div>
                        {action === null ? null : (
                          <Button
                            size="sm"
                            className="shrink-0"
                            variant={action === 'manage' ? 'outline-mono' : 'default'}
                            aria-label={
                              action === 'update'
                                ? t`Update ${name}`
                                : action === 'manage'
                                  ? t`Manage ${name}`
                                  : t`Connect ${name}`
                            }
                            aria-describedby={statusId}
                            onClick={() => chooseConfigure(agentId)}
                          >
                            {action === 'update'
                              ? t`Update`
                              : action === 'manage'
                                ? t`Manage`
                                : t`Connect`}
                          </Button>
                        )}
                      </div>
                    }
                  >
                    <div className="flex items-center gap-2">
                      <ConnectionAgentIcon agentId={agentId} className="size-4" />
                      <SettingsRowLabel label={name} />
                    </div>
                    {coverage === null ? null : (
                      <p className="text-1sm text-muted-foreground">{coverage}</p>
                    )}
                    {turnOnStep ? (
                      <p
                        aria-hidden
                        className="flex items-center gap-1 text-xs text-muted-foreground"
                      >
                        <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
                        <span>{t`Turn it on in ${name} › Customize › MCPs`}</span>
                      </p>
                    ) : null}
                  </SettingsActionRow>
                </fieldset>
              );
            })}
          </SettingsActionGroup>
        )}
      </SettingsSectionLayout>
      {configured === undefined ? null : (
        <ConnectToolDialog
          key={`${promptScope}:${configured.id}:${dialogShown?.attempt ?? 0}`}
          connection={configured}
          open={configureId === configured.id}
          onOpenChange={(open) => {
            if (!open) sendDialog({ kind: 'dismissed' });
          }}
          closeAfterSave={() => sendDialog({ kind: 'saved' })}
          finalFocus={() => {
            const target = rowNodes.current.get(configured.id) ?? title.current;
            target?.focus();
            return false;
          }}
          isInstalled={(id) => resolvePresence(id, snapshot, detectedOnDevice(id)) === 'present'}
          routes={connectedRoutes(configured.id, snapshot)}
          showRouteBadges={rows.some((row) => row.agentId === configured.id && row.connected)}
          onSave={async (parts, alsoRemove) => {
            const answer = await applyConnections(intentsForParts(configured, parts, alsoRemove));
            sendRead({ kind: 'change-answered', answer });
            return answer;
          }}
        />
      )}
    </div>
  );
}
