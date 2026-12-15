import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { isCloudBrainRoot } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type AssembleHandoffPromptInput,
  assembleHandoffPrompt,
  type BrainReadRoute,
  type ComposeSelection,
  type CreateScenario,
  composeAskPrompt,
  composeCreatePrompt,
  composeEmptySpacePrompt,
  composeFilePrompt,
  composeFolderPrompt,
  composeSelectionPrompt,
  composeSkillPrompt,
  composeTerminalBareLaunchPrompt,
  composeThreadBareLaunchPrompt,
  composeThreadCreatePrompt,
  type DocContext,
  type HandoffOutcome,
  type HandoffPayload,
  type HandoffScope,
  type HandoffTarget,
  type InstallState,
  OK_TERMINAL_SURFACE_PREAMBLE,
  OK_THREAD_SURFACE_PREAMBLE,
  type PromptTransport,
  type TargetData,
  TERMINAL_CLIS,
  type TerminalCli,
  withBrainName,
  withSkillPointer,
} from '@inkeep/openknowledge-core/handoff';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { t } from '@lingui/core/macro';
import { type Brain, docNameToRelativePath, joinBrainPath } from '@/lib/brain-paths';
import { dispatchHandoff as defaultDispatchHandoff } from '@/lib/handoff/dispatch';
import { openExternal as defaultOpenExternal } from '@/lib/handoff/open-external';
import { KNOWN_TARGETS } from '@/lib/handoff/targets';
import {
  recordHandoff as defaultRecordHandoff,
  type HandoffHost,
  type HandoffStatsLine,
} from '@/lib/handoff/telemetry';
import { toast } from '@/lib/toast';
import { useExternalHandoffGate } from './ExternalHandoffGate';
import { type AgentThreadLaunchDetail, requestAgentThreadLaunch } from './thread-launch-events';
import '@/lib/desktop-bridge-types';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { getBrainScope, getShownBrain } from '@/lib/brain-scope';

interface SelectionContext {
  readonly relativePath: string;
  readonly instruction: string;
  readonly selectionMarkdown: string;
}

interface AskContext {
  readonly relativePath: string;
  readonly instruction: string;
}

type ComposeContext =
  | {
      readonly scope: 'doc';
      readonly docRelativePath: string;
      readonly selection?: ComposeSelection;
      readonly instruction: string;
      readonly mentions: readonly string[];
    }
  | {
      readonly scope: 'folder';
      readonly folderRelativePath: string;
      readonly instruction: string;
      readonly mentions: readonly string[];
    }
  | {
      readonly scope: 'project';
      readonly instruction: string;
      readonly mentions: readonly string[];
    };

export interface HandoffDispatchInput {
  readonly docContext: DocContext | null;
  readonly folderRelativePath?: string;
  readonly selection?: SelectionContext;
  readonly skill?: { readonly name: string; readonly scope: SkillScope };
  readonly ask?: AskContext;
  readonly compose?: ComposeContext;
  readonly createDescription?: string;
  readonly createScenario?: CreateScenario;
  readonly createMentions?: readonly string[];
  readonly instruction?: string;
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
  readonly projectDir: string;
  readonly docPath: string;
  readonly brainName?: string;
}

export function buildHandoffInput(args: {
  readonly docName: string | null;
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.docName || !args.workspace) return null;
  const relativePath = docNameToRelativePath(args.docName);
  const { contentDir, pathSeparator } = args.workspace;
  return {
    docContext: { relativePath },
    projectDir: contentDir,
    docPath: joinBrainPath(contentDir, relativePath, pathSeparator),
  };
}

export function buildBrainScopedHandoffInput(args: {
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.workspace?.contentDir) return null;
  return {
    docContext: null,
    projectDir: args.workspace.contentDir,
    docPath: '',
  };
}

function composerBrain(workspace: Brain | null): Brain | null {
  if (workspace?.contentDir) return workspace;
  const desktop = typeof window === 'undefined' ? undefined : window.okDesktop;
  if (desktop === undefined) return null;
  if (getCloudBrain() === null && getShownBrain() !== null) return null;
  return { contentDir: '', pathSeparator: desktop.platform === 'win32' ? '\\' : '/' };
}

function cloudBrainField(workspace: Brain): { readonly brainName?: string } {
  if (workspace.contentDir !== '') return {};
  const [scope, name] =
    brainPathPrefix(getBrainScope().brainPath ?? '')
      ?.split('/')
      .slice(1) ?? [];
  return scope === undefined || name === undefined || isCloudBrainRoot(scope)
    ? {}
    : { brainName: `${scope}/${name}` };
}

interface CreateHandoffRequest {
  readonly description: string;
  readonly scenario: CreateScenario;
  readonly mentions: readonly string[];
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
}

export function buildThreadLaunchInput(args: CreateHandoffRequest): HandoffDispatchInput {
  return {
    docContext: null,
    createDescription: args.description,
    createScenario: args.scenario,
    createMentions: args.mentions,
    ...(args.attachments !== undefined && args.attachments.length > 0
      ? { attachments: args.attachments }
      : {}),
    ...(args.attachmentDraftId === undefined ? {} : { attachmentDraftId: args.attachmentDraftId }),
    projectDir: '',
    docPath: '',
  };
}

export function buildCreateHandoffInput(
  args: CreateHandoffRequest & { readonly workspace: Brain | null },
): HandoffDispatchInput | null {
  const workspace = composerBrain(args.workspace);
  if (workspace === null) return null;
  return {
    ...buildThreadLaunchInput(args),
    projectDir: workspace.contentDir,
    ...cloudBrainField(workspace),
  };
}

export function openInstallUrl(target: TargetData): Promise<void> {
  return defaultOpenExternal(target.installUrl).then(() => undefined);
}

export function buildFolderHandoffInput(args: {
  readonly folderRelativePath: string;
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.workspace?.contentDir) return null;
  if (!args.folderRelativePath) return null;
  return {
    docContext: null,
    folderRelativePath: args.folderRelativePath,
    projectDir: args.workspace.contentDir,
    docPath: '',
  };
}

export function buildSelectionHandoffInput(args: {
  readonly docName: string | null;
  readonly workspace: Brain | null;
  readonly instruction: string;
  readonly selectionMarkdown: string;
}): HandoffDispatchInput | null {
  if (!args.docName || !args.workspace) return null;
  if (!args.selectionMarkdown) return null;
  const relativePath = docNameToRelativePath(args.docName);
  const { contentDir, pathSeparator } = args.workspace;
  return {
    docContext: null,
    selection: {
      relativePath,
      instruction: args.instruction,
      selectionMarkdown: args.selectionMarkdown,
    },
    projectDir: contentDir,
    docPath: joinBrainPath(contentDir, relativePath, pathSeparator),
  };
}

export function buildSkillHandoffInput(args: {
  readonly skillName: string;
  readonly scope: SkillScope;
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.workspace?.contentDir || !args.skillName) return null;
  return {
    docContext: null,
    skill: { name: args.skillName, scope: args.scope },
    projectDir: args.workspace.contentDir,
    docPath: '',
  };
}

export function buildAskHandoffInput(args: {
  readonly docName: string | null;
  readonly workspace: Brain | null;
  readonly instruction: string;
}): HandoffDispatchInput | null {
  if (!args.docName || !args.workspace) return null;
  const relativePath = docNameToRelativePath(args.docName);
  const { contentDir, pathSeparator } = args.workspace;
  return {
    docContext: null,
    ask: {
      relativePath,
      instruction: args.instruction,
    },
    projectDir: contentDir,
    docPath: joinBrainPath(contentDir, relativePath, pathSeparator),
  };
}

export function buildComposerHandoffInput(args: {
  readonly docName: string | null;
  readonly docRelativePath?: string;
  readonly folderRelativePath?: string;
  readonly workspace: Brain | null;
  readonly instruction: string;
  readonly mentions: readonly string[];
  readonly selection?: ComposeSelection;
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
}): HandoffDispatchInput | null {
  const workspace = composerBrain(args.workspace);
  if (workspace === null) return null;
  const { contentDir, pathSeparator } = workspace;
  const brainField = cloudBrainField(workspace);
  const draftField =
    args.attachmentDraftId === undefined ? {} : { attachmentDraftId: args.attachmentDraftId };
  const attachmentsField =
    args.attachments !== undefined && args.attachments.length > 0
      ? { attachments: args.attachments }
      : {};
  if (args.docName) {
    const relativePath = args.docRelativePath ?? docNameToRelativePath(args.docName);
    const base = {
      scope: 'doc' as const,
      docRelativePath: relativePath,
      instruction: args.instruction,
      mentions: args.mentions,
    };
    const compose: ComposeContext =
      args.selection !== undefined ? { ...base, selection: args.selection } : base;
    return {
      docContext: null,
      compose,
      ...attachmentsField,
      ...draftField,
      projectDir: contentDir,
      docPath: joinBrainPath(contentDir, relativePath, pathSeparator),
      ...brainField,
    };
  }
  if (args.folderRelativePath) {
    return {
      docContext: null,
      compose: {
        scope: 'folder',
        folderRelativePath: args.folderRelativePath,
        instruction: args.instruction,
        mentions: args.mentions,
      },
      ...attachmentsField,
      ...draftField,
      projectDir: contentDir,
      docPath: '',
      ...brainField,
    };
  }
  return {
    docContext: null,
    compose: {
      scope: 'project',
      instruction: args.instruction,
      mentions: args.mentions,
    },
    ...attachmentsField,
    ...draftField,
    projectDir: contentDir,
    docPath: '',
    ...brainField,
  };
}

export function buildSelectionOrDocHandoffInput(args: {
  readonly docName: string | null;
  readonly workspace: Brain | null;
  readonly instruction: string;
  readonly selectionMarkdown: string;
}): HandoffDispatchInput | null {
  return buildSelectionHandoffInput(args) ?? buildHandoffInput(args);
}

export interface ToastAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface ToastSurface {
  success(message: string): void;
  error(message: string, options?: { action?: ToastAction }): void;
}

export interface HandoffDispatchDeps {
  readonly dispatchHandoff: (payload: HandoffPayload) => Promise<HandoffOutcome>;
  readonly recordHandoff: (line: HandoffStatsLine) => Promise<void>;
  readonly toast: ToastSurface;
  readonly now: () => Date;
  readonly isElectronHost: () => boolean;
  readonly getDisplayName: (target: HandoffTarget) => string;
}

export const MAX_DISPATCH_ATTEMPTS = 3;

export function successToastMessage(displayName: string): string {
  return `Opened in ${displayName}.`;
}

export function errorToastMessage(displayName: string, attempt = 1): string {
  if (attempt >= MAX_DISPATCH_ATTEMPTS) {
    return t`Couldn't reach ${displayName} — please try again later.`;
  }
  if (attempt === MAX_DISPATCH_ATTEMPTS - 1) {
    return t`Still couldn't reach ${displayName} — try one more time?`;
  }
  return t`Couldn't reach ${displayName} — try again?`;
}

export function retryActionLabel(attempt: number): string | null {
  if (attempt >= MAX_DISPATCH_ATTEMPTS) return null;
  return attempt === MAX_DISPATCH_ATTEMPTS - 1 ? t`Try one more time` : t`Try again`;
}

function buildStatsLine(
  target: HandoffTarget,
  outcome: HandoffOutcome,
  host: HandoffHost,
  ts: string,
  scope: HandoffScope | undefined,
): HandoffStatsLine {
  const scopeField = scope === undefined ? {} : { scope };
  if (outcome.ok) {
    return { target, host, outcome: 'ok', ts, ...scopeField };
  }
  return { target, host, outcome: 'error', ts, reason: outcome.reason, ...scopeField };
}

function composeContextToAssembleInput(
  compose: ComposeContext,
  target: HandoffTarget,
  transport: PromptTransport,
  route: BrainReadRoute | undefined,
): AssembleHandoffPromptInput {
  if (compose.scope === 'doc') {
    const base = {
      scope: 'doc' as const,
      docRelativePath: compose.docRelativePath,
      instruction: compose.instruction,
      mentions: compose.mentions,
      target,
      transport,
      ...(route === undefined ? {} : { route }),
    };
    return compose.selection !== undefined ? { ...base, selection: compose.selection } : base;
  }
  if (compose.scope === 'folder') {
    return {
      scope: 'folder',
      folderRelativePath: compose.folderRelativePath,
      instruction: compose.instruction,
      mentions: compose.mentions,
      target,
      transport,
    };
  }
  return {
    scope: 'project',
    instruction: compose.instruction,
    mentions: compose.mentions,
    target,
    transport,
  };
}

export function selectScopedPrompt(
  input: HandoffDispatchInput,
  target: HandoffTarget,
  transport: PromptTransport,
  route?: BrainReadRoute,
): string {
  if (input.compose) {
    return assembleHandoffPrompt(
      composeContextToAssembleInput(input.compose, target, transport, route),
    );
  }
  if (input.selection) {
    return composeSelectionPrompt({
      ...input.selection,
      target,
      transport,
      ...(route === undefined ? {} : { route }),
    });
  }
  if (input.skill) {
    return composeSkillPrompt(input.skill.name, input.skill.scope, route);
  }
  if (input.ask) {
    return composeAskPrompt(input.ask.relativePath, input.ask.instruction, target, transport);
  }
  const directive =
    input.docContext !== null
      ? composeFilePrompt(input.docContext.relativePath, input.instruction, transport)
      : input.folderRelativePath
        ? composeFolderPrompt(input.folderRelativePath, input.instruction, transport)
        : input.createDescription !== undefined
          ? composeCreatePrompt(
              input.createDescription,
              input.createScenario ?? 'new-project',
              input.createMentions ?? [],
              transport,
            )
          : composeEmptySpacePrompt(input.instruction, transport);
  return withSkillPointer(directive, route);
}

export function composeTerminalLaunchPrompt(
  input: HandoffDispatchInput,
  cli: TerminalCli,
  route?: BrainReadRoute,
): string {
  if (input.createScenario === 'home' && input.createDescription !== undefined)
    return composeThreadCreatePrompt(input.createDescription, input.createMentions ?? []);
  const hasInstruction = typeof input.instruction === 'string' && input.instruction.trim() !== '';
  if (
    input.compose !== undefined ||
    input.createDescription !== undefined ||
    input.skill !== undefined ||
    hasInstruction
  ) {
    return `${OK_TERMINAL_SURFACE_PREAMBLE} ${selectScopedPrompt(input, TERMINAL_CLIS[cli].handoffTarget, 'terminal', route)}`;
  }
  return composeTerminalBareLaunchPrompt(input.docContext?.relativePath ?? null, route);
}

function composeThreadLaunchPrompt(input: HandoffDispatchInput): string {
  if (input.createDescription !== undefined)
    return composeThreadCreatePrompt(input.createDescription, input.createMentions ?? []);
  const hasInstruction = typeof input.instruction === 'string' && input.instruction.trim() !== '';
  if (input.compose !== undefined || input.skill !== undefined || hasInstruction) {
    return `${OK_THREAD_SURFACE_PREAMBLE} ${selectScopedPrompt(input, 'claude-code', 'terminal')}`;
  }
  return composeThreadBareLaunchPrompt(input.docContext?.relativePath ?? null);
}

function docNameFromInput(input: HandoffDispatchInput): string | null {
  const rel = input.docContext?.relativePath;
  if (typeof rel !== 'string' || rel === '') return null;
  return rel.replace(/\.(md|mdx)$/, '');
}

export function threadTitleHintFromInput(input: HandoffDispatchInput): string | null {
  const candidates = [
    input.compose?.instruction,
    input.selection?.instruction,
    input.ask?.instruction,
    input.createDescription,
    input.instruction,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return null;
}

export function startAgentThreadForInput(
  input: HandoffDispatchInput,
  opts?: {
    agent?: { source: 'registry' | 'custom'; id: string };
    onSettled?: (started: boolean | 'forwarded', message?: string) => void;
    clickedAt?: number;
    entryPoint?: AgentThreadLaunchDetail['entryPoint'];
  },
): void {
  requestAgentThreadLaunch({
    agent: opts?.agent ?? null,
    prompt: composeThreadLaunchPrompt(input),
    docName: docNameFromInput(input),
    titleHint: threadTitleHintFromInput(input),
    attachments: input.attachments ?? null,
    ...(opts?.onSettled === undefined ? {} : { onSettled: opts.onSettled }),
    ...(opts?.clickedAt === undefined ? {} : { clickedAt: opts.clickedAt }),
    ...(opts?.entryPoint === undefined ? {} : { entryPoint: opts.entryPoint }),
    ...(input.attachmentDraftId === undefined
      ? {}
      : { attachmentDraftId: input.attachmentDraftId }),
  });
}

export async function runHandoffDispatch(
  target: HandoffTarget,
  input: HandoffDispatchInput,
  deps: HandoffDispatchDeps,
  attempt = 1,
  retryDispatch?: (nextAttempt: number) => Promise<HandoffOutcome>,
  failureShownBy: 'toast' | 'caller' = 'toast',
): Promise<HandoffOutcome> {
  const scoped = selectScopedPrompt(input, target, 'url');
  const payload: HandoffPayload = {
    target,
    projectDir: input.projectDir,
    docPath: input.docPath,
    prompt: input.brainName === undefined ? scoped : withBrainName(input.brainName, scoped),
  };

  const outcome = await deps.dispatchHandoff(payload);

  const host: HandoffHost = deps.isElectronHost() ? 'electron' : 'web';
  const ts = deps.now().toISOString();
  const compose = input.compose;
  const shipsSelection =
    input.selection != null || (compose?.scope === 'doc' && compose.selection !== undefined);
  const line = buildStatsLine(target, outcome, host, ts, shipsSelection ? 'selection' : undefined);
  await deps.recordHandoff(line);

  const displayName = deps.getDisplayName(target);
  if (outcome.ok) {
    deps.toast.success(successToastMessage(displayName));
  } else if (failureShownBy === 'toast') {
    const label = retryActionLabel(attempt);
    const message = errorToastMessage(displayName, attempt);
    if (label !== null) {
      deps.toast.error(message, {
        action: {
          label,
          onClick: () => {
            void (
              retryDispatch?.(attempt + 1) ?? runHandoffDispatch(target, input, deps, attempt + 1)
            ).then((retryOutcome) => {
              if (!retryOutcome.ok && retryOutcome.reason === 'superseded') {
                deps.toast.error(t`A newer handoff replaced this retry.`);
              }
            });
          },
        },
      });
    } else {
      deps.toast.error(message);
    }
  }

  return outcome;
}

export function getDisplayNameDefault(target: HandoffTarget): string {
  const entry = KNOWN_TARGETS.find((t) => t.id === target);
  return entry?.displayName ?? target;
}

export function isElectronHostDefault(
  windowLike: { okDesktop?: unknown } | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
): boolean {
  return windowLike?.okDesktop != null;
}

export function defaultHandoffDispatchDeps(): HandoffDispatchDeps {
  return {
    dispatchHandoff: defaultDispatchHandoff,
    recordHandoff: defaultRecordHandoff,
    toast: {
      success: (message: string) => {
        toast.show({ title: message, tone: 'success' });
      },
      error: (message: string, options?: { action?: ToastAction }) => {
        const action = options?.action;
        toast.show({
          title: message,
          tone: 'error',
          actions: action && {
            main: { kind: 'retry', label: action.label, onSelect: action.onClick },
          },
        });
      },
    },
    now: () => new Date(),
    isElectronHost: () => isElectronHostDefault(),
    getDisplayName: getDisplayNameDefault,
  };
}

interface UseHandoffDispatchResult {
  dispatch: (
    target: HandoffTarget,
    input: HandoffDispatchInput,
    options: HandoffDispatchOptions,
  ) => Promise<HandoffOutcome>;
}

export interface HandoffDispatchOptions {
  readonly installState: InstallState;
  readonly restoreFocus?: () => void;
  readonly failureShownBy?: 'toast' | 'caller';
}

export function useHandoffDispatch(): UseHandoffDispatchResult {
  const gate = useExternalHandoffGate();
  const dispatchAttempt = (
    target: HandoffTarget,
    input: HandoffDispatchInput,
    attempt: number,
    options: HandoffDispatchOptions,
  ): Promise<HandoffOutcome> =>
    gate.dispatch(
      target,
      () =>
        runHandoffDispatch(
          target,
          input,
          defaultHandoffDispatchDeps(),
          attempt,
          (nextAttempt) => dispatchAttempt(target, input, nextAttempt, options),
          options.failureShownBy,
        ),
      { ...options, projectDir: input.projectDir },
    );
  return {
    dispatch: (target, input, options) => dispatchAttempt(target, input, 1, options),
  };
}
