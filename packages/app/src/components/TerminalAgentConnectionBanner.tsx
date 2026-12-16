import { agentIdForTerminalCli, getAgentRecord } from '@inkeep/openknowledge-core/agent-registry';
import { TERMINAL_CLIS, type TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { useLingui } from '@lingui/react/macro';
import { TriangleAlert } from 'lucide-react';
import { use, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import {
  type ApplyAgentConnectionsResult,
  applyAgentConnectionIntents,
  subscribeAgentConnectionChanges,
} from '@/lib/agent-connections';
import { ConnectToolDialog } from '@/settings/sections/ConnectToolDialog';
import {
  type ApplyConnections,
  connectionsFromSnapshot,
  intentsForParts,
} from './settings/AgentConnectionDialogs';
import { deriveRowConnectionStatus } from './settings/agent-connection-status';
import {
  CONNECTIONS_READ_DEADLINE_MS,
  type ConnectionsRead,
  connectionsReadAwaiting,
  connectionsReadFailure,
  FIRST_CONNECTIONS_READ,
  transitionConnectionsRead,
} from './settings/agent-connections-read-state';
import { FocusLostFromBanner, TerminalNoticeBanner } from './TerminalNoticeBanner';

function checkFailed(read: ConnectionsRead): boolean {
  const failure = connectionsReadFailure(read);
  return failure !== null && failure !== 'no-facts';
}

export function TerminalAgentConnectionBanner({
  cli,
  onRestart,
  applyConnections = applyAgentConnectionIntents,
}: {
  cli: TerminalCli;
  onRestart: () => void;
  applyConnections?: ApplyConnections;
}) {
  const { t } = useLingui();
  const [connectionsRead, sendRead] = useReducer(transitionConnectionsRead, FIRST_CONNECTIONS_READ);
  const [notConnectedDismissed, setNotConnectedDismissed] = useState(false);
  const [open, setOpen] = useState(false);
  const actionRef = useRef<HTMLButtonElement>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const agentId = agentIdForTerminalCli(cli);
  const { displayName } = TERMINAL_CLIS[cli];

  const { read } = connectionsRead;
  const snapshot = read.snapshot;
  const awaitedAttempt = connectionsReadAwaiting(read);

  const focusLostFromStack = use(FocusLostFromBanner);

  function focusReplacementAction() {
    if (actionRef.current?.isConnected === true) actionRef.current.focus();
    else focusLostFromStack();
  }

  function receiveInstall(result: ApplyAgentConnectionsResult) {
    sendRead({ kind: 'change-answered', answer: result });
    if (
      result.report.actions.some(
        (step) =>
          (step.agentId === agentId ||
            (agentId !== undefined &&
              getAgentRecord(step.agentId)
                ?.satisfiers.find((satisfier) => satisfier.id === step.satisfierId)
                ?.sharedWith.includes(agentId))) &&
          step.desired === 'present' &&
          (step.action === 'written' || step.action === 'overwritten'),
      )
    )
      setRestartRequired(true);
  }

  const receiveExternalInstall = useEffectEvent(receiveInstall);
  useEffect(() => subscribeAgentConnectionChanges(receiveExternalInstall), []);

  useEffect(() => {
    if (awaitedAttempt === null) return;
    const attempt = awaitedAttempt;
    let live = true;
    const deadline = setTimeout(
      () => sendRead({ kind: 'deadline-passed', attempt }),
      CONNECTIONS_READ_DEADLINE_MS,
    );
    applyConnections([]).then(
      (answer) => {
        if (live) sendRead({ kind: 'read-answered', attempt, answer });
      },
      () => {
        if (live) sendRead({ kind: 'read-threw', attempt });
      },
    );
    return () => {
      live = false;
      clearTimeout(deadline);
    };
  }, [applyConnections, awaitedAttempt]);

  if (agentId === undefined) return null;
  const connection =
    snapshot === null
      ? undefined
      : connectionsFromSnapshot(snapshot, {
          forceDetected: [agentId],
        }).find((entry) => entry.id === agentId);

  const status =
    snapshot === null
      ? null
      : deriveRowConnectionStatus({
          agentId,
          mode: 'terminal',
          snapshot,
          detected: true,
        });

  const manageable = connectionsRead.access === 'manage';
  const checkingAgain = read.kind === 'checking';
  const connectionCheckFailed = manageable && (checkFailed(read) || status === 'no-status');

  return (
    <FocusLostFromBanner value={focusReplacementAction}>
      <div
        className="contents"
        data-read-state={read.kind}
        data-read-failure={connectionsReadFailure(read) ?? undefined}
      >
        {connectionCheckFailed && !restartRequired ? (
          <TerminalNoticeBanner
            testId="terminal-connection-check-failed-banner"
            icon={
              checkingAgain ? <Spinner className="size-4 shrink-0" aria-hidden="true" /> : undefined
            }
            action={
              <Button
                size="sm"
                aria-disabled={checkingAgain || undefined}
                className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
                onClick={() => sendRead({ kind: 'retry-requested' })}
              >{t`Try again`}</Button>
            }
          >
            {checkingAgain
              ? t`Checking your AI tools…`
              : t`Couldn't check which tools are connected.`}
          </TerminalNoticeBanner>
        ) : null}
        {status === 'not-connected' &&
        manageable &&
        connection !== undefined &&
        !connectionCheckFailed &&
        !notConnectedDismissed &&
        !restartRequired ? (
          <TerminalNoticeBanner
            testId="terminal-readiness-banner"
            onDismiss={() => setNotConnectedDismissed(true)}
            icon={<TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />}
            action={
              <Button ref={actionRef} size="sm" onClick={() => setOpen(true)}>
                {t`Connect tools`}
              </Button>
            }
          >
            {t`${displayName} is installed, but OpenKnowledge tools aren't connected to it yet.`}
          </TerminalNoticeBanner>
        ) : null}
        {restartRequired ? (
          <TerminalNoticeBanner
            testId="terminal-restart-banner"
            onDismiss={() => setRestartRequired(false)}
            icon={<TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />}
            action={
              <Button ref={actionRef} size="sm" onClick={onRestart}>
                {t`Restart terminal`}
              </Button>
            }
          >
            {t`Restart this terminal session to use the newly installed OpenKnowledge tools.`}
          </TerminalNoticeBanner>
        ) : null}
        {open && connection !== undefined ? (
          <ConnectToolDialog
            connection={connection}
            open
            onOpenChange={setOpen}
            finalFocus={() => actionRef.current ?? true}
            onSave={async (parts, alsoRemove) => {
              const result = await applyConnections(intentsForParts(connection, parts, alsoRemove));
              receiveInstall(result);
              return result;
            }}
          />
        ) : null}
      </div>
    </FocusLostFromBanner>
  );
}
