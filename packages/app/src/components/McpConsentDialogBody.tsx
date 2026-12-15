import type { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { i18n } from '@lingui/core';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type ComponentType,
  type ReactNode,
  type RefObject,
  useId,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { DEVICE_BACKGROUND_PROCESS_SECTION } from '@/cloud-web/settings-sections';
import OkIcon from '@/components/icons/ok.svg?react';
import { RowDisclosure } from '@/components/RowDisclosure';
import { AGENT_CONNECTIONS_SECTION_LABEL } from '@/components/settings/settings-section-labels';
import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Label } from '@/components/ui/base-label';
import { useBackgroundHostIconPlace } from '@/lib/background-host-status';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import type { OkMcpWiringShowPayload } from '@/lib/desktop-bridge-types';
import { type McpConsentStore, mcpConsentStore } from '@/lib/mcp-consent-store';
import { toast } from '@/lib/toast';
import { formatToolList } from '@/lib/tool-list-format';
import { cn } from '@/lib/utils';
import {
  CHOOSING,
  type ConsentEnding,
  consentEndingInFlight,
  transitionConsentSubmission,
} from './mcp-consent-submission-state';

type EditorDetection = OkMcpWiringShowPayload['detectedEditors'][number];
type PathInstallDescriptor = OkMcpWiringShowPayload['pathInstall'];

const SUBTEXT = 'text-1sm leading-normal';
const ROW_SUBTEXT = `${SUBTEXT} ps-6.5 text-muted-foreground`;
const ROW_WARNING = `${SUBTEXT} ps-6.5 text-warning`;
const SECTION_SUBTEXT = `${SUBTEXT} text-muted-foreground`;

export function isPathRowActionable(pathInstall: PathInstallDescriptor): boolean {
  return pathInstall.shellDetected && !pathInstall.alreadyInstalled;
}

export function connectableEditors(
  editors: readonly EditorDetection[],
): readonly EditorDetection[] {
  return editors.filter((e) => e.detected);
}

interface ConsentContentProps {
  className?: string;
  busy: boolean;
  skipAction: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}

interface ConsentRootProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

interface ConsentSurface {
  Root: ComponentType<ConsentRootProps>;
  Content: ComponentType<ConsentContentProps>;
  Header: ComponentType<{ children: ReactNode }>;
  Title: ComponentType<{ className?: string; children: ReactNode }>;
  Description: ComponentType<{ className?: string; children: ReactNode }>;
  Body: ComponentType<{ className?: string; children: ReactNode }>;
  Footer: ComponentType<{ className?: string; children: ReactNode }>;
}

function keepOpenOnEscapeAnInnerLayerHandled(onOpenChange: (open: boolean) => void) {
  return (
    open: boolean,
    details: Pick<DialogPrimitive.Root.ChangeEventDetails, 'reason' | 'event' | 'cancel'>,
  ) => {
    if (details.reason === 'escape-key' && details.event.defaultPrevented) {
      details.cancel();
      return;
    }
    onOpenChange(open);
  };
}

function FirstRunRoot({ onOpenChange, ...props }: ConsentRootProps) {
  return (
    <AlertDialog onOpenChange={keepOpenOnEscapeAnInnerLayerHandled(onOpenChange)} {...props} />
  );
}

function DismissibleRoot({ onOpenChange, ...props }: ConsentRootProps) {
  return <Dialog onOpenChange={keepOpenOnEscapeAnInnerLayerHandled(onOpenChange)} {...props} />;
}

function FirstRunContent({ busy, skipAction, className, ...props }: ConsentContentProps) {
  return (
    <AlertDialogContent
      data-first-run-setup=""
      className={cn('subtle-scrollbar', className)}
      aria-busy={busy}
      initialFocus={skipAction}
      {...props}
    />
  );
}

function DismissibleContent({ busy, skipAction: _skipAction, ...props }: ConsentContentProps) {
  return <DialogContent aria-busy={busy} closeDisabled={busy} {...props} />;
}

const FIRST_RUN_SURFACE: ConsentSurface = {
  Root: FirstRunRoot,
  Content: FirstRunContent,
  Header: AlertDialogHeader,
  Title: AlertDialogTitle,
  Description: AlertDialogDescription,
  Body: AlertDialogBody,
  Footer: AlertDialogFooter,
};

const DISMISSIBLE_SURFACE: ConsentSurface = {
  Root: DismissibleRoot,
  Content: DismissibleContent,
  Header: DialogHeader,
  Title: DialogTitle,
  Description: DialogDescription,
  Body: DialogBody,
  Footer: DialogFooter,
};

export interface McpConsentDialogBodyProps {
  store?: McpConsentStore;
  toast?: ToastImpl;
  payload?: OkMcpWiringShowPayload;
}

export interface ToastImpl {
  error(message: string, options?: { duration?: number }): void;
  warning(message: string): void;
  message(message: string): void;
}

const defaultToast: ToastImpl = {
  error: (message, options) =>
    toast.show({
      title: message,
      tone: 'error',
      lifetime:
        options?.duration === Infinity
          ? { kind: 'until-closed' }
          : { kind: 'timed', ms: options?.duration },
    }),
  warning: (message) =>
    toast.show({ title: message, tone: 'warning', lifetime: { kind: 'until-closed' } }),
  message: (message) => toast.show({ title: message }),
};

export function McpConsentDialogBody({
  store = mcpConsentStore,
  toast = defaultToast,
  payload,
}: McpConsentDialogBodyProps = {}) {
  const subscribed = useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
  const snapshot = payload ?? subscribed;

  const [seenSnapshot, setSeenSnapshot] = useState(snapshot);
  const [requestKey, setRequestKey] = useState(0);
  if (snapshot !== seenSnapshot) {
    setSeenSnapshot(snapshot);
    if (snapshot !== null) setRequestKey((n) => n + 1);
  }

  if (!snapshot) return null;
  return <McpConsentDialogForm key={requestKey} payload={snapshot} store={store} toast={toast} />;
}

interface McpConsentDialogFormProps {
  payload: OkMcpWiringShowPayload;
  store: McpConsentStore;
  toast: ToastImpl;
}

function McpConsentDialogForm({ payload, store, toast }: McpConsentDialogFormProps) {
  const { t } = useLingui();
  const pathInstall = payload.pathInstall;
  const globalSkills = payload.globalSkills;
  const skillsOffered = globalSkills.some((skill) => skill.paths.length > 0);
  const pathActionable = isPathRowActionable(pathInstall);
  const commandName = pathInstall.commandName ?? okCliCommandName();
  const editors = connectableEditors(payload.detectedEditors);
  const hasEditors = editors.length > 0;
  const replacing = editors.filter((e) => e.willReplace);
  const replacingAll = replacing.length > 0 && replacing.length === editors.length;
  const connectToolList = formatToolList(
    editors.map((e) => e.label),
    i18n.locale,
  );
  const firstRun = payload.origin === 'first-run';
  const agentSetupPreselected = !firstRun;
  const [connectChecked, setConnectChecked] = useState(agentSetupPreselected);
  const [skillsChecked, setSkillsChecked] = useState(agentSetupPreselected);
  const connecting = connectChecked && hasEditors;
  const installingSkills = skillsChecked && skillsOffered;
  const agentSetupSelected = connecting || installingSkills;
  const [pathChecked, setPathChecked] = useState(true);
  const [keepRunningChecked, setKeepRunningChecked] = useState(true);
  const iconPlace = useBackgroundHostIconPlace();
  const [submission, sendSubmission] = useReducer(transitionConsentSubmission, CHOOSING);
  const mcpRowShown = hasEditors;
  const discoveryRowShown = globalSkills.length > 0;
  const agentConnectionsLabel = t(AGENT_CONNECTIONS_SECTION_LABEL);
  const settingsPointer = t({
    message: `This can be configured in Settings > ${agentConnectionsLabel}`,
    comment:
      'Toast after first-launch setup ends without connecting AI tools; agentConnectionsLabel is the Settings sidebar pane name',
  });
  const busyAction = consentEndingInFlight(submission);
  const busy = busyAction !== null;
  const idPrefix = useId();
  const skipAction = useRef<HTMLButtonElement>(null);
  const showReplaceWarning = connectChecked && replacing.length > 0;
  const showExistingStatus = !connectChecked && replacing.length > 0;
  const replacingToolList = formatToolList(
    replacing.map((e) => e.label),
    i18n.locale,
  );

  function begin(ending: ConsentEnding): boolean {
    const event = { kind: 'ended', ending } as const;
    if (transitionConsentSubmission(submission, event) === submission) return false;
    sendSubmission(event);
    return true;
  }

  async function onContinue() {
    if (keepRunningPending) return;
    if (!begin('finish')) return;
    const result = await store.confirm({
      editorIds: connecting ? editors.map((e) => e.id) : [],
      pathInstall: pathActionable ? pathChecked : undefined,
      skills: installingSkills ? globalSkills.map((s) => s.id) : undefined,
      ...(keepRunningShown && keepRunningChecked ? { showIconAndStartAtLogin: true } : {}),
    });
    if (!result.ok) {
      toast.error(result.error);
      sendSubmission({ kind: 'save-refused' });
      return;
    }
    const backgroundSection = t(DEVICE_BACKGROUND_PROCESS_SECTION.label);
    if (result.showIconAndStartAtLoginNotApplied === 'icon')
      toast.error(
        iconPlace === 'none'
          ? t({
              message: `Couldn't keep running in the background or turn on Start at login. Turn them on in Settings > ${backgroundSection}.`,
              comment:
                'Toast after first-launch setup on a Linux desktop with no system tray, when the ticked checkbox could not keep the app running in the background, so Start at login was not tried either; backgroundSection is the Settings sidebar pane name',
            })
          : t({
              message: `Couldn't turn on the icon or Start at login. Turn them on in Settings > ${backgroundSection}.`,
              comment:
                'Toast after first-launch setup when the ticked background checkbox could not turn on its icon, so Start at login was not tried either; backgroundSection is the Settings sidebar pane name',
            }),
        { duration: Infinity },
      );
    if (result.showIconAndStartAtLoginNotApplied === 'start-at-login')
      toast.error(
        t({
          message: `Couldn't turn on Start at login. Turn it on in Settings > ${backgroundSection}.`,
          comment:
            'Toast after first-launch setup when the icon was turned on but Start at login could not be; backgroundSection is the Settings sidebar pane name',
        }),
        { duration: Infinity },
      );
    if (result.showIconAndStartAtLoginNotApplied === 'start-at-login-held')
      toast.warning(
        t({
          message: `Start at login needs approval. Allow it in Settings > ${backgroundSection}.`,
          comment:
            'Toast after first-launch setup on macOS when the icon was turned on but macOS holds Start at login until the person allows it in System Settings; backgroundSection is the Settings sidebar pane name',
        }),
      );
    if (!connecting) {
      toast.message(settingsPointer);
    }
  }

  const keepRunningOffered = payload.showIconAndStartAtLoginOffered === true;
  const keepRunningShown = keepRunningOffered && iconPlace !== null;
  const keepRunningPending = keepRunningOffered && iconPlace === null;
  const cliOnlyHint = firstRun && pathActionable && pathChecked && !agentSetupSelected;
  const Surface = firstRun ? FIRST_RUN_SURFACE : DISMISSIBLE_SURFACE;

  function onDismiss(): void {
    store.dismiss();
  }

  async function onSkip() {
    if (!begin('skip')) return;
    const result = await store.skip();
    if (result.ok) {
      toast.message(settingsPointer);
    } else {
      toast.error(result.error);
      sendSubmission({ kind: 'save-refused' });
    }
  }

  function onOpenChange(open: boolean) {
    if (open || busy) return;
    if (firstRun) void onSkip();
    else onDismiss();
  }

  return (
    <Surface.Root open onOpenChange={onOpenChange}>
      <Surface.Content className="sm:max-w-2xl md:max-w-3xl" busy={busy} skipAction={skipAction}>
        <Surface.Header>
          <Surface.Title className="flex flex-col gap-4.5 text-2xl tracking-tighter">
            <OkIcon className="size-10 shrink-0" aria-hidden />
            {firstRun ? (
              <span className="flex flex-col gap-1.5">
                <span className="uppercase font-mono font-normal text-2xs text-muted-foreground tracking-widest">
                  <Trans>Welcome to OpenKnowledge</Trans>
                </span>
                <Trans>Let's get set up.</Trans>
              </span>
            ) : (
              <span>
                <Trans>Customize your OpenKnowledge experience.</Trans>
              </span>
            )}
          </Surface.Title>
          {firstRun && (
            <Surface.Description className="sr-only">
              <Trans>Customize your OpenKnowledge experience.</Trans>
            </Surface.Description>
          )}
        </Surface.Header>

        <Surface.Body className="flex flex-col gap-5 min-h-0 pb-2">
          {(pathInstall.shellDetected || pathInstall.alreadyInstalled) && (
            <div className="flex flex-col gap-1.5">
              <h3 className="text-sm font-medium text-foreground">
                <Trans comment="Section label above the shell-PATH toggle in the first-launch dialog">
                  Terminal
                </Trans>
              </h3>
              <div
                className={cn(
                  'relative overflow-hidden rounded-lg border border-border bg-card/50 px-4 py-3',
                  pathActionable && 'hover:bg-accent',
                )}
              >
                <Label
                  htmlFor={`${idPrefix}-path`}
                  className={
                    pathActionable
                      ? 'flex min-w-0 cursor-pointer flex-col items-start gap-1 font-normal'
                      : 'flex min-w-0 flex-col items-start gap-1 font-normal'
                  }
                >
                  <span className="flex w-full items-center gap-2.5">
                    <Checkbox
                      id={`${idPrefix}-path`}
                      checked={pathActionable ? pathChecked : true}
                      disabled={busy || !pathActionable}
                      onCheckedChange={() => setPathChecked((prev) => !prev)}
                      data-testid="mcp-consent-path-checkbox"
                    />
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 pe-28 text-sm font-medium text-foreground">
                      <Trans comment="Toggle in the first-launch dialog that adds the openknowledge CLI to the user's shell PATH">
                        Add the <code className="inline-code text-1sm!">{commandName}</code> command
                        to your terminal
                      </Trans>
                    </span>
                  </span>
                  {pathActionable && (
                    <span className={ROW_SUBTEXT}>
                      <Trans>
                        Run <code className="inline-code text-xs!">{commandName}</code> to use
                        OpenKnowledge from your terminal.
                      </Trans>
                    </span>
                  )}
                  {!pathActionable && (
                    <span className={ROW_SUBTEXT} data-testid="mcp-consent-path-status">
                      {t`Already set up — ${commandName} is available in your terminal`}
                    </span>
                  )}
                </Label>
                {pathActionable && (
                  <RowDisclosure title={t`Adds a managed block to`} testId="mcp-consent-path-info">
                    <span className="wrap-break-word" data-testid="mcp-consent-path-status">
                      {pathInstall.rcFilesToTouch.map((file) => (
                        <span key={file} className="block">
                          <code className="break-all">{file}</code>
                        </span>
                      ))}
                    </span>
                  </RowDisclosure>
                )}
              </div>
            </div>
          )}

          {(hasEditors || discoveryRowShown) && (
            <div className="flex flex-col gap-1.5">
              <h3 className="text-sm font-medium text-foreground">
                <Trans comment="Section label above the AI-tools checkboxes in the first-launch dialog">
                  Connect your AI tools
                </Trans>
              </h3>
              {hasEditors ? (
                <p className={cn(SECTION_SUBTEXT, 'mb-1')}>
                  <Trans comment="Static Cloud first-launch line under the AI-tools section label; CLI is the terminal command above, Skill and MCP are the checkboxes below. It never changes with the selection">
                    Recommended: CLI and Skill
                  </Trans>
                </p>
              ) : null}
              <div className="flex flex-col gap-2">
                {mcpRowShown ? (
                  <div className="relative overflow-hidden rounded-lg border border-border bg-card/50 px-4 py-3 hover:bg-accent">
                    <Label
                      htmlFor={`${idPrefix}-connect`}
                      className="flex min-w-0 cursor-pointer flex-col items-start gap-1 font-normal"
                    >
                      <span className="flex w-full items-center gap-2.5">
                        <Checkbox
                          id={`${idPrefix}-connect`}
                          checked={connectChecked}
                          disabled={busy}
                          onCheckedChange={() => setConnectChecked((prev) => !prev)}
                          data-testid="mcp-consent-connect-checkbox"
                        />
                        <span
                          className="flex min-w-0 flex-1 items-center gap-1.5 pe-28 text-sm font-medium text-foreground"
                          data-testid="mcp-consent-connect-summary"
                        >
                          <Trans comment="Cloud first-launch checkbox that adds the OpenKnowledge MCP server to every detected AI tool's user config; optional is a static label">
                            Add the OpenKnowledge MCP server to your AI tools (optional)
                          </Trans>
                        </span>
                      </span>
                      <span className={ROW_SUBTEXT}>
                        <Trans comment="Subtext under the Cloud first-launch MCP checkbox; connectToolList names the detected AI tools">
                          For <span className="font-medium text-foreground">{connectToolList}</span>
                          , in every brain on this computer.
                        </Trans>
                      </span>
                      {showExistingStatus && (
                        <span className={ROW_SUBTEXT} data-testid="mcp-consent-connect-existing">
                          {t({
                            message: `Already connected to ${replacingToolList}`,
                            comment:
                              'Status under the unticked AI-tools checkbox; replacingToolList names the tools that already have an OpenKnowledge MCP entry, which stay as they are while the box is unticked',
                          })}
                        </span>
                      )}
                      {showReplaceWarning && (
                        <span
                          className={ROW_WARNING}
                          data-testid="mcp-consent-connect-replace-warning"
                        >
                          {replacingAll
                            ? t`Replaces the OpenKnowledge entry each of them already has.`
                            : t`Replaces the existing OpenKnowledge entry in ${formatToolList(
                                replacing.map((e) => e.label),
                                i18n.locale,
                              )}`}
                        </span>
                      )}
                    </Label>
                    <RowDisclosure title={t`Writes an entry to`} testId="mcp-consent-connect-info">
                      <span
                        className="flex flex-col gap-2"
                        data-testid="mcp-consent-connect-details"
                      >
                        {editors.map((editor) => (
                          <span key={editor.id} className="flex min-w-0 flex-col">
                            <span className="font-medium">{editor.label}</span>
                            <span className="wrap-break-word opacity-75">
                              <code className="break-all">
                                {editor.configPath ?? t`unavailable on this platform`}
                              </code>
                            </span>
                          </span>
                        ))}
                      </span>
                    </RowDisclosure>
                  </div>
                ) : null}

                {discoveryRowShown && (
                  <div
                    className={cn(
                      'relative overflow-hidden rounded-lg border border-border bg-card/50 px-4 py-3',
                      skillsOffered && 'hover:bg-accent',
                    )}
                  >
                    <Label
                      htmlFor={`${idPrefix}-skills`}
                      className={cn(
                        'flex min-w-0 flex-col items-start gap-1 font-normal',
                        skillsOffered && 'cursor-pointer',
                      )}
                    >
                      <span className="flex w-full items-center gap-2.5">
                        <Checkbox
                          id={`${idPrefix}-skills`}
                          checked={installingSkills}
                          disabled={busy || !skillsOffered}
                          onCheckedChange={() => setSkillsChecked((prev) => !prev)}
                          data-testid="mcp-consent-skill-checkbox"
                        />
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 pe-28 text-sm font-medium text-foreground">
                          <Trans comment="Cloud first-launch checkbox that installs the user-global OpenKnowledge skill">
                            Skill
                          </Trans>
                        </span>
                      </span>
                      <span className={ROW_SUBTEXT}>
                        <Trans comment="Subtext under the discovery-skill checkbox">
                          Help your agents discover and use OpenKnowledge in any brain.
                        </Trans>
                      </span>
                    </Label>
                    {skillsOffered && (
                      <RowDisclosure title={t`Adds these folders`} testId="mcp-consent-skill-info">
                        <span
                          className="flex flex-col gap-2"
                          data-testid="mcp-consent-skill-details"
                        >
                          {globalSkills.map((skill) => (
                            <span key={skill.id} className="flex min-w-0 flex-col gap-0.5">
                              {globalSkills.length > 1 && (
                                <span className="font-medium">{skill.name}</span>
                              )}
                              {skill.paths.map((path) => (
                                <span key={path} className="wrap-break-word opacity-75">
                                  <code className="break-all">{path}</code>
                                </span>
                              ))}
                            </span>
                          ))}
                        </span>
                      </RowDisclosure>
                    )}
                  </div>
                )}

                <p className={cliOnlyHint ? SECTION_SUBTEXT : 'sr-only'} role="status">
                  {cliOnlyHint && (
                    <span data-testid="mcp-consent-cli-only-hint">
                      <Trans comment="Non-blocking Cloud first-launch hint shown while only the terminal command is selected">
                        The CLI works better with the Skill.
                      </Trans>
                    </span>
                  )}
                </p>

                <p className={agentSetupSelected ? SECTION_SUBTEXT : 'sr-only'} role="status">
                  {agentSetupSelected && (
                    <span data-testid="mcp-consent-restart-hint">
                      <Trans comment="Cloud first-launch line under the AI-tools section">
                        Restart open sessions in your AI tools to pick this up.
                      </Trans>
                    </span>
                  )}
                </p>

                {!hasEditors && (
                  <p className={SECTION_SUBTEXT} data-testid="mcp-consent-no-tools">
                    <Trans comment="Shown in place of the AI-tools checkbox when no AI tool was detected; agentConnectionsLabel is the Settings sidebar pane name">
                      No AI tools detected yet. Once you install one, connect it from Settings &gt;{' '}
                      {agentConnectionsLabel}.
                    </Trans>
                  </p>
                )}
              </div>
            </div>
          )}
          {keepRunningShown ? (
            <div className="flex items-start gap-2 text-xs leading-normal text-muted-foreground">
              <Checkbox
                id={`${idPrefix}-keep-running`}
                checked={keepRunningChecked}
                disabled={busy}
                onCheckedChange={() => setKeepRunningChecked((prev) => !prev)}
                aria-describedby={`${idPrefix}-keep-running-line`}
              />
              <span className="flex flex-wrap items-baseline gap-x-1.5">
                <Label
                  htmlFor={`${idPrefix}-keep-running`}
                  className="cursor-pointer text-xs font-normal leading-normal text-foreground"
                >
                  {iconPlace === 'menu-bar' ? (
                    <Trans comment="Cloud first-launch checkbox on macOS that turns on the menu bar icon and starts the app when the person logs in">
                      Add menu bar icon and start at login
                    </Trans>
                  ) : iconPlace === 'tray' ? (
                    <Trans comment="Cloud first-launch checkbox on Windows and Linux that turns on the system tray icon and starts the app when the person logs in">
                      Add system tray icon and start at login
                    </Trans>
                  ) : (
                    <Trans comment="Cloud first-launch checkbox on a Linux desktop with no system tray: it keeps the app running after its windows close and starts it when the person logs in">
                      Keep running in the background and start at login
                    </Trans>
                  )}
                </Label>
                <span aria-hidden="true">·</span>
                <span id={`${idPrefix}-keep-running-line`}>
                  <Trans comment="Line under the Cloud first-launch checkbox that keeps the app running after its windows close">
                    Keeps folders syncing after you close the app
                  </Trans>
                </span>
              </span>
            </div>
          ) : null}
        </Surface.Body>
        <Surface.Footer className="sm:justify-between">
          {firstRun ? (
            <AlertDialogCancel
              ref={skipAction}
              variant="ghost-mono"
              aria-disabled={busy}
              className="-ms-2.5 tracking-wide aria-disabled:pointer-events-none aria-disabled:opacity-50"
              data-testid="mcp-consent-skip"
            >
              {busyAction === 'skip' ? (
                <Trans>Working</Trans>
              ) : (
                <Trans comment="Secondary footer action that dismisses first-launch setup without writing any config">
                  Skip for now
                </Trans>
              )}
            </AlertDialogCancel>
          ) : (
            <Button
              variant="ghost-mono"
              disabled={busy}
              className="-ms-2.5 tracking-wide"
              data-testid="mcp-consent-skip"
              onClick={onDismiss}
            >
              <Trans>Cancel</Trans>
            </Button>
          )}
          <Button
            onClick={() => void onContinue()}
            aria-disabled={busy || keepRunningPending}
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
            data-testid="mcp-consent-add"
          >
            {busyAction === 'finish' ? (
              <Trans>Working</Trans>
            ) : (
              <Trans comment="Primary button that applies the first-launch setup choices">
                Finish setup
              </Trans>
            )}
          </Button>
        </Surface.Footer>
      </Surface.Content>
    </Surface.Root>
  );
}

export default McpConsentDialogBody;
