export interface LastWindowClosedInput {
  readonly platform: NodeJS.Platform;
  readonly sessionEnding: boolean;
  readonly showIcon: boolean;
}

export type LastWindowClosedAction = 'stay' | 'quit';

export function decideLastWindowClosed(input: LastWindowClosedInput): LastWindowClosedAction {
  if (input.platform === 'darwin') return 'stay';
  return input.sessionEnding || !input.showIcon ? 'quit' : 'stay';
}

export interface WindowlessAppDeps {
  readonly platform: NodeJS.Platform;
  readonly sessionEnding: () => boolean;
  readonly windowCount: () => number;
  readonly iconSetting: {
    read(): boolean | undefined;
    subscribe(listener: () => void): () => void;
  };
  readonly decided: (
    action: LastWindowClosedAction,
    showIcon: boolean,
    trigger: WindowlessDecisionTrigger,
  ) => void;
}

export type WindowlessDecisionTrigger = 'windows-closed' | 'icon-setting';

export function followWindowlessApp(deps: WindowlessAppDeps): {
  everyWindowClosed(showIcon: boolean): void;
} {
  let decidedShowIcon: boolean | undefined;
  const settle = (showIcon: boolean, trigger: WindowlessDecisionTrigger) => {
    decidedShowIcon = showIcon;
    deps.decided(
      decideLastWindowClosed({
        platform: deps.platform,
        sessionEnding: deps.sessionEnding(),
        showIcon,
      }),
      showIcon,
      trigger,
    );
  };
  deps.iconSetting.subscribe(() => {
    const showIcon = deps.iconSetting.read();
    if (
      decidedShowIcon === undefined ||
      showIcon === undefined ||
      showIcon === decidedShowIcon ||
      deps.windowCount() > 0
    )
      return;
    settle(showIcon, 'icon-setting');
  });
  return {
    everyWindowClosed(showIcon) {
      settle(showIcon, 'windows-closed');
    },
  };
}

export interface RelaunchWindowCandidate {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
}

export interface RelaunchRevealInput<W extends RelaunchWindowCandidate> {
  lastFocusedWindow: W | null;
  windows: readonly W[];
  firstWindowShown: boolean;
  linkAnswerPending: boolean;
}

export type RelaunchDecision<W extends RelaunchWindowCandidate> =
  | { readonly action: 'reveal'; readonly window: W }
  | { readonly action: 'open-window' }
  | { readonly action: 'none' };

export function decideRelaunch<W extends RelaunchWindowCandidate>(
  input: RelaunchRevealInput<W>,
): RelaunchDecision<W> {
  const target = [input.lastFocusedWindow, ...input.windows].find(
    (win): win is W => win !== null && !win.isDestroyed() && (win.isVisible() || win.isMinimized()),
  );
  if (target) return { action: 'reveal', window: target };
  if (input.windows.length === 0 && (input.firstWindowShown || input.linkAnswerPending)) {
    return { action: 'open-window' };
  }
  return { action: 'none' };
}
