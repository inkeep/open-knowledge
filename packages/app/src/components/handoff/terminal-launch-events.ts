import type { TerminalCli, TerminalLaunchCommand } from '@inkeep/openknowledge-core/handoff';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';

const TERMINAL_LAUNCH_EVENT = 'openknowledge:terminal-launch';

export interface TerminalCliLaunchIntent {
  readonly prompt: string | null;
  readonly cli: TerminalCli;
  readonly nonce: number;
  readonly stagePaste?: string;
  readonly scratchPrompt?: string;
  readonly command?: undefined;
  readonly signInThreadId?: string;
}

interface TerminalCommandLaunchIntent {
  readonly prompt: null;
  readonly cli: null;
  readonly nonce: number;
  readonly command: TerminalLaunchCommand;
  readonly label: string;
  readonly stagePaste?: undefined;
  readonly signInThreadId?: string;
}

export type TerminalLaunchIntent = TerminalCliLaunchIntent | TerminalCommandLaunchIntent;

export type TerminalLaunchRequest =
  | {
      readonly kind: 'cli';
      readonly prompt: string;
      readonly cli: TerminalCli;
      readonly stage: boolean;
      readonly scratchPrompt?: string;
      readonly signInThreadId?: string;
    }
  | {
      readonly kind: 'command';
      readonly command: TerminalLaunchCommand;
      readonly label: string;
      readonly signInThreadId?: string;
    };

export interface TerminalLaunchOptions {
  readonly stage?: boolean;
  readonly scratchPrompt?: string;
  readonly signInThreadId?: string;
  readonly onSettled?: (started: boolean) => void;
}

export interface TerminalCommandLaunchRequest {
  readonly command: TerminalLaunchCommand;
  readonly label: string;
  readonly signInThreadId?: string;
}

type LaunchTarget = Pick<Window, 'dispatchEvent'> | EventTarget;

function defaultTarget(): LaunchTarget {
  return typeof window === 'undefined' ? new EventTarget() : window;
}

function dispatchLaunch(target: LaunchTarget, request: TerminalLaunchRequest): void {
  target.dispatchEvent(
    new CustomEvent<TerminalLaunchRequest>(TERMINAL_LAUNCH_EVENT, { detail: request }),
  );
}

export function requestTerminalLaunch(
  prompt: string,
  cli: TerminalCli,
  options?: TerminalLaunchOptions,
  target: LaunchTarget = defaultTarget(),
): void {
  const stage = options?.stage === true;
  const scratch =
    options?.scratchPrompt === undefined ? {} : { scratchPrompt: options.scratchPrompt };
  if (
    routeNoteWindowActionToMain(
      { kind: 'terminal-launch', prompt, cli, stage, ...scratch },
      target,
      options?.onSettled,
    )
  )
    return;
  dispatchLaunch(target, {
    kind: 'cli',
    prompt,
    cli,
    stage,
    ...scratch,
    ...(options?.signInThreadId === undefined ? {} : { signInThreadId: options.signInThreadId }),
  });
  options?.onSettled?.(true);
}

export function requestTerminalCommandLaunch(
  request: TerminalCommandLaunchRequest,
  target: LaunchTarget = defaultTarget(),
): void {
  dispatchLaunch(target, { kind: 'command', ...request });
}

export function subscribeToTerminalLaunchRequests(
  onRequest: (request: TerminalLaunchRequest) => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | EventTarget = typeof window ===
  'undefined'
    ? new EventTarget()
    : window,
): () => void {
  const listener = (event: Event) => {
    const detail: Record<string, unknown> | undefined =
      event instanceof CustomEvent && typeof event.detail === 'object' && event.detail !== null
        ? (event.detail as Record<string, unknown>)
        : undefined;
    if (detail === undefined) return;
    const signIn =
      typeof detail.signInThreadId === 'string' ? { signInThreadId: detail.signInThreadId } : {};
    if (detail.kind === 'command') {
      const command = detail.command;
      if (
        typeof command === 'object' &&
        command !== null &&
        typeof (command as { executable?: unknown }).executable === 'string' &&
        Array.isArray((command as { args?: unknown }).args) &&
        typeof detail.label === 'string'
      ) {
        onRequest({
          kind: 'command',
          command: command as TerminalLaunchCommand,
          label: detail.label,
          ...signIn,
        });
      }
      return;
    }
    if (detail.kind !== undefined && detail.kind !== 'cli') return;
    if (typeof detail.prompt !== 'string' || typeof detail.cli !== 'string') return;
    onRequest({
      kind: 'cli',
      prompt: detail.prompt,
      cli: detail.cli as TerminalCli,
      stage: detail.stage === true,
      ...(typeof detail.scratchPrompt === 'string' ? { scratchPrompt: detail.scratchPrompt } : {}),
      ...signIn,
    });
  };
  target.addEventListener(TERMINAL_LAUNCH_EVENT, listener as EventListener);
  return () => target.removeEventListener(TERMINAL_LAUNCH_EVENT, listener as EventListener);
}

export function terminalLaunchIntent(
  request: TerminalLaunchRequest,
  nonce: number,
): TerminalLaunchIntent {
  const signIn =
    request.signInThreadId === undefined ? {} : { signInThreadId: request.signInThreadId };
  if (request.kind === 'command') {
    return {
      prompt: null,
      cli: null,
      command: request.command,
      label: request.label,
      nonce,
      ...signIn,
    };
  }
  return {
    prompt: request.stage ? null : request.prompt,
    cli: request.cli,
    nonce,
    stagePaste: request.stage ? request.prompt : undefined,
    ...(request.scratchPrompt === undefined ? {} : { scratchPrompt: request.scratchPrompt }),
    ...signIn,
  };
}
