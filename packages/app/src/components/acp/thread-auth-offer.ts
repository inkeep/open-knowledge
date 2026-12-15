import type {
  ThreadAuthMethod,
  ThreadInfo,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { t } from '@lingui/core/macro';

export type ThreadAuthActionKind = 'resume' | 'retry' | 'new-chat' | 'terminal-sign-in';

export type ThreadAuthOfferWithoutSignIn =
  | {
      readonly kind: ThreadAuthActionKind;
      readonly headline: string;
      readonly actionLabel: string;
      readonly guidance?: string;
    }
  | { readonly kind: 'none'; readonly headline: string; readonly actionLabel: null };

export type ThreadAuthOffer =
  | ThreadAuthOfferWithoutSignIn
  | { readonly kind: 'sign-in'; readonly headline: string; readonly actionLabel: string };

export interface ThreadAuthOfferInput {
  readonly archived: boolean;
  readonly resumable: boolean;
  readonly status: ThreadStatus;
  readonly authMethods: readonly ThreadAuthMethod[];
  readonly agentName: string;
  readonly terminalCli: TerminalCli | null;
  readonly terminalAvailable: boolean;
}

export function isThreadResumable(info: Pick<ThreadInfo, 'resumable'>): boolean {
  return info.resumable !== false;
}

function isClickable(method: ThreadAuthMethod): boolean {
  return (
    method.kind !== 'terminal' &&
    method.kind !== 'env_var' &&
    method.terminalLaunchAvailable !== true
  );
}

export function clickableAuthMethods(
  methods: readonly ThreadAuthMethod[],
): readonly ThreadAuthMethod[] {
  return methods.filter(isClickable);
}

export function manualAuthMethods(
  methods: readonly ThreadAuthMethod[],
): readonly ThreadAuthMethod[] {
  return methods.filter((method) => !isClickable(method));
}

export function terminalAuthMethods(
  methods: readonly ThreadAuthMethod[],
): readonly ThreadAuthMethod[] {
  return methods.filter((method) => method.terminalLaunchAvailable === true);
}

export function threadAuthHistoryOffer(agentName: string): ThreadAuthOfferWithoutSignIn {
  return {
    kind: 'none',
    headline: t`${agentName} needed you to sign in.`,
    actionLabel: null,
  };
}

function threadAuthNewChatOffer(agentName: string): ThreadAuthOfferWithoutSignIn {
  return {
    kind: 'new-chat',
    headline: t`${agentName} isn't running. Start a new chat to sign in.`,
    actionLabel: t`New chat with ${agentName}`,
  };
}

function threadAuthTerminalOffer(
  agentName: string,
  method?: ThreadAuthMethod,
): ThreadAuthOfferWithoutSignIn {
  return {
    kind: 'terminal-sign-in',
    headline: t`${agentName} needs you to sign in.`,
    actionLabel: t`Open terminal to sign in`,
    ...(method?.incompleteClaudeRuntime
      ? {
          guidance: t`If the terminal can't find Claude, the Claude adapter installation is incomplete.`,
        }
      : {}),
  };
}

function threadAuthSignedOutOffer(
  agentName: string,
  terminalCli: TerminalCli | null,
): ThreadAuthOfferWithoutSignIn {
  if (terminalCli != null) return threadAuthTerminalOffer(agentName);
  return {
    kind: 'retry',
    headline: t`${agentName} needs you to sign in.`,
    actionLabel: t`Try again`,
  };
}

export function threadAuthOfferWithoutSignInMethods({
  archived,
  resumable,
  status,
  agentName,
  terminalCli,
}: Omit<ThreadAuthOfferInput, 'authMethods' | 'terminalAvailable'>): ThreadAuthOfferWithoutSignIn {
  if (archived) {
    if (!resumable) {
      return threadAuthNewChatOffer(agentName);
    }
    return {
      kind: 'resume',
      headline: t`${agentName} needed you to sign in. Resume this chat to try again.`,
      actionLabel: t`Resume chat`,
    };
  }
  const history = threadAuthHistoryOffer(agentName);
  switch (status) {
    case 'auth_required':
    case 'authenticating':
      return threadAuthSignedOutOffer(agentName, terminalCli);
    case 'error':
      return {
        kind: 'retry',
        headline: t`${agentName} stopped with an error.`,
        actionLabel: t`Try again`,
      };
    case 'exited':
      return threadAuthNewChatOffer(agentName);
    case 'installing':
    case 'spawning':
    case 'ready':
    case 'running':
    case 'awaiting_permission':
      return history;
    default: {
      const exhaustive: never = status;
      void exhaustive;
      return history;
    }
  }
}

export function threadAuthOffer({
  authMethods,
  agentName,
  terminalCli,
  terminalAvailable,
}: Pick<
  ThreadAuthOfferInput,
  'authMethods' | 'agentName' | 'terminalCli' | 'terminalAvailable'
>): ThreadAuthOffer {
  if (clickableAuthMethods(authMethods).length > 0) {
    return {
      kind: 'sign-in',
      headline: t`Sign in to ${agentName} to continue.`,
      actionLabel: t`Sign in`,
    };
  }
  if (terminalAvailable) {
    const method = terminalAuthMethods(authMethods)[0];
    if (method !== undefined) return threadAuthTerminalOffer(agentName, method);
  }
  if (manualAuthMethods(authMethods).length > 0) {
    if (terminalCli != null) return threadAuthTerminalOffer(agentName);
    return { kind: 'none', headline: t`${agentName} needs you to sign in.`, actionLabel: null };
  }
  return threadAuthOfferWithoutSignInMethods({
    archived: false,
    resumable: true,
    status: 'auth_required',
    agentName,
    terminalCli,
  });
}
